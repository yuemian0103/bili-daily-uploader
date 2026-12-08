'use strict';

// 网页模式：不起 Electron，用 HTTP 服务提供同一套界面和核心逻辑。两种用法：
//   · 开发调试：npm run web（只监听 127.0.0.1，不需要密码）
//   · NAS / Docker 容器：监听 0.0.0.0，必须用访问密码登录（没设置时首次启动自动生成，见 webauth.js）
//
// 浏览器里拿不到用户电脑上的文件路径，所以这里的视频路径指的是“服务端（NAS / 这台电脑）上的路径”，
// 用界面里的“从服务器选择文件夹”或粘贴路径来导入。

const fs = require('fs');
const http = require('http');
const path = require('path');
const QRCode = require('qrcode');
const { Core } = require('./core');
const ffutil = require('./media/ffmpeg');
const { isVideoFile } = require('./media/probe');
const { AccessControl, isLoopback } = require('./webauth');

const RENDERER = path.join(__dirname, '..', 'renderer');
const VERSION = (() => {
    try {
        return require('../package.json').version;
    } catch {
        return 'dev';
    }
})();
const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
};
const MAX_BODY = 4 * 1024 * 1024;
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
// 容器里常见的录像挂载点，“从服务器选择”默认从这些地方开始
const SUGGESTED_DIRS = ['/recordings', '/video', '/videos', '/media', '/mnt', '/volume1', '/data'];

// ---------------------------------------------------------------- 文件夹浏览

function isDirectory(p) {
    try {
        return fs.statSync(p).isDirectory();
    } catch {
        return false;
    }
}

function listRoots() {
    if (process.platform !== 'win32') return ['/'];
    // 在 Windows 上逐个探测盘符很慢（空的读卡器插槽每个可能要等十几秒），改问 .NET 的 DriveInfo
    try {
        const out = require('child_process').execSync('powershell -NoProfile -NonInteractive -Command "[System.IO.DriveInfo]::GetDrives() | ForEach-Object { $_.Name }"', {
            encoding: 'utf8',
            timeout: 15000,
            windowsHide: true,
        });
        const roots = out
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter((s) => /^[A-Za-z]:[\\/]$/.test(s));
        if (roots.length) return roots;
    } catch {
        /* 问不到就退回到逐个探测 */
    }
    const roots = [];
    for (let c = 67; c <= 90; c++) {
        // 跳过 A: B:（软驱）
        const drive = String.fromCharCode(c) + ':' + path.sep;
        if (isDirectory(drive)) roots.push(drive);
    }
    return roots.length ? roots : ['C:' + path.sep];
}

/**
 * 列出服务端的一个文件夹。
 * @param {string} p 空串表示列出根目录；传文件路径时列出它所在的文件夹
 * @param {{ fileKind?: 'video' | 'image' }} extra
 */
function listDir(p, extra = {}) {
    const dataDir = extra.dataDir;
    if (!p) {
        const suggested = [...SUGGESTED_DIRS, process.env.HOME, dataDir].filter(Boolean).filter((d, i, a) => isDirectory(d) && a.indexOf(d) === i);
        return { path: '', parent: '', roots: listRoots(), suggested, dirs: [], files: [] };
    }
    let abs = path.resolve(String(p));
    if (!isDirectory(abs)) {
        if (fs.existsSync(abs)) abs = path.dirname(abs);
        else throw new Error('文件夹不存在：' + abs);
    }
    const dirs = [];
    const files = [];
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(abs, entry.name);
        let kind = entry;
        if (entry.isSymbolicLink()) {
            try {
                kind = fs.statSync(full); // 跟随符号链接（NAS 上常用链接整理目录）
            } catch {
                continue;
            }
        }
        if (kind.isDirectory()) {
            dirs.push({ name: entry.name, path: full });
        } else if (kind.isFile()) {
            const ext = path.extname(entry.name).toLowerCase();
            const wanted = extra.fileKind === 'image' ? IMAGE_EXTS.has(ext) : isVideoFile(entry.name);
            if (!wanted) continue;
            let size = 0;
            try {
                size = fs.statSync(full).size;
            } catch {
                /* 读不到大小就按 0 显示 */
            }
            files.push({ name: entry.name, path: full, size });
        }
    }
    const byName = (a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN');
    dirs.sort(byName);
    files.sort(byName);
    const parent = path.dirname(abs);
    return { path: abs, parent: parent === abs ? '' : parent, dirs, files };
}

