'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createApp, listDir } = require('../main/web');
const { AccessControl } = require('../main/webauth');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function removeDir(dir) {
    await sleep(150);
    try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        /* 留给系统清理临时目录 */
    }
}

/** 起一个网页服务（随机端口）。dir 结构：{ root, data, videos } */
async function startApp(t, opts = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-daily-web-'));
    const data = path.join(root, 'data');
    const videos = path.join(root, 'recordings', '某某主播');
    fs.mkdirSync(videos, { recursive: true });
    fs.writeFileSync(path.join(videos, '2025-11-30 19-30-00.flv'), 'x');
    fs.writeFileSync(path.join(videos, '说明.txt'), 'x');
    fs.writeFileSync(path.join(videos, '封面.png'), 'x');
    fs.mkdirSync(path.join(videos, '子文件夹'));
    const app = createApp({ port: 0, quiet: true, dataDir: data, ...opts });
    const { port } = await app.listen();
    const base = `http://127.0.0.1:${port}`;
    const call = (method, params, token) =>
        fetch(`${base}/api`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
            body: JSON.stringify({ method, params }),
        });
    const login = async (password) => {
        const r = await fetch(`${base}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
        return { status: r.status, ...(await r.json()) };
    };
    const stop = async () => {
        app.core.shutdown();
        // fetch 留下的keep-alive 连接会让 server.close 一直等，先强制断开
        if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
        await new Promise((r) => app.server.close(r));
        await removeDir(root);
    };
    t.after(stop);
    return { app, base, call, login, root, videos, data };
}

test('网页服务（只监听本机、没有密码）：不用登录就能用', async (t) => {
    const { base, call } = await startApp(t);
    const info = await (await fetch(`${base}/app-info`)).json();
    assert.equal(info.platform, 'web');
    assert.equal(info.authRequired, false);
    assert.ok(info.dataDir, '没有密码时直接带上数据目录');
    const r = await (await call('state:get')).json();
    assert.equal(r.ok, true);
    assert.ok(Array.isArray(r.data.dates));
    const page = await fetch(base + '/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<div id="app"/);
    const script = await fetch(base + '/app.js');
    assert.equal(script.status, 200);
    assert.equal((await fetch(base + '/../main/core.js')).status, 404, '不能读到界面目录以外的文件');
    assert.equal((await fetch(base + '/%2e%2e%2fmain%2fcore.js')).status, 404);
    assert.equal((await fetch(base + '/no-such-file')).status, 404);
});

test('网页服务（有访问密码）：没有令牌一律拒绝，登录后才可用', async (t) => {
    const { app, base, call, login } = await startApp(t, { password: 'test-pass-1' });
    assert.equal(app.access.required, true);
    assert.equal(app.access.fromEnv, true);

    const info = await (await fetch(`${base}/app-info`)).json();
    assert.equal(info.authRequired, true);
    assert.equal(info.dataDir, undefined, '没登录时不暴露数据目录');

    const anon = await call('state:get');
    assert.equal(anon.status, 401);
    assert.equal((await call('state:get', undefined, 'deadbeef.0123456789ab.' + 'a'.repeat(64))).status, 401, '伪造的令牌不行');

    const bad = await login('wrong');
    assert.equal(bad.status, 401);
    assert.match(bad.error, /密码不正确/);

    const ok = await login('test-pass-1');
    assert.equal(ok.status, 200);
    assert.ok(ok.token);
    const authed = await call('state:get', undefined, ok.token);
    assert.equal(authed.status, 200);
    assert.equal((await authed.json()).ok, true);

    // 事件长轮询：要先发起轮询、再制造一个状态变化，它才会返回
    const poll = fetch(`${base}/events?since=0`, { headers: { Authorization: 'Bearer ' + ok.token } });
    await sleep(150);
    await call('settings:set', { patch: {} }, ok.token);
    const events = await poll;
    assert.equal(events.status, 200, '带令牌可以长轮询事件');
    const payload = await events.json();
    assert.equal(payload.events[0].type, 'state');
    const eventsAnon = await fetch(`${base}/events?since=0`);
    assert.equal(eventsAnon.status, 401, '不带令牌不能长轮询事件');

    // 页面本身不需要登录（要先能看到登录框）
    assert.equal((await fetch(base + '/')).status, 200);
    assert.equal((await fetch(base + '/styles.css')).status, 200);

    // 退出登录后令牌失效
    const out = await fetch(`${base}/logout`, { method: 'POST', headers: { Authorization: 'Bearer ' + ok.token } });
    assert.equal(out.status, 200);
    assert.equal((await call('state:get', undefined, ok.token)).status, 401);
});

test('网页服务（监听局域网地址、没设密码）：自动生成访问密码', async (t) => {
    const { app, base, call, login } = await startApp(t, { password: null, host: '0.0.0.0' });
    assert.ok(app.access.generatedPassword, '应自动生成密码');
    assert.ok(fs.existsSync(path.join(app.dataDir, '访问密码.json')));
    assert.equal((await call('state:get')).status, 401);
    const ok = await login(app.access.generatedPassword);
    assert.equal(ok.status, 200);
    assert.equal((await call('state:get', undefined, ok.token)).status, 200);
});

test('在界面上修改访问密码：旧令牌失效、新密码可登录；环境变量指定的密码不允许修改', async (t) => {
    const lan = await startApp(t, { password: null, host: '0.0.0.0' });
    const first = await lan.login(lan.app.access.generatedPassword);
    assert.equal(first.status, 200);
    const changed = await (await lan.call('access:setPassword', { password: 'brand-new-7' }, first.token)).json();
    assert.equal(changed.ok, true, changed.error);
    assert.equal((await lan.call('state:get', undefined, first.token)).status, 401, '改密码后旧令牌失效');
    assert.equal((await lan.login(lan.app.access.generatedPassword)).status, 401, '旧密码不能再登录');
    const second = await lan.login('brand-new-7');
    assert.equal(second.status, 200, '新密码可以登录');
    const tooShort = await (await lan.call('access:setPassword', { password: '12' }, second.token)).json();
    assert.equal(tooShort.ok, false);
    // 相当于重启：从数据目录重新加载后，新密码仍然有效
    const fresh = new AccessControl({ dataDir: lan.data });
    assert.ok(fresh.login('brand-new-7').token);
    assert.ok(!fresh.login(lan.app.access.generatedPassword).token);

    const env = await startApp(t, { password: 'env-pass-1' });
    const r = await env.login('env-pass-1');
    const denied = await (await env.call('access:setPassword', { password: 'another-9' }, r.token)).json();
    assert.equal(denied.ok, false);
    assert.match(denied.error, /环境变量/);
});

test('文件夹浏览：只列文件夹和指定类型的文件', async (t) => {
    const { call, login, videos } = await startApp(t, { password: 'test-pass-1' });
    const { token } = await login('test-pass-1');
    const video = (await (await call('fs:listDir', { path: videos }, token)).json()).data;
    assert.equal(video.path, path.resolve(videos));
    assert.deepEqual(
        video.dirs.map((d) => d.name),
        ['子文件夹']
    );
    assert.deepEqual(
        video.files.map((f) => f.name),
        ['2025-11-30 19-30-00.flv'],
        '默认只列视频文件'
    );
    assert.ok(video.parent, '应带上级文件夹路径');

    const image = (await (await call('fs:listDir', { path: videos, fileKind: 'image' }, token)).json()).data;
    assert.deepEqual(
        image.files.map((f) => f.name),
        ['封面.png']
    );

    const roots = (await (await call('fs:listDir', { path: '' }, token)).json()).data;
    assert.equal(roots.path, '');
    assert.ok(Array.isArray(roots.roots) && roots.roots.length >= 1, '应列出根目录');
    assert.ok(Array.isArray(roots.suggested));

    const fileTarget = (await (await call('fs:listDir', { path: path.join(videos, '说明.txt') }, token)).json()).data;
    assert.equal(fileTarget.path, path.resolve(videos), '传入文件路径时列出它所在的文件夹');

    const missing = await (await call('fs:listDir', { path: path.join(videos, '不存在') }, token)).json();
    assert.equal(missing.ok, false);
    assert.match(missing.error, /不存在/);

    assert.equal((await (await call('fs:listDir', { path: videos })).json()).ok, false, '不登录不能用');
    // 直接调用函数的形式也可以
    assert.deepEqual(
        listDir(videos).files.map((f) => f.name),
        ['2025-11-30 19-30-00.flv']
    );
});
