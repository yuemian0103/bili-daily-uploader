'use strict';

// Electron 主进程：创建窗口、把界面调用转发给核心、用系统密钥链加密保存登录信息。

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage } = require('electron');
const QRCode = require('qrcode');
const { Core } = require('./core');

const VIDEO_EXTS = ['mp4', 'flv', 'mkv', 'mov', 'ts', 'm2ts', 'webm', 'avi', 'wmv', 'm4v', 'mpg', 'mpeg', '3gp', 'rm', 'rmvb'];
let win = null;
let core = null;
let credentialsEncrypted = false;
let isPortable = false;

// 多账号凭证仓库。文件里存 { accounts: { uid: login }, activeUid }；
// 旧版是单个 login 对象，读到旧格式时自动迁移成一个账号。
async function createCredentials(dataDir) {
    const credFile = path.join(dataDir, 'credentials.json');
    // 新版 Electron 推荐异步判断；旧版本没有这个方法时退回同步版本
    let canEncrypt = false;
    try {
        if (typeof safeStorage.isAsyncEncryptionAvailable === 'function') canEncrypt = await safeStorage.isAsyncEncryptionAvailable();
        else canEncrypt = safeStorage.isEncryptionAvailable();
    } catch {
        canEncrypt = false;
    }
    const write = (data) => {
        fs.mkdirSync(dataDir, { recursive: true });
        const json = JSON.stringify(data);
        fs.writeFileSync(credFile, canEncrypt ? safeStorage.encryptString(json) : Buffer.from(json, 'utf8'));
    };
    const readStore = () => {
        const raw = fs.readFileSync(credFile);
        const text = canEncrypt ? safeStorage.decryptString(raw) : raw.toString('utf8');
        return JSON.parse(text);
    };
    return {
        canEncrypt,
        /** 读当前激活账号的 login（兼容旧单账号格式） */
        load() {
            try {
                const data = readStore();
                if (data && data.cookie_info) return data; // 旧版单账号格式
                if (data && data.accounts && data.activeUid && data.accounts[data.activeUid]) return data.accounts[data.activeUid];
                if (data && data.accounts) {
                    const first = Object.values(data.accounts)[0];
                    if (first) return first;
                }
                return null;
            } catch {
                return null;
            }
        },
        /** 读整个多账号仓库 { accounts, activeUid }；没有时返回空仓库 */
        loadAll() {
            try {
                const data = readStore();
                if (data && data.accounts) return { accounts: data.accounts, activeUid: data.activeUid || null };
                if (data && data.cookie_info) {
                    const c = (data.cookie_info.cookies || []).find((x) => x.name === 'DedeUserID');
                    const uid = c ? String(c.value) : null;
                    return uid ? { accounts: { [uid]: data }, activeUid: uid } : null;
                }
                return null;
            } catch {
                return null;
            }
        },
        /** 保存一个账号（按 uid 分键）并把它设为激活账号；旧单账号文件自动迁移 */
        save(login) {
            let store = { accounts: {}, activeUid: null };
            try {
                const old = readStore();
                if (old && old.accounts) store = { accounts: old.accounts, activeUid: old.activeUid || null };
                else if (old && old.cookie_info) {
                    const c = (old.cookie_info.cookies || []).find((x) => x.name === 'DedeUserID');
                    if (c) {
                        store.accounts[String(c.value)] = old;
                        store.activeUid = String(c.value);
                    }
                }
            } catch {
                /* 没有旧文件 */
            }
            const uid = login && login.account && login.account.uid ? String(login.account.uid) : null;
            if (!uid) throw new Error('登录信息缺少 uid，无法保存');
            store.accounts[uid] = login;
            store.activeUid = uid;
            write(store);
        },
        /** 只把某个 uid 设为激活账号（不写 login 本体）；文件不存在时静默失败 */
        setActive(uid) {
            try {
                const store = readStore();
                if (store && store.accounts && store.accounts[uid]) {
                    store.activeUid = String(uid);
                    write(store);
                }
            } catch {
                /* 没有文件时忽略 */
            }
        },
        /** 删除一个账号；如果删的是激活账号，激活位让给剩下的第一个 */
        remove(uid) {
            try {
                const store = readStore();
                if (!store || !store.accounts || !store.accounts[uid]) return;
                delete store.accounts[uid];
                if (store.activeUid === uid) {
                    const rest = Object.keys(store.accounts);
                    store.activeUid = rest.length ? rest[0] : null;
                }
                if (Object.keys(store.accounts).length) write(store);
                else this.clear();
            } catch {
                /* 没有文件时忽略 */
            }
        },
        clear() {
            try {
                fs.unlinkSync(credFile);
            } catch {
                /* 本来就没有 */
            }
        },
    };
}