// ---------------------------------------------------------------- 服务

function send(res, status, body, type = 'application/json; charset=utf-8') {
    res.writeHead(status, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
    });
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        if (Number(req.headers['content-length'] || 0) > MAX_BODY) {
            reject(new Error('请求内容太大'));
            req.destroy();
            return;
        }
        const chunks = [];
        let size = 0;
        req.on('data', (d) => {
            size += d.length;
            if (size > MAX_BODY) {
                reject(new Error('请求内容太大'));
                req.destroy();
                return;
            }
            chunks.push(d);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

function tokenOf(req) {
    const m = /^Bearer\s+([0-9a-f]{10,16}\.[0-9a-f]{12}\.[0-9a-f]{64})$/i.exec(req.headers.authorization || '');
    return m ? m[1] : '';
}

/** 确认数据目录可写（容器里挂载的目录权限不对时，一启动就给出明确提示，而不是登录时才莫名失败）。 */
function assertWritable(dir) {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
}

/**
 * 创建网页模式的应用。
 * @param {{ host?: string, port?: number, dataDir?: string, password?: string|null, quiet?: boolean, log?: Function }} [opts]
 */
function createApp(opts = {}) {
    const host = opts.host || process.env.BILI_DAILY_HOST || '127.0.0.1';
    // port 允许传 0（由系统随便挑一个空闲端口，自动化测试用）
    const wantedPort = opts.port !== undefined ? Number(opts.port) : Number(process.env.BILI_DAILY_PORT);
    const port = Number.isInteger(wantedPort) && wantedPort >= 0 ? wantedPort : 17821;
    const dataDir = opts.dataDir || process.env.BILI_DAILY_DATA || path.join(RENDERER, '..', 'data');
    try {
        assertWritable(dataDir);
    } catch (e) {
        // 容器里最常见的原因：挂成了只读，或者用 PUID / PGID 换了用户但挂载进来的目录不属于这个用户
        const hint =
            e.code === 'EROFS'
                ? '数据目录被挂载成了只读，请去掉挂载选项里的 :ro / readonly'
                : '如果设置了 PUID / PGID，请确保挂载的目录属于这个用户，例如 chown -R 1000:1000 ./data';
        throw new Error(`数据目录不可写：${dataDir}（${e.message}）。${hint}`);
    }
    const access = new AccessControl({
        dataDir,
        envPassword: opts.password !== undefined ? opts.password : process.env.BILI_DAILY_PASSWORD,
    });
    access.ensureForNetwork(host);

    const credFile = path.join(dataDir, 'credentials.json');
    // 与桌面版一致的多账号凭证仓库（明文存储，容器内通常有文件权限隔离）
    const credentials = (() => {
        const write = (data) => {
            fs.mkdirSync(dataDir, { recursive: true });
            fs.writeFileSync(credFile, JSON.stringify(data));
        };
        const readStore = () => {
            try {
                return JSON.parse(fs.readFileSync(credFile, 'utf8'));
            } catch {
                return null;
            }
        };
        return {
            load() {
                const data = (() => {
                    try { return JSON.parse(fs.readFileSync(credFile, 'utf8')); } catch { return null; }
                })();
                if (!data) return null;
                if (data.cookie_info) return data; // 旧版单账号格式
                if (data.accounts) {
                    if (data.activeUid && data.accounts[data.activeUid]) return data.accounts[data.activeUid];
                    return Object.values(data.accounts)[0] || null;
                }
                return null;
            },
            loadAll() {
                const data = (() => { try { return JSON.parse(fs.readFileSync(credFile, 'utf8')); } catch { return null; } })();
                if (!data) return null;
                if (data.accounts) return { accounts: data.accounts, activeUid: data.activeUid || null };
                if (data.cookie_info) {
                    const c = (data.cookie_info.cookies || []).find((x) => x.name === 'DedeUserID');
                    const uid = c ? String(c.value) : null;
                    return uid ? { accounts: { [uid]: data }, activeUid: uid } : null;
                }
                return null;
            },
            save(login) {
                let store = { accounts: {}, activeUid: null };
                const old = (() => { try { return JSON.parse(fs.readFileSync(credFile, 'utf8')); } catch { return null; } })();
                if (old && old.accounts) store = { accounts: old.accounts, activeUid: old.activeUid || null };
                else if (old && old.cookie_info) {
                    const c = (old.cookie_info.cookies || []).find((x) => x.name === 'DedeUserID');
                    if (c) {
                        store.accounts[String(c.value)] = old;
                        store.activeUid = String(c.value);
                    }
                }
                const uid = login && login.account && login.account.uid ? String(login.account.uid) : null;
                if (!uid) throw new Error('登录信息缺少 uid，无法保存');
                store.accounts[uid] = login;
                store.activeUid = uid;
                fs.mkdirSync(dataDir, { recursive: true });
                fs.writeFileSync(credFile, JSON.stringify(store));
            },
            setActive(uid) {
                const store = (() => { try { return JSON.parse(fs.readFileSync(credFile, 'utf8')); } catch { return null; } })();
                if (store && store.accounts && store.accounts[uid]) {
                    store.activeUid = String(uid);
                    write(store);
                }
            },
            remove(uid) {
                const store = (() => { try { return JSON.parse(fs.readFileSync(credFile, 'utf8')); } catch { return null; } })();
                if (!store || !store.accounts || !store.accounts[uid]) return;
                delete store.accounts[uid];
                if (store.activeUid === uid) {
                    const rest = Object.keys(store.accounts);
                    store.activeUid = rest.length ? rest[0] : null;
                }
                if (Object.keys(store.accounts).length) write(store);
                else {
                    try { fs.unlinkSync(credFile); } catch { /* ignore */ }
                }
            },
            clear() {
                try {
                    fs.unlinkSync(credFile);
                } catch {
                    /* ignore */
                }
            },
        };
    })();
    const core = new Core({
        dataDir,
        credentials,
        qrToDataUrl: (url) => QRCode.toDataURL(url, { margin: 1, width: 240, errorCorrectionLevel: 'M' }),
    });

    let seq = 0;
    let listeners = [];
    core.on('event', (e) => {
        seq += 1;
        const item = { seq, ...e };
        const waiters = listeners;
        listeners = [];
        for (const w of waiters) w(item);
    });

    const authorized = (req) => access.check(tokenOf(req));
    const deny = (res, message) => send(res, 401, { ok: false, error: message || '需要先登录', authRequired: true });

    const server = http.createServer(async (req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        try {
            if (req.method === 'POST' && u.pathname === '/login') {
                const { password } = JSON.parse((await readBody(req)) || '{}');
                const r = access.login(String(password || ''));
                if (r.token) send(res, 200, { ok: true, token: r.token });
                else send(res, 401, { ok: false, error: r.error, retryAfter: r.retryAfter || 0 });
                return;
            }
            if (req.method === 'POST' && u.pathname === '/logout') {
                access.logout(tokenOf(req));
                send(res, 200, { ok: true });
                return;
            }
            if (u.pathname === '/app-info') {
                // 不需要登录（也用作容器的健康检查），所以只在已登录时才带上数据目录等信息
                const info = { platform: 'web', version: VERSION, authRequired: access.required, host, port };
                if (authorized(req)) Object.assign(info, { dataDir, passwordFromEnv: access.fromEnv });
                send(res, 200, info);
                return;
            }
            if (req.method === 'POST' && u.pathname === '/api') {
                if (!authorized(req)) {
                    deny(res);
                    return;
                }
                const { method, params } = JSON.parse((await readBody(req)) || '{}');
                try {
                    let data;
                    if (method === 'fs:listDir') data = listDir(params && params.path, { fileKind: params && params.fileKind, dataDir });
                    else if (method === 'access:setPassword') data = access.setPassword(params && params.password) || { ok: true };
                    else data = await core.handle(method, params || {});
                    send(res, 200, { ok: true, data });
                } catch (e) {
                    send(res, 200, { ok: false, error: e && e.message ? e.message : String(e) });
                }
                return;
            }
            if (u.pathname === '/events') {
                if (!authorized(req)) {
                    deny(res);
                    return;
                }
                const since = Number(u.searchParams.get('since')) || 0;
                if (since < seq) {
                    send(res, 200, { last: seq, events: [] });
                    return;
                }
                const waiter = (item) => {
                    clearTimeout(timer);
                    send(res, 200, { last: item.seq, events: [item] });
                };
                const timer = setTimeout(() => {
                    listeners = listeners.filter((x) => x !== waiter);
                    send(res, 200, { last: seq, events: [] });
                }, 20000);
                listeners.push(waiter);
                req.on('close', () => {
                    clearTimeout(timer);
                    listeners = listeners.filter((x) => x !== waiter);
                });
                return;
            }
            let rel = decodeURIComponent(u.pathname);
            if (rel === '/' || rel === '') rel = '/index.html';
            const file = path.normalize(path.join(RENDERER, rel));
            if (!file.startsWith(RENDERER + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
                send(res, 404, 'not found', 'text/plain; charset=utf-8');
                return;
            }
            send(res, 200, fs.readFileSync(file), MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
        } catch (e) {
            if (!res.headersSent) send(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
            else res.end();
        }
    });

    let stopping = false;
    // quiet / log：给自动化测试用，免得测试输出里混进启动日志
    const say = opts.quiet ? () => {} : opts.log || ((...a) => console.log(...a));

    /** 启动并打印关键信息。 */
    function listen() {
        return new Promise((resolve, reject) => {
            const onError = (e) => reject(e);
            server.once('error', onError);
            server.listen(port, host, () => {
                server.removeListener('error', onError);
                const shown = host === '0.0.0.0' || host === '::' ? `<这台机器的 IP>:${port}` : `${host}:${port}`;
                say(`分日投稿助手 v${VERSION}（网页模式）已启动：http://${shown}`);
                say(`  数据目录：${dataDir}`);
                const tools = core.tools();
                say(`  ffmpeg：${tools.ffmpeg || '未找到（请安装 ffmpeg，或在设置里指定目录）'}`);
                say(`  ffprobe：${tools.ffprobe || '未找到'}`);
                if (access.generatedPassword) {
                    say('');
                    say('  ┌──────────────────────────────────────────────────────────┐');
                    say(`  │ 第一次启动：已自动生成访问密码  ${access.generatedPassword}              │`);
                    say('  │ 请用它登录网页。登录后可以在“设置”里修改；                  │');
                    say('  │ 也可以用环境变量 BILI_DAILY_PASSWORD 指定自己的密码。        │');
                    say('  └──────────────────────────────────────────────────────────┘');
                } else if (access.fromEnv) {
                    say('  访问密码：由环境变量 BILI_DAILY_PASSWORD 指定');
                } else if (!access.required) {
                    say('  仅本机可以访问，未启用访问密码（局域网访问需设置 BILI_DAILY_HOST=0.0.0.0，并建议用 BILI_DAILY_PASSWORD 指定密码）');
                }
                core.initAccount();
                resolve({ port: server.address().port });
            });
        });
    }

    /** 收到停止信号（docker stop / Ctrl+C）：停监控、中止任务、保存状态后退出。 */
    function shutdown(signal) {
        if (stopping) return;
        stopping = true;
        say(`\n收到 ${signal}，正在保存并退出…`);
        try {
            core.shutdown();
        } catch {
            /* ignore */
        }
        server.close(() => process.exit(0));
        // 被中止的任务还会再写一次状态，给它们一点时间
        setTimeout(() => {
            try {
                core.save();
            } catch {
                /* ignore */
            }
            process.exit(0);
        }, 1500).unref();
    }

    return { server, core, access, host, port, dataDir, listen, shutdown, version: VERSION };
}

module.exports = { createApp, listDir };

if (require.main === module) {
    const app = createApp();
    app.listen().catch((e) => {
        console.error(e && e.code === 'EADDRINUSE' ? `端口 ${app.port} 已被占用（可用环境变量 BILI_DAILY_PORT 换一个端口）` : `启动失败：${e && e.message ? e.message : e}`);
        process.exit(1);
    });
    process.on('SIGTERM', () => app.shutdown('SIGTERM'));
    process.on('SIGINT', () => app.shutdown('SIGINT'));
}
