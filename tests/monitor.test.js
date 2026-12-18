'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tools = require('../main/media/ffmpeg');
const { Core } = require('../main/core');
const { tplByDate, keyByDate } = require('./helpers/templates');
const { normalizeConfig } = require('../main/monitor');
const flvtool = require('./helpers/flvtool');
const { startMockBili } = require('./helpers/mockbili');

const located = tools.locate();
const FFMPEG = located.ffmpeg;
const SKIP = !FFMPEG || !located.ffprobe ? '需要 bin/ 下的 ffmpeg 与 ffprobe' : false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 测试结束后删掉临时目录：先等 core 里防抖的保存定时器把 state.json 写完（Windows 下写入中的文件会 EPERM）。 */
async function removeDir(dir) {
    await sleep(300);
    try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        /* 删不掉也不影响测试结论，留给系统清理临时目录 */
    }
}

async function until(fn, timeout, label) {
    const end = Date.now() + timeout;
    for (;;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() > end) throw new Error(`等待超时：${label}`);
        await sleep(250);
    }
}

const FAKE_LOGIN = { cookie_info: { cookies: [{ name: 'SESSDATA', value: 's' }, { name: 'bili_jct', value: 'csrf' }, { name: 'DedeUserID', value: '1' }] }, token_info: {} };

function makeCore(dir) {
    return new Core({
        dataDir: path.join(dir, 'data'),
        credentials: { load: () => null, save: () => {}, clear: () => {} },
        qrToDataUrl: async () => 'data:image/png;base64,',
    });
}

test('normalizeConfig：与原版一致的取值范围', () => {
    const c = normalizeConfig({ folders: [' a ', ''], intervalSec: 1, stableCount: 99, maxEmptyChecks: 0, minFileSizeMb: -3, uploadMode: 'multi' });
    assert.deepEqual(c.folders, ['a']);
    assert.equal(c.intervalSec, 5);
    assert.equal(c.stableCount, 5);
    assert.equal(c.maxEmptyChecks, 1);
    assert.equal(c.minFileSizeMb, 0);
    assert.equal(c.uploadMode, 'multi');
    assert.equal(normalizeConfig({}).uploadMode, 'single');
    assert.equal(normalizeConfig({}).autoUpload, true);
});

test('定时开始 / 取消定时 / 立即开始 / 停止', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-daily-mon-'));
    const core = makeCore(dir);
    try {
        const watch = path.join(dir, '空文件夹');
        fs.mkdirSync(watch);
        await assert.rejects(core.handle('monitor:start', { config: { folders: [] } }), /请先选择/);
        await assert.rejects(core.handle('monitor:start', { config: { folders: [path.join(dir, '不存在')] } }), /文件夹不存在/);
        await assert.rejects(core.handle('monitor:schedule', { config: { folders: [watch], autoUpload: false }, startTime: Date.now() - 1000 }), /晚于当前时间/);
        // 未登录时不允许带自动提交开始
        await assert.rejects(core.handle('monitor:start', { config: { folders: [watch], autoUpload: true } }), /登录/);
        await assert.rejects(core.handle('monitor:start', { config: { folders: [watch], autoUpload: false, ignoreRegex: '(' } }), /正则/);

        core.login = FAKE_LOGIN;
        core.handle('monitor:schedule', { config: { folders: [watch], autoUpload: false, maxEmptyChecks: 50 }, startTime: Date.now() + 3600000 });
        assert.equal(core.monitor.status().waiting, true);
        assert.equal(core.monitor.status().running, false);
        core.handle('monitor:cancelSchedule');
        assert.equal(core.monitor.status().waiting, false);

        core.handle('monitor:schedule', { config: { folders: [watch], autoUpload: false, maxEmptyChecks: 50 }, startTime: Date.now() + 3600000 });
        core.handle('monitor:startNow');
        assert.equal(core.monitor.status().running, true);
        core.handle('monitor:stop');
        assert.equal(core.monitor.status().running, false);
        assert.match(core.monitor.status().lastMessage, /已停止/);
    } finally {
        core.monitor.stop('manual', true);
        await removeDir(dir);
    }
});

