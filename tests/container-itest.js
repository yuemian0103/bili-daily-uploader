// 容器集成测试（在宿主机上运行）：需要 Docker 和已经构建好的镜像 bili-daily:1.1.0，共 43 项检查。
// 用法：node tests/container-itest.js <项目目录> [镜像名]
// 它会：起一个模拟 B 站；用各种挂载 / 环境变量组合运行容器；通过网页接口走完整流程；最后清理容器、卷和临时文件。
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const project = path.resolve(process.argv[2]);
const IMAGE = process.argv[3] || 'bili-daily:1.1.0';
const { startMockBili } = require(path.join(project, 'tests', 'helpers', 'mockbili'));
const flvtool = require(path.join(project, 'tests', 'helpers', 'flvtool'));
const FFMPEG = path.join(project, 'bin', 'ffmpeg.exe');

const PORT = 17890; // 依次用 PORT、PORT+1 …
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let failures = 0;

function check(name, cond, detail) {
    results.push((cond ? '  [OK]   ' : '  [FAIL] ') + name + (detail ? '   — ' + String(detail).slice(0, 260) : ''));
    if (!cond) failures++;
}

function docker(args, opts = {}) {
    const r = spawnSync('docker', args, { encoding: 'utf8', timeout: opts.timeout || 120000 });
    if (r.error) throw r.error;
    return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

async function until(fn, timeoutMs, label) {
    const end = Date.now() + timeoutMs;
    for (;;) {
        let v = null;
        try {
            v = await fn();
        } catch {
            v = null;
        }
        if (v) return v;
        if (Date.now() > end) throw new Error('等待超时：' + label);
        await sleep(400);
    }
}

function api(port, method, params, token) {
    return fetch(`http://127.0.0.1:${port}/api`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify({ method, params: params || {} }),
    });
}
const data = async (r) => {
    const body = await r.json();
    if (!body.ok) throw new Error(body.error);
    return body.data;
};
async function login(port, password) {
    const r = await fetch(`http://127.0.0.1:${port}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    return { status: r.status, ...(await r.json()) };
}

async function waitReady(port) {
    await until(
        async () => {
            try {
                const r = await fetch(`http://127.0.0.1:${port}/app-info`, { signal: AbortSignal.timeout(2000) });
                return r.ok;
            } catch {
                return false;
            }
        },
        60000,
        '容器启动 (port ' + port + ')'
    );
}

/** 等到所有检测 / 修复 / 上传都停下来。 */
async function waitIdle(port, token, timeoutMs = 180000) {
    return until(
        async () => {
            const v = await data(await api(port, 'state:get', {}, token));
            const videos = Object.values(v.videos);
            const rt = v.runtime;
            const busy = rt.checkActive || rt.checkQueued || rt.uploadActive || rt.uploadQueue.length || videos.some((x) => x.fixing || x.checkState === 'checking');
            return busy ? null : v;
        },
        timeoutMs,
        '检测 / 修复 / 上传完成'
    );
}

// 测试用的假登录：不连真实的 B 站，只用来让上传流程把 Cookie 发给模拟服务器
const FAKE_LOGIN = { cookie_info: { cookies: [{ name: 'SESSDATA', value: 's' }, { name: 'bili_jct', value: 'csrf' }, { name: 'DedeUserID', value: '1' }], domains: ['.bilibili.com'] }, sso: [], token_info: {}, platform: 'web' };

