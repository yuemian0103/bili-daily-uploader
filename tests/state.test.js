'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Core } = require('../main/core');

function makeCore(dir) {
    return new Core({
        dataDir: path.join(dir, 'data'),
        credentials: { load: () => null, save: () => {}, clear: () => {} },
        qrToDataUrl: async () => '',
    });
}

test('状态事件推送的是界面用的完整视图（dates / summary / runtime），与 state:get 一致', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-daily-state-'));
    const core = makeCore(dir);
    try {
        const states = [];
        core.on('event', (e) => {
            if (e.type === 'state') states.push(e.state);
        });
        const file = path.join(dir, '某某_2025-01-02 20-00-00.flv');
        fs.writeFileSync(file, Buffer.alloc(4096, 1));
        core.handle('import', { paths: [file] });
        await new Promise((r) => setTimeout(r, 200));

        assert.ok(states.length >= 1, '导入后应推送状态事件');
        const pushed = states[states.length - 1];
        const fetched = await core.handle('state:get');
        for (const key of ['dates', 'runtime']) assert.ok(pushed[key], '状态事件里应有 ' + key);
        // runtime 里有随时间变化的队列状态，只比较结构；dates 是稳定的，可以整体比较
        assert.deepEqual(pushed.dates, fetched.dates, '状态事件的 dates 应与 state:get 一致');
        assert.deepEqual(Object.keys(pushed.runtime).sort(), Object.keys(fetched.runtime).sort());
        assert.deepEqual(pushed.dates, ['2025-01-02']);
        const t = pushed.templates['2025-01-02'];
        assert.equal(t.summary.total, 1, '模板上应带 summary');
        assert.ok(t.rendered && t.rendered.title, '模板上应带渲染结果');
        assert.equal(pushed.runtime.monitor.running, false, '应带监控状态');
    } finally {
        core.monitor.stop('manual', true);
        // 等 emitState 的防抖定时器把 state.json 写完，再删目录（Windows 下写入中会 EPERM）
        await new Promise((r) => setTimeout(r, 250));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    }
});

function fakeVideo(core, date, id, patch = {}) {
    core.state.templates[date] = core.state.templates[date] || { date, profileId: null, overrides: null, videos: [], upload: null, createdAt: Date.now() };
    const v = {
        id, path: `${id}.flv`, name: `${id}.flv`, date, size: 1,
        checkState: 'none', check: null, fixing: null, fixedPath: null,
        autoFixTried: false, history: null, watched: false,
        ...patch,
    };
    core.state.videos[id] = v;
    core.state.templates[date].videos.push(id);
    return v;
}

test('全自动：检测不通过自动修复，修好后自动上传', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-daily-auto-'));
    const core = makeCore(dir);
    try {
        Object.assign(core.state.settings, { autoAll: true });
        core.login = { cookie_info: {} };
        const date = '2026-02-01';
        fakeVideo(core, date, 'v1', { checkState: 'done', check: { ok: false, issues: [{ severity: 'warn', fixable: true }] } });

        let fixCalled = 0;
        core.startFix = async ({ id }) => {
            fixCalled++;
            const v = core.state.videos[id];
            v.check = { ok: true, issues: [] };
            v.checkState = 'done';
            core.maybeAutoFlow(v.date);
            return { started: true };
        };
        const uploaded = [];
        core.startUpload = ({ dates }) => {
            uploaded.push(...dates);
            return { queued: dates };
        };

        core.maybeAutoFlow(date);
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(fixCalled, 1, '可修复的问题应自动修一次');
        assert.deepEqual(uploaded, [date], '修好且整日就绪后自动上传');
    } finally {
        core.monitor.stop('manual', true);
    }
});

test('全自动：同一天还有视频没检测完时不提前上传；修不了的不反复自动修', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-daily-auto2-'));
    const core = makeCore(dir);
    try {
        Object.assign(core.state.settings, { autoAll: true });
        core.login = { cookie_info: {} };
        const date = '2026-02-02';
        fakeVideo(core, date, 'v1', { checkState: 'done', check: { ok: true, issues: [] } });
        fakeVideo(core, date, 'v2', { checkState: 'none', check: null });

        const uploaded = [];
        core.startUpload = ({ dates }) => uploaded.push(...dates);
        core.maybeAutoFlow(date);
        assert.equal(uploaded.length, 0, '还有视频没检测完时不能上传');

        const bad = fakeVideo(core, '2026-02-03', 'v3', { checkState: 'done', check: { ok: false, issues: [{ severity: 'error', fixable: false }] } });
        let fixCalled = 0;
        core.startFix = async () => {
            fixCalled++;
            return { started: true };
        };
        core.maybeAutoFlow('2026-02-03');
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(fixCalled, 0, '读取失败这类修不了的文件不应自动修');
        assert.equal(bad.autoFixTried, false);
    } finally {
        core.monitor.stop('manual', true);
    }
});

test('结构防回归：设置里有全自动总开关与三个单项开关', () => {
    const ROOT = path.join(__dirname, '..');
    const coreSrc = fs.readFileSync(path.join(ROOT, 'main/core.js'), 'utf8');
    const appSrc = fs.readFileSync(path.join(ROOT, 'renderer/app.js'), 'utf8');
    const htmlSrc = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
    for (const key of ['autoAll', 'autoCheckOnAdd', 'autoFixOnAdd', 'autoUploadOnDone']) {
        assert.match(coreSrc, new RegExp(key), `核心应支持 ${key}`);
        assert.match(appSrc, new RegExp(key), `前端设置应包含 ${key}`);
    }
    assert.match(htmlSrc, /启用全自动：导入后自动检测/, '设置界面应有全自动总开关');
    assert.match(htmlSrc, /检测不通过时自动修复/, '设置界面应有自动修复开关');
    assert.match(htmlSrc, /检测\/修复通过后自动上传/, '设置界面应有自动上传开关');
    assert.match(coreSrc, /maybeAutoFlow\(video\.date\)/, '检测/修复完成后应触发全自动调度');
});