async function runMonitorScenario(mode, label) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-daily-mon-'));
    const mock = await startMockBili({ failMulti: false });
    process.env.BILI_DAILY_API_BASE = `http://127.0.0.1:${mock.port}`;
    const core = makeCore(dir);
    core.login = FAKE_LOGIN;
    try {
        const watch = path.join(dir, '监控');
        fs.mkdirSync(watch);
        const run = (args) => execFileSync(FFMPEG, ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', ...args], { stdio: 'pipe' });
        const enc = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2'];
        const clean = path.join(dir, 'clean.flv');
        run(['-t', '4', ...enc, '-f', 'flv', clean]);
        const bad = path.join(dir, 'bad.flv');
        flvtool.patchFlvTimestamps(clean, bad, { fromMs: 2000, deltaMs: -1200 });
        const cleanBytes = fs.readFileSync(clean);
        const badBytes = fs.readFileSync(bad);

        // 监控开始前就已经存在的旧录像：默认应被忽略
        fs.copyFileSync(clean, path.join(watch, '某某_2025-11-28 20-00-00.flv'));
        // 命中过滤规则的文件：只监控、不添加
        fs.writeFileSync(path.join(watch, '某某_2025-11-28 21-00-00_temp.flv'), cleanBytes);

        core.handle('monitor:start', {
            config: { folders: [watch], intervalSec: 5, stableCount: 2, maxEmptyChecks: 2, autoUpload: true, uploadMode: mode, autoFix: true, onlyNew: true, ignoreRegex: '_temp\\.' },
            autoStart: false,
        });

        // 1 秒后开始“录制”：先写一半，过一会儿再写完，同时出现一个有时间戳回退的文件
        await sleep(1000);
        const growing = path.join(watch, '某某_2025-12-01 20-00-00.flv');
        fs.writeFileSync(growing, cleanBytes.subarray(0, Math.floor(cleanBytes.length / 2)));
        await sleep(6500);
        fs.writeFileSync(growing, cleanBytes);
        fs.writeFileSync(path.join(watch, '某某_2025-12-01 21-00-00.flv'), badBytes);

        await until(
            () => {
                const t = tplByDate(core, '2025-12-01');
                return !core.monitor.status().running && t && t.upload && ['done', 'failed'].includes(t.upload.state) && !core.uploadActive && core.uploadQueue.length === 0;
            },
            120000,
            label
        );
        return { core, mock, watch, dir };
    } catch (e) {
        throw new Error(`${label}：${e.message}\n日志：\n${core.logs.map((l) => `[${l.level}] ${l.msg}`).join('\n')}`);
    }
}

test('文件夹监控：等文件写完再加入 → 自动检测/修复 → 单稿件模式合并投稿', { skip: SKIP, timeout: 180000 }, async () => {
    const { core, mock, dir } = await runMonitorScenario('single', '单稿件模式');
    try {
        const names = Object.values(core.state.videos).map((v) => v.name);
        assert.ok(!names.includes('某某_2025-11-28 20-00-00.flv'), '监控开始前就存在的旧文件不应被加入');
        assert.ok(!names.some((n) => n.includes('_temp')), '命中过滤规则的文件不应被加入');
        assert.equal(names.length, 2, names.join(','));
        const t = tplByDate(core, '2025-12-01');
        assert.ok(t, '新视频应按文件名日期归到 12-01 的模板');
        assert.equal(t.videos.length, 2);
        const fixed = t.videos.map((id) => core.state.videos[id]).find((v) => v.name.includes('21-00-00'));
        assert.ok(fixed && fixed.fix && fixed.fix.method === 'lossless', '有时间戳回退的视频应被自动无损修复');
        assert.equal(t.upload.state, 'done', t.upload.error);
        assert.equal(mock.state.submits.length, 1);
        assert.equal(mock.state.submits[0].videos.length, 2, '单稿件模式应合并成一个多P稿件');
        const st = core.monitor.status();
        assert.equal(st.running, false);
        assert.deepEqual(st.addedFiles.sort(), ['某某_2025-12-01 20-00-00.flv', '某某_2025-12-01 21-00-00.flv']);
        assert.match(st.lastMessage, /自动投稿/);
        assert.ok(core.logs.some((l) => l.msg.includes('正在自动修复')));
    } finally {
        core.monitor.stop('manual', true);
        mock.server.close();
        delete process.env.BILI_DAILY_API_BASE;
        await removeDir(dir);
    }
});