async function createCore() {
    const dataDir = app.getPath('userData');
    const credentials = await createCredentials(dataDir);
    credentialsEncrypted = !!credentials.canEncrypt;
    core = new Core({
        dataDir,
        credentials,
        qrToDataUrl: (url) =>
            QRCode.toDataURL(url, {
                margin: 1,
                width: 240,
                errorCorrectionLevel: 'M',
                color: { dark: '#18191c', light: '#ffffff' },
            }),
    });
    core.on('event', (e) => {
        if (win && !win.isDestroyed()) win.webContents.send('bili:event', e);
    });
}

async function invoke(method, params = {}) {
    switch (method) {
        case 'dialog:pickFiles': {
            const r = await dialog.showOpenDialog(win, {
                title: '选择视频文件',
                properties: ['openFile', 'multiSelections'],
                filters: [
                    { name: '视频', extensions: VIDEO_EXTS },
                    { name: '所有文件', extensions: ['*'] },
                ],
            });
            return r.canceled ? [] : r.filePaths;
        }
        case 'dialog:pickFolder': {
            const r = await dialog.showOpenDialog(win, { title: '选择存放录像的文件夹', properties: ['openDirectory', 'multiSelections'] });
            return r.canceled ? [] : r.filePaths;
        }
        case 'dialog:pickImage': {
            const r = await dialog.showOpenDialog(win, {
                title: '选择封面图片',
                properties: ['openFile'],
                filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp'] }],
            });
            return r.canceled ? null : r.filePaths[0];
        }
        case 'dialog:pickJson': {
            const r = await dialog.showOpenDialog(win, {
                title: '选择 biliup 的 cookie.json 或 rooms.json',
                properties: ['openFile'],
                filters: [{ name: 'JSON', extensions: ['json'] }],
            });
            return r.canceled ? null : r.filePaths[0];
        }
        case 'dialog:pickOutputDir': {
            const r = await dialog.showOpenDialog(win, { title: '选择修复文件的保存位置', properties: ['openDirectory', 'createDirectory'] });
            return r.canceled ? null : r.filePaths[0];
        }
        case 'shell:openExternal': {
            const url = String(params.url || '');
            if (!/^https?:\/\//i.test(url)) throw new Error('只允许打开 http(s) 链接');
            await shell.openExternal(url);
            return { ok: true };
        }
        case 'shell:showItemInFolder': {
            const p = String(params.path || '');
            if (path.isAbsolute(p) && fs.existsSync(p)) shell.showItemInFolder(p);
            return { ok: true };
        }
        case 'auth:importLoginFile': {
            if (!params.path || !path.isAbsolute(params.path)) throw new Error('没有选择文件');
            return core.handle('auth:importLoginInfo', { json: fs.readFileSync(params.path, 'utf8') });
        }
        case 'app:openDataDir': {
            await shell.openPath(app.getPath('userData'));
            return { ok: true };
        }
        case 'app:info':
            return { platform: 'electron', version: app.getVersion(), dataDir: app.getPath('userData'), credentialsEncrypted, portable: isPortable };
        default:
            return core.handle(method, params);
    }
}

function createWindow() {
    win = new BrowserWindow({
        width: 1280,
        height: 860,
        minWidth: 1040,
        minHeight: 680,
        title: '分日投稿助手',
        backgroundColor: '#f5f6f8',
        show: false,
        autoHideMenuBar: true,
        icon: path.join(__dirname, '..', 'assets', 'icon.ico'),
        webPreferences: {
            preload: path.join(__dirname, '..', 'preload', 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: false,
        },
    });
    win.once('ready-to-show', () => win.show());
    win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https?:\/\//i.test(url)) shell.openExternal(url);
        return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (e, url) => {
        if (url !== win.webContents.getURL()) {
            e.preventDefault();
            if (/^https?:\/\//i.test(url)) shell.openExternal(url);
        }
    });
}

async function runSmokeTest() {
    // 打开弹窗 + 上传状态各渲染一遍；机器慢（杀毒软件扫描新 exe）时每一步都慢，给足时间
    const t = setTimeout(() => {
        console.error('SMOKE TEST TIMEOUT');
        app.exit(2);
    }, 90000);
    try {
        await new Promise((r) => setTimeout(r, 1200));
        const result = await win.webContents.executeJavaScript('window.__biliSmokeTest()');
        // 上传相关的几种界面状态（排队中 / 上传中 / 投稿成功 / 失败）在真实渲染器里各渲染一遍，不联网。
        // 只测打开弹窗不够：v1.1.0 开发时一点“上传”就因为渲染报错白屏，而当时的冒烟测试没有渲染过“上传中”。
        try {
            result.uploadUi = await win.webContents.executeJavaScript('window.__biliUploadUiTest ? window.__biliUploadUiTest() : null');
        } catch (e) {
            result.uploadUi = { ok: false, errors: [`没跑起来：${e && e.message ? e.message : String(e)}`] };
        }
        if (!result.uploadUi || !result.uploadUi.ok) result.ok = false;
        // 可选：--smoke-media=<视频路径> 用打包环境里的 ffmpeg / ffprobe 实际检测一个视频
        const mediaArg = process.argv.find((a) => a.startsWith('--smoke-media='));
        if (mediaArg) {
            const file = mediaArg.slice('--smoke-media='.length).replace(/^"|"$/g, '');
            try {
                const checked = await require('./media/check').checkFile(core.tools(), file, { jumpMs: 500 });
                result.media = { ok: checked.ok, level: checked.level, summary: checked.summary };
            } catch (e) {
                result.media = { error: e && e.message ? e.message : String(e) };
            }
        }
        console.log(`SMOKE RESULT ${JSON.stringify(result)}`);
        // 可选：--smoke-demo 在截图前注入演示数据（仅文档截图用，不碰真实 state）
        if (process.argv.includes('--smoke-demo')) {
            try {
                require('./smoke-demo').injectDemoState(core);
                // 等界面把演示数据显示出来再截图（状态是防抖后推送的，机器慢的时候要等一会儿）
                for (let i = 0; i < 40; i++) {
                    await new Promise((r) => setTimeout(r, 100));
                    const shown = await win.webContents.executeJavaScript('document.querySelectorAll(".date-card").length').catch(() => 0);
                    if (shown) break;
                }
            } catch (e) {
                console.error(`SMOKE DEMO ERROR ${e && e.message ? e.message : String(e)}`);
            }
        }
        // 可选：--smoke-shot=<目录> 把主界面和“文件夹监控”弹窗各截一张图，方便人工核对桌面端画面
        const shotArg = process.argv.find((a) => a.startsWith('--smoke-shot='));
        if (shotArg) {
            const dir = shotArg.slice('--smoke-shot='.length).replace(/^"|"$/g, '');
            fs.mkdirSync(dir, { recursive: true });
            const shot = async (name) => {
                const image = await win.webContents.capturePage();
                fs.writeFileSync(path.join(dir, name), image.toPNG());
            };
            await new Promise((r) => setTimeout(r, 500));
            await shot('main.png');
            await win.webContents.executeJavaScript(`(() => {
                const b = Array.from(document.querySelectorAll('.sidebar button')).find((x) => x.innerText.includes('文件夹监控'));
                if (b) b.click();
            })()`);
            await new Promise((r) => setTimeout(r, 500));
            await shot('monitor.png');
            console.log(`SMOKE SHOTS ${dir}`);
        }
        clearTimeout(t);
        app.exit(result && result.ok ? 0 : 1);
    } catch (e) {
        console.error(`SMOKE ERROR ${e && e.message}`);
        clearTimeout(t);
        app.exit(1);
    }
}

// 便携模式：exe 旁边放一个名为“便携模式.txt”的文件，登录信息和设置就保存在 exe 旁边的 data 文件夹里，而不是 %APPDATA%
function applyPortableMode() {
    try {
        const exeDir = path.dirname(app.getPath('exe'));
        if (fs.existsSync(path.join(exeDir, '便携模式.txt'))) {
            app.setPath('userData', path.join(exeDir, 'data'));
            isPortable = true;
            return true;
        }
    } catch {
        /* 拿不到 exe 路径就按普通模式 */
    }
    return false;
}

// 必须在申请单实例锁之前判断：单实例锁和后续所有缓存都跟着 userData 走
applyPortableMode();

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (win) {
            if (win.isMinimized()) win.restore();
            win.focus();
        }
    });
    app.whenReady()
        .then(async () => {
            if (process.platform === 'win32') app.setAppUserModelId('bili-daily-uploader');
            await createCore();
            ipcMain.handle('bili:invoke', async (_e, method, params) => {
                try {
                    return { ok: true, data: await invoke(method, params) };
                } catch (e) {
                    return { ok: false, error: e && e.message ? e.message : String(e) };
                }
            });
            createWindow();
            if (process.argv.includes('--smoke-test')) {
                win.webContents.once('did-finish-load', () => runSmokeTest());
            } else {
                win.webContents.once('did-finish-load', () => core.initAccount());
            }
            app.on('activate', () => {
                if (BrowserWindow.getAllWindows().length === 0) createWindow();
            });
        })
        .catch((e) => {
            dialog.showErrorBox('分日投稿助手启动失败', (e && e.stack) || String(e));
            app.exit(1);
        });
    app.on('window-all-closed', () => {
        app.quit();
    });
    // 退出前收尾：停掉监控、中止进行中的检测 / 修复 / 上传并保存状态。
    // 不做这一步的话，关软件时正在检测的视频下次打开会一直卡在“检测中”，正在上传的会卡在“上传中”。
    app.on('before-quit', () => {
        if (core) core.shutdown();
    });
}