async function main() {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-itest-'));
    const recRoot = path.join(work, 'recordings');
    const recDir = path.join(recRoot, '某某主播');
    const monDir = path.join(recRoot, '监控');
    const dataDir = path.join(work, 'data');
    for (const d of [recDir, monDir, dataDir]) fs.mkdirSync(d, { recursive: true });

    // ---- 样本：一个干净的 FLV、两个时间戳回退的 FLV
    const enc = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2'];
    const clean = path.join(work, 'clean.flv');
    spawnSync(FFMPEG, ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '4', ...enc, '-f', 'flv', clean], { stdio: 'pipe' });
    fs.copyFileSync(clean, path.join(recDir, '某某_2025-11-30 20-00-00.flv'));
    flvtool.patchFlvTimestamps(clean, path.join(recDir, '某某_2025-11-30 21-00-00.flv'), { fromMs: 2000, deltaMs: -1200 });
    flvtool.patchFlvTimestamps(clean, path.join(recDir, '某某_2025-11-30 22-00-00.flv'), { fromMs: 1500, deltaMs: 900 });

    // 模拟 B 站跑在宿主机上，容器通过 host.docker.internal 访问
    const mock = await startMockBili({ failMulti: false, advertiseHost: 'host.docker.internal' });

    const names = [];
    const volumes = [];
    let port = PORT;
    const run = (name, extra, env, hostDataDir, opts = {}) => {
        names.push(name);
        const p = port++;
        // 默认把录像目录以读写方式挂到 /recordings；opts.recordings === false 时由 extra 自己提供挂载参数
        const args = ['run', '-d', '--name', name, '-p', `127.0.0.1:${p}:17821`];
        if (opts.recordings !== false) args.push('-v', `${recRoot}:/recordings`);
        if (hostDataDir) args.push('-v', `${hostDataDir}:/data`);
        for (const [k, v] of Object.entries(env || {})) args.push('-e', `${k}=${v}`);
        args.push(...(extra || []), IMAGE);
        const r = docker(args);
        if (r.status !== 0) throw new Error('docker run 失败：' + r.err);
        return p;
    };
    const cleanup = () => {
        for (const n of names) docker(['rm', '-f', n]);
        for (const v of volumes) docker(['volume', 'rm', v]);
        try {
            mock.server.close();
        } catch {
            /* ignore */
        }
        try {
            fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
        } catch {
            /* Windows 上刚写过的文件可能暂时被占用，留给系统清理 */
        }
    };

    try {
        // ============================================================ 1) 主流程
        console.log('\n[1] 主流程：访问密码 → 导入 → 检测 → 修复 → 上传提交 → 文件夹监控 → 停止 / 重启');
        fs.writeFileSync(path.join(dataDir, 'credentials.json'), JSON.stringify(FAKE_LOGIN));
        const P1 = run('bd-itest-main', [], { BILI_DAILY_PASSWORD: 'test1234', BILI_DAILY_API_BASE: `http://host.docker.internal:${mock.port}` }, dataDir);
        await waitReady(P1);

        check('没有令牌时接口返回 401', (await api(P1, 'state:get')).status === 401);
        const info = await (await fetch(`http://127.0.0.1:${P1}/app-info`)).json();
        check('健康检查接口不需要登录，也不泄露数据目录', info.authRequired === true && info.dataDir === undefined, JSON.stringify(info));
        check('访问密码错误被拒绝', (await login(P1, 'nope')).status === 401);
        const auth = await login(P1, 'test1234');
        check('访问密码正确可以登录', auth.status === 200 && !!auth.token);
        const token = auth.token;
        check('登录后 /app-info 显示数据目录 /data', (await (await fetch(`http://127.0.0.1:${P1}/app-info`, { headers: { Authorization: 'Bearer ' + token } })).json()).dataDir === '/data');
        check('容器时区为 Asia/Shanghai', docker(['exec', 'bd-itest-main', 'date', '+%z']).out === '+0800', docker(['exec', 'bd-itest-main', 'date', '+%z']).out);

        const tools = await data(await api(P1, 'tools:info', {}, token));
        check('容器里找到镜像自带的 ffmpeg / ffprobe', !!tools.ffmpeg && !!tools.ffprobe, `${tools.ffmpeg} | ${tools.ffprobe}`);
        check('有 libx264 编码器', !!(tools.encoders && tools.encoders.libx264), JSON.stringify(tools.encoders));
        console.log('          ffmpeg 版本：' + String(tools.ffmpegVersion || '').split('\n')[0]);

        const listed = await data(await api(P1, 'fs:listDir', { path: '/recordings' }, token));
        check('文件夹浏览：/recordings 下能看到中文文件夹', listed.dirs.some((d) => d.name === '某某主播'), listed.dirs.map((d) => d.name).join(','));
        const roots = await data(await api(P1, 'fs:listDir', { path: '' }, token));
        check('文件夹浏览：默认从 /recordings 这种常用挂载点开始', Array.isArray(roots.suggested) && roots.suggested[0] === '/recordings', JSON.stringify(roots.suggested));

        const imported = await data(await api(P1, 'import', { paths: ['/recordings/某某主播'] }, token));
        check('导入 NAS 路径下的录像并自动按日期分组', imported.added === 3 && imported.days === 1 && imported.keys.length === 1, JSON.stringify(imported));
        let state = await waitIdle(P1, token);
        // 模板 = 一个主播的一天（键 = 日期@主播档案）；这里的录像都属于同一个主播，按日期就能找到模板
        const onDate = (view, date) => view.keys.map((k) => view.templates[k]).find((t) => t.date === date);
        const key30 = state.keys[0];
        const byName = Object.fromEntries(Object.values(state.videos).map((v) => [v.name, v]));
        check('干净的 FLV 检测通过', byName['某某_2025-11-30 20-00-00.flv'].check.ok === true, byName['某某_2025-11-30 20-00-00.flv'].check.summary);
        check('有时间戳回退的 FLV 被拦截', byName['某某_2025-11-30 21-00-00.flv'].check.ok === false, byName['某某_2025-11-30 21-00-00.flv'].check.summary);

        // 上传被拦住时接口本身不报错（ok: true），原因记在这一天的上传状态里
        await api(P1, 'upload:start', { keys: [key30] }, token);
        const blockErr = (onDate(await data(await api(P1, 'state:get', {}, token)), '2025-11-30').upload || {}).error || '';
        check('检测不通过时上传被拦住，并写明是哪个文件', /检测不通过/.test(blockErr) && /某某_2025-11-30 21-00-00\.flv/.test(blockErr), blockErr);

        await api(P1, 'fix:start', { id: byName['某某_2025-11-30 21-00-00.flv'].id, method: 'auto' }, token);
        await api(P1, 'fix:start', { id: byName['某某_2025-11-30 22-00-00.flv'].id, method: 'reencode' }, token);
        state = await until(
            async () => {
                const v = await data(await api(P1, 'state:get', {}, token));
                const all = Object.values(v.videos);
                return !v.runtime.checkActive && !v.runtime.checkQueued && all.every((x) => !x.fixing) && all.filter((x) => x.fix || x.fixError).length === 2 ? v : null;
            },
            240000,
            '两个修复完成'
        );
        state = await waitIdle(P1, token);
        const lossless = Object.values(state.videos).find((v) => v.name.includes('21-00-00'));
        const reencoded = Object.values(state.videos).find((v) => v.name.includes('22-00-00'));
        check('无损修复（容器里的 Linux 版 ffmpeg）后通过检测', !!(lossless.fix && lossless.fix.method === 'lossless' && lossless.check.ok), lossless.fixError || lossless.check.summary);
        check('重新压制成 MP4（libx264）后通过检测', !!(reencoded.fix && reencoded.fix.method === 'reencode' && reencoded.check.ok), reencoded.fixError || `${reencoded.fix && reencoded.fix.encoder} | ${reencoded.check.summary}`);
        check('修复后的文件出现在挂载的录像文件夹里', fs.existsSync(path.join(recDir, '某某_2025-11-30 21-00-00.修复.flv')) && fs.existsSync(path.join(recDir, '某某_2025-11-30 22-00-00.修复.mp4')));

        await api(P1, 'upload:start', { keys: [key30] }, token);
        const uploaded = await until(
            async () => {
                const v = await data(await api(P1, 'state:get', {}, token));
                const t = v.templates[key30];
                return t.upload && ['done', 'failed'].includes(t.upload.state) && !v.runtime.uploadActive && !v.runtime.uploadQueue.length ? t : null;
            },
            180000,
            '上传完成'
        );
        check('容器里完成分片上传并提交稿件', uploaded.upload.state === 'done' && mock.state.submits.length === 1, uploaded.upload.error || '');
        check('稿件是 3 个视频合并的多 P', mock.state.submits[0] && mock.state.submits[0].videos.length === 3, JSON.stringify((mock.state.submits[0] || {}).videos));
        const bytes = Buffer.concat(mock.state.lastParts.map((p) => mock.state.chunks[`up${mock.state.uploadIds}:${p.partNumber - 1}`]));
        check('上传的内容与（修复后的）文件逐字节一致', bytes.equals(fs.readFileSync(path.join(recDir, '某某_2025-11-30 22-00-00.修复.mp4'))));

        // ---- 文件夹监控：录完一个新文件后自动检测并投稿
        await data(await api(P1, 'monitor:start', { config: { folders: ['/recordings/监控'], intervalSec: 5, stableCount: 1, maxEmptyChecks: 2, autoUpload: true, uploadMode: 'single', autoFix: true }, autoStart: true }, token));
        await sleep(1200);
        fs.copyFileSync(clean, path.join(monDir, '某某_2025-12-01 20-00-00.flv'));
        const after = await until(
            async () => {
                const v = await data(await api(P1, 'state:get', {}, token));
                const t = onDate(v, '2025-12-01');
                return !v.runtime.monitor.running && t && t.upload && ['done', 'failed'].includes(t.upload.state) && !v.runtime.uploadActive && !v.runtime.uploadQueue.length ? v : null;
            },
            180000,
            '监控结束并投稿'
        );
        check('文件夹监控：新录像自动加入、检测并投稿', onDate(after, '2025-12-01').upload.state === 'done' && mock.state.submits.length === 2, onDate(after, '2025-12-01').upload.error || '');
        check('“随软件启动自动监控”的设置已保存', after.monitorAutoStart === true);
        check('日志写到了数据目录（宿主机上可见）', fs.existsSync(path.join(dataDir, '日志.log')));

        // ---- 停止信号
        const t0 = Date.now();
        docker(['stop', '-t', '15', 'bd-itest-main'], { timeout: 60000 });
        const stopped = docker(['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', 'bd-itest-main']).out;
        const logs = docker(['logs', 'bd-itest-main']).out;
        check(`docker stop 后容器正常退出（状态码 0，用时 ${Math.round((Date.now() - t0) / 1000)} 秒）`, stopped === 'exited 0', stopped);
        check('退出前打印了“收到 SIGTERM，正在保存并退出”', /收到 SIGTERM/.test(logs));

        // ---- 重启：数据保留、令牌仍有效、监控自动继续
        docker(['start', 'bd-itest-main']);
        await waitReady(P1);
        await sleep(2500);
        const again = await data(await api(P1, 'state:get', {}, token));
        const againDays = again.keys.map((k) => again.templates[k].date);
        check('容器重启后录像列表和设置都还在', againDays.length === 2 && Object.keys(again.videos).length === 4, JSON.stringify(againDays));
        check('容器重启后已登录的浏览器不用重新登录（令牌仍有效）', true);
        check('勾选了自动开始后，重启会自动继续文件夹监控', again.runtime.monitor.running === true, JSON.stringify({ running: again.runtime.monitor.running, last: again.runtime.monitor.lastMessage }));
        await waitIdle(P1, token, 120000).catch(() => {});

        // ============================================================ 2) 健康检查
        console.log('\n[2] Docker 健康检查');
        const health = await until(() => {
            const h = docker(['inspect', '--format', '{{.State.Health.Status}}', 'bd-itest-main']).out;
            return h === 'healthy' ? h : null;
        }, 100000, '健康检查变为 healthy');
        check('容器的健康检查状态为 healthy', health === 'healthy');

        // ============================================================ 3) 自动生成访问密码
        console.log('\n[3] 监听局域网地址但没有设置密码：自动生成访问密码');
        const data3 = path.join(work, 'data3');
        fs.mkdirSync(data3, { recursive: true });
        const P3 = run('bd-itest-gen', [], {}, data3);
        await waitReady(P3);
        const genLogs = docker(['logs', 'bd-itest-gen']).out;
        const generated = genLogs.match(/已自动生成访问密码\s+([A-Z2-9]{10})/);
        check('启动日志里打印了自动生成的访问密码', !!generated, generated ? generated[1] : genLogs.slice(0, 300));
        check('没有密码时接口被拒绝', (await api(P3, 'state:get')).status === 401);
        check('用自动生成的密码可以登录', (await login(P3, generated ? generated[1] : 'x')).status === 200);
        check('密码文件保存在数据目录，而且不含明文', fs.existsSync(path.join(data3, '访问密码.json')) && generated && !fs.readFileSync(path.join(data3, '访问密码.json'), 'utf8').includes(generated[1]));

        // ============================================================ 4) 只读挂载
        console.log('\n[4] 录像以只读方式挂载');
        const data4 = path.join(work, 'data4');
        fs.mkdirSync(data4, { recursive: true });
        const P4 = run('bd-itest-ro', ['--mount', `type=bind,src=${recRoot},dst=/recordings,readonly`], { BILI_DAILY_PASSWORD: 'test1234' }, data4, { recordings: false });
        await waitReady(P4);
        const token4 = (await login(P4, 'test1234')).token;
        await data(await api(P4, 'import', { paths: ['/recordings/某某主播/某某_2025-11-30 21-00-00.flv'] }, token4));
        await waitIdle(P4, token4);
        const broken4 = Object.values((await data(await api(P4, 'state:get', {}, token4))).videos)[0];
        check('只读挂载下可以读取并检测录像', broken4.check && broken4.check.ok === false, broken4.check && broken4.check.summary);
        await api(P4, 'fix:start', { id: broken4.id, method: 'auto' }, token4);
        const fixed4 = await until(
            async () => {
                const v = Object.values((await data(await api(P4, 'state:get', {}, token4))).videos)[0];
                return !v.fixing && (v.fixError || v.fix) ? v : null;
            },
            60000,
            '只读挂载下的修复'
        );
        check('只读挂载时修复失败，并给出能看懂的原因', !fixed4.fix && !!fixed4.fixError, fixed4.fixError);

        // ============================================================ 5) PUID / PGID
        console.log('\n[5] 以指定用户运行（PUID / PGID）');
        const vol = 'bd-itest-data';
        volumes.push(vol);
        docker(['volume', 'create', vol]);
        const logsOf = (name) => {
            const r = docker(['logs', name]);
            return r.out + '\n' + r.err; // 启动失败的报错在 stderr
        };
        const waitExited = (name) =>
            until(() => {
                const s = docker(['inspect', '--format', '{{.State.Status}}', name]).out;
                return s === 'exited' ? s : null;
            }, 30000, '容器退出 ' + name);
        const puidEnv = { BILI_DAILY_PASSWORD: 'test1234', PUID: '1000', PGID: '1000' };
        // 5a：用 user: 直接指定用户（入口脚本没有 root 权限，改不了归属），数据目录属于 root → 必须启动失败并说明原因
        run('bd-itest-puid-bad', ['--user', '1000:1000', '--mount', `type=volume,src=${vol},dst=/data`], puidEnv);
        await waitExited('bd-itest-puid-bad');
        const badState = docker(['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', 'bd-itest-puid-bad']).out;
        const badLogs = logsOf('bd-itest-puid-bad');
        check('这个用户写不了数据目录、又改不了归属时：启动失败（退出码 1），并在日志里说明原因', badState === 'exited 1' && /数据目录不可写/.test(badLogs) && /PUID \/ PGID/.test(badLogs), badState + ' | ' + badLogs.split('\n').filter((l) => /数据目录/.test(l)).join(' ').slice(0, 200));

        // 5b：默认以 root 启动 + PUID / PGID：入口脚本先把数据目录交给该用户，再降权运行。
        //     Docker 会在每次启动时把空数据卷的归属改回 root，所以不能指望事先手动 chown
        const P5 = run('bd-itest-puid', ['--mount', `type=volume,src=${vol},dst=/data`], puidEnv);
        await waitReady(P5);
        const exec5 = (cmd) => docker(['exec', 'bd-itest-puid', 'sh', '-c', cmd]).out;
        const proc5 = exec5('p=$(pgrep -f "^node main/web.js" | head -n 1); echo "$p $(stat -c %u:%g /proc/$p)"');
        check('入口脚本打印了降权提示', /以 UID=1000 GID=1000 运行/.test(logsOf('bd-itest-puid')), logsOf('bd-itest-puid').split('\n').slice(0, 3).join(' | '));
        check('数据目录被改成属于该用户（不是 root）', exec5('stat -c %u:%g /data') === '1000:1000', exec5('stat -c %u:%g /data'));
        check('服务进程以这个用户运行', /^\d+ 1000:1000$/.test(proc5), proc5);
        const token5 = (await login(P5, 'test1234')).token;
        await data(await api(P5, 'settings:set', { patch: { jumpMs: 500 } }, token5));
        check('这个用户写入的数据文件属于它（不是 root）', exec5('stat -c %u:%g /data/state.json') === '1000:1000', exec5('stat -c %u:%g /data/state.json'));
        docker(['rm', '-f', 'bd-itest-puid']);

        // 5c：之前以 root 运行时留下的文件，加上 PUID 后也一并改成该用户的（否则设置、登录信息写不进去）
        docker(['run', '--rm', '--user', 'root', '--mount', `type=volume,src=${vol},dst=/data`, '--entrypoint', 'sh', IMAGE, '-c', 'echo x > /data/旧文件.txt']);
        const P5c = run('bd-itest-puid2', ['--mount', `type=volume,src=${vol},dst=/data`], puidEnv);
        await waitReady(P5c);
        const oldOwner = docker(['exec', 'bd-itest-puid2', 'stat', '-c', '%u:%g', '/data/旧文件.txt']).out;
        check('数据目录里原来属于 root 的文件，启动后也改成了该用户的', oldOwner === '1000:1000', oldOwner);
        const token5c = (await login(P5c, 'test1234')).token;
        const st5c = await data(await api(P5c, 'state:get', {}, token5c));
        check('换用户重启后，之前保存的设置还在', st5c.settings.jumpMs === 500, JSON.stringify({ jumpMs: st5c.settings.jumpMs }));

        // 5d：数据目录只读：入口脚本改不了归属（只提示、不中断），服务启动时说明是只读
        run('bd-itest-puid-ro', ['--mount', `type=volume,src=${vol},dst=/data,readonly`], puidEnv);
        await waitExited('bd-itest-puid-ro');
        const roState = docker(['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', 'bd-itest-puid-ro']).out;
        const roLogs = logsOf('bd-itest-puid-ro');
        check('数据目录只读时：入口脚本提示改不了归属，服务启动失败并说明是只读', roState === 'exited 1' && /没能把数据目录/.test(roLogs) && /被挂载成了只读/.test(roLogs), roState + ' | ' + roLogs.split('\n').filter((l) => /入口|数据目录/.test(l)).join(' ').slice(0, 220));
    } catch (e) {
        failures++;
        results.push('  [FAIL] 测试脚本中断：' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e));
    } finally {
        cleanup();
    }
    console.log('\n================ 结果 ================');
    for (const r of results) console.log(r);
    console.log(`\n通过 ${results.length - failures} 项，失败 ${failures} 项`);
    process.exit(failures ? 1 : 0);
}

main();