test('文件夹监控：多稿件模式每个视频单独投稿', { skip: SKIP, timeout: 180000 }, async () => {
    const { core, mock, dir } = await runMonitorScenario('multi', '多稿件模式');
    try {
        await until(
            () => mock.state.submits.length >= 2 && !core.uploadActive && core.uploadQueue.length === 0,
            30000,
            '两个独立稿件'
        );
        assert.equal(mock.state.submits.length, 2);
        assert.ok(mock.state.submits.every((s) => s.videos.length === 1));
        assert.ok(mock.state.submits[0].title.includes('1/2'), mock.state.submits[0].title);
        assert.ok(mock.state.submits[1].title.includes('2/2'), mock.state.submits[1].title);
        const done = Object.values(core.state.history).filter((h) => h.bvid === 'BV1mock');
        assert.equal(done.length, 2, '两个视频都应记录为已投稿');
    } finally {
        core.monitor.stop('manual', true);
        mock.server.close();
        delete process.env.BILI_DAILY_API_BASE;
        await removeDir(dir);
    }
});

/** 把 mock 收到的分片按顺序拼回完整文件。 */
function uploadedBytes(chunks, uploadId) {
    const keys = Object.keys(chunks)
        .filter((k) => k.startsWith(uploadId + ':'))
        .sort((a, b) => Number(a.split(':')[1]) - Number(b.split(':')[1]));
    return Buffer.concat(keys.map((k) => chunks[k]));
}

test('文件夹监控：加入后文件又变大 → 等稳定后重新检测，只上传写完的版本', { skip: SKIP, timeout: 180000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-daily-mon-'));
    const mock = await startMockBili({ failMulti: false });
    process.env.BILI_DAILY_API_BASE = `http://127.0.0.1:${mock.port}`;
    const core = makeCore(dir);
    core.login = FAKE_LOGIN;
    try {
        const watch = path.join(dir, '监控');
        fs.mkdirSync(watch);
        const full = path.join(dir, 'full.flv');
        execFileSync(FFMPEG, ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', '-f', 'flv', full], { stdio: 'pipe' });
        const bytes = fs.readFileSync(full);
        const target = path.join(watch, '某某_2025-12-03 20-00-00.flv');

        // 录制中途停住了：半截文件一直不变，稳定窗口（5 秒 × 1 次）过去后被加入
        core.handle('monitor:start', { config: { folders: [watch], intervalSec: 5, stableCount: 1, maxEmptyChecks: 2, autoUpload: true, uploadMode: 'single', autoFix: false }, autoStart: false });
        await sleep(500);
        fs.writeFileSync(target, bytes.subarray(0, Math.floor(bytes.length / 2)));
        await until(() => Object.values(core.state.videos).some((v) => v.name === path.basename(target)), 30000, '半截文件被加入');

        // 录制恢复并写完
        fs.writeFileSync(target, bytes);
        const t = tplByDate(core, '2025-12-03');
        await until(
            () => !core.monitor.status().running && t && t.upload && ['done', 'failed'].includes(t.upload.state) && !core.uploadActive && core.uploadQueue.length === 0,
            120000,
            '监控结束并投稿'
        );
        assert.equal(t.upload.state, 'done', t.upload.error);
        assert.equal(mock.state.submits.length, 1);
        assert.ok(core.logs.some((l) => l.msg.includes('还在写入')), '应记录“还在写入，等大小稳定后重新检测”');
        assert.ok(uploadedBytes(mock.state.chunks, 'up1').equals(bytes), '上传的必须是写完的完整文件，而不是加入时的半截');
    } finally {
        core.monitor.stop('manual', true);
        mock.server.close();
        delete process.env.BILI_DAILY_API_BASE;
        await removeDir(dir);
    }
});
