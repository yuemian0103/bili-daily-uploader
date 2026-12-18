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
// publicState() 的视图里按日期取模板（summary / rendered 只在视图里有）
const T = (s, date) => s.templates[s.keys.find((k) => s.templates[k].date === date)];
const flvtool = require('./helpers/flvtool');
const { startMockBili } = require('./helpers/mockbili');

const located = tools.locate();
const FFMPEG = located.ffmpeg;
const SKIP = !FFMPEG || !located.ffprobe ? '需要 bin/ 下的 ffmpeg 与 ffprobe' : false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, timeout = 90000, label = '条件') {
    const end = Date.now() + timeout;
    for (;;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() > end) throw new Error(`等待超时：${label}`);
        await sleep(150);
    }
}

test('核心流程：分组 → 检测 → 拦截 → 修复 → 上传/提交 → 21588 对应到文件', { skip: SKIP, timeout: 240000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-daily-core-'));
    const mock = await startMockBili();
    process.env.BILI_DAILY_API_BASE = `http://127.0.0.1:${mock.port}`;
    let saved = null;
    const core = new Core({
        dataDir: path.join(dir, 'data'),
        credentials: { load: () => null, save: (l) => (saved = l), clear: () => (saved = null) },
        qrToDataUrl: async () => 'data:image/png;base64,',
    });
    try {
        // ---- 样本：同一天两个 FLV（第二个有断档），前一天一个干净的 MP4 ----
        const folder = path.join(dir, '某某主播');
        fs.mkdirSync(folder);
        const run = (args) => execFileSync(FFMPEG, ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', ...args], { stdio: 'pipe' });
        const enc = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2'];
        const cleanFlv = path.join(folder, '某某_2025-11-30 19-30-00.flv');
        run(['-t', '6', ...enc, '-f', 'flv', cleanFlv]);
        const gapFlv = path.join(folder, '某某_2025-11-30 21-00-00.flv');
        flvtool.patchFlvTimestamps(cleanFlv, gapFlv, { fromMs: 3000, deltaMs: 4000 });
        run(['-t', '6', ...enc, path.join(folder, '某某_2025-11-29 20-00-00.mp4')]);

        // ---- 导入：自动按日期分组 ----
        const summary = await core.handle('import', { paths: [folder] });
        assert.equal(summary.added, 3);
        let state = core.publicState();
        assert.deepEqual(state.keys.map((k) => state.templates[k].date), ['2025-11-30', '2025-11-29'], '日期新的在前');
        assert.equal(tplByDate(core, '2025-11-30').videos.length, 2);
        assert.equal(state.videos[tplByDate(core, '2025-11-30').videos[0]].name, '某某_2025-11-30 19-30-00.flv', '同一天按时间先后排序');
        assert.equal(Object.keys(state.profiles).length, 1, '自动建立一个主播档案');

        // ---- 自动检测完成 ----
        await until(() => {
            const s = core.publicState();
            return !s.runtime.checkActive && !s.runtime.checkQueued && Object.values(s.videos).every((v) => v.checkState === 'done');
        }, 60000, '自动检测');
        state = core.publicState();
        assert.equal(T(state, '2025-11-30').summary.fail, 1);
        assert.equal(T(state, '2025-11-30').summary.pass, 1);
        assert.equal(T(state, '2025-11-29').summary.pass, 1);
        const badId = tplByDate(core, '2025-11-30').videos[1];
        assert.equal(state.videos[badId].check.ok, false);
        assert.ok(T(state, '2025-11-30').rendered.title.includes('2025-11-30'), T(state, '2025-11-30').rendered.title);

        // ---- 模板渲染 ----
        const rendered = T(state, '2025-11-30').rendered;
        // 文件名「某某_2025-11-30...」带主播名前缀，档案名优先取文件名（不是文件夹「某某主播」）
        assert.equal(rendered.title, '【某某】2025-11-30 直播录像');
        assert.ok(rendered.desc.includes('2025年11月30日（星期日）'), rendered.desc);
        assert.ok(rendered.desc.includes('P1 19:30'), rendered.desc);
        assert.ok(rendered.desc.includes('P2 21:00'), rendered.desc);

        // ---- 有问题的视频会被拦截，不上传 ----
        core.login = { cookie_info: { cookies: [{ name: 'SESSDATA', value: 's' }, { name: 'bili_jct', value: 'csrf' }, { name: 'DedeUserID', value: '1' }] }, token_info: {} };
        await core.handle('upload:start', { keys: [keyByDate(core, '2025-11-30')] });
        await until(() => tplByDate(core, '2025-11-30').upload, 5000, '拦截状态');
        assert.equal(tplByDate(core, '2025-11-30').upload.state, 'failed');
        assert.match(tplByDate(core, '2025-11-30').upload.error, /检测不通过/);
        assert.equal(mock.state.submits.length, 0, '被拦截时不应提交');

        // ---- 无损修复后通过 ----
        await core.handle('fix:start', { id: badId, method: 'auto' });
        await until(() => !core.publicState().videos[badId].fixing, 60000, '修复');
        const fixed = core.publicState().videos[badId];
        assert.equal(fixed.fixError, undefined, `修复失败：${fixed.fixError}`);
        assert.ok(fixed.fixedPath && fixed.fixedPath.endsWith('.修复.flv'));
        assert.equal(fixed.fix.method, 'lossless');
        assert.equal(fixed.check.ok, true, JSON.stringify(fixed.check.issues));

        // ---- 上传：单视频那天投稿成功；多 P 那天 B 站返回 21588，对应到第 2 个视频 ----
        await core.handle('upload:start', { keys: [keyByDate(core, '2025-11-29'), keyByDate(core, '2025-11-30')] });
        await until(
            () => {
                const s = core.publicState();
                return tplByDate(core, '2025-11-29').upload && tplByDate(core, '2025-11-30').upload && ['done', 'failed', 'cancelled'].includes(tplByDate(core, '2025-11-29').upload.state) && ['done', 'failed', 'cancelled'].includes(tplByDate(core, '2025-11-30').upload.state) && !s.runtime.uploadActive;
            },
            60000,
            '上传完成'
        );
        state = core.publicState();
        assert.equal(tplByDate(core, '2025-11-29').upload.state, 'done');
        assert.equal(tplByDate(core, '2025-11-29').upload.bvid, 'BV1mock');
        assert.ok(Object.values(state.videos).some((v) => v.history && v.history.bvid === 'BV1mock'), '投稿成功后写入历史');

        const job = tplByDate(core, '2025-11-30').upload;
        assert.equal(job.state, 'failed');
        assert.equal(job.bvc.length, 1);
        assert.equal(job.bvc[0].index, 1);
        assert.equal(state.videos[job.bvc[0].videoId].name, '某某_2025-11-30 21-00-00.flv', '21588 的序号应对应到具体文件');
        assert.ok(job.error.includes('某某_2025-11-30 21-00-00.flv'), job.error);
        assert.ok(job.error.includes('时间戳跳变'));
        assert.equal(state.videos[job.bvc[0].videoId].bvcIssue.reason, '该视频内部存在时间戳跳变，请检查文件并重新压制后再上传。');

        // ---- 分片内容与原文件逐字节一致，提交顺序正确 ----
        assert.equal(mock.state.submits.length, 2);
        assert.equal(mock.state.submits[0].videos.length, 1);
        assert.equal(mock.state.submits[1].videos.length, 2);
        assert.equal(mock.state.submits[1].videos[1].filename, 'abc123');
        assert.equal(mock.state.submits[1].title, '【某某】2025-11-30 直播录像');
        assert.equal(mock.state.submits[1].tid, 21);
        const uploaded = Buffer.concat(mock.state.lastParts.map((p) => mock.state.chunks[`up${mock.state.uploadIds}:${p.partNumber - 1}`]));
        assert.ok(uploaded.equals(fs.readFileSync(fixed.fixedPath)), '上传的分片拼起来应与(修复后的)原文件完全一致');
        assert.ok(mock.state.puts >= 3, '小文件按 64KB 分成了多片');
    } finally {
        core.cancelCheck();
        mock.server.close();
        delete process.env.BILI_DAILY_API_BASE;
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); // 刚写完的 state.json 可能还被占用，重试几次
    }
});

test('校验：标签、标题长度、占位符', () => {
    const { validateFields } = require('../main/core');
    assert.equal(validateFields('标题', 'a,b', '', 'multi'), null);
    assert.match(validateFields('标题', '', '', 'multi'), /标签/);
    assert.match(validateFields('标题', 'a,b,c,d,e,f,g,h,i,j,k', '', 'multi'), /最多 10 个/);
    assert.match(validateFields('{nope} 直播', 'a', '', 'multi'), /占位符/);
    assert.match(validateFields('标'.repeat(81), 'a', '', 'multi'), /80/);
});

test('formatSubmitError：把 bvc_check 写成“第几个视频、哪个文件”', () => {
    const { formatSubmitError } = require('../main/core');
    const msg = formatSubmitError({ code: 21588, message: 'x' }, [{ index: 0, name: 'a.flv', reason: '该视频内部存在时间戳跳变' }]);
    assert.equal(msg, 'B 站转码预检未通过 —— 第 1 个视频「a.flv」：该视频内部存在时间戳跳变');
    assert.ok(formatSubmitError({ code: -412, message: '请求被拦截' }, []).includes('风控'));
});
