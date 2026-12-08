'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const tools = require('../main/media/ffmpeg');
const probe = require('../main/media/probe');
const { analyze } = require('../main/media/analyze');
const { fixFlvSync, fixFlv } = require('../main/media/flvfix');
const flvtool = require('./helpers/flvtool');

const located = tools.locate();
const FFMPEG = located.ffmpeg;
const FFPROBE = located.ffprobe;
const SKIP = !FFMPEG || !FFPROBE ? '需要 bin/ 下的 ffmpeg 与 ffprobe' : false;

let dir;
const files = {};

async function check(file, opts) {
    const info = await probe.probeInfo(FFPROBE, file);
    const packets = await probe.scanPackets(FFPROBE, file, info);
    return analyze(info, packets, opts);
}

function setupSamples() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-daily-media-'));
    const run = (args) => execFileSync(FFMPEG, ['-hide_banner', '-v', 'error', '-y', ...args], { stdio: 'pipe' });
    const src = [
        '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    ];
    const enc = ['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-bf', '2', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2'];
    files.cleanFlv = path.join(dir, 'clean.flv');
    run([...src, '-t', '20', ...enc, '-f', 'flv', files.cleanFlv]);
    files.cleanMp4 = path.join(dir, 'clean.mp4');
    run([...src, '-t', '20', ...enc, files.cleanMp4]);

    files.backFlv = path.join(dir, 'backward.flv');
    flvtool.patchFlvTimestamps(files.cleanFlv, files.backFlv, { fromMs: 10000, deltaMs: -5000 });
    files.gapFlv = path.join(dir, 'gap.flv');
    flvtool.patchFlvTimestamps(files.cleanFlv, files.gapFlv, { fromMs: 10000, deltaMs: 8000 });
    files.gapMp4 = path.join(dir, 'gap.mp4');
    run(['-i', files.gapFlv, '-c', 'copy', files.gapMp4]);
    files.audioOnlyGapFlv = path.join(dir, 'audio_gap.flv');
    flvtool.patchFlvTimestamps(files.cleanFlv, files.audioOnlyGapFlv, { fromMs: 10000, deltaMs: 8000, streams: ['audio'] });
}

// 用普通的同步测试做样本生成，其余测试依赖它先执行（node:test 默认按声明顺序串行执行）。
test('生成合成样本', { skip: SKIP }, () => {
    setupSamples();
    assert.ok(fs.statSync(files.cleanFlv).size > 0);
});

test.after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test('scanTimeline：回退与断档都会被记录，并合并相邻事件', () => {
    const ms = (arr) => Int32Array.from(arr);
    const r = require('../main/media/analyze').scanTimeline(ms([0, 33, 66, 100, 5100, 5133, 5166, 5100, 5133]), 1, 500);
    const back = r.events.filter((e) => e.type === 'backward');
    const gap = r.events.filter((e) => e.type === 'gap');
    assert.equal(back.length, 1);
    assert.equal(back[0].count, 1);
    assert.equal(back[0].worstAmount, -66);
    assert.equal(gap.length, 1);
    assert.equal(gap[0].worstAmount, 5000);

    const many = require('../main/media/analyze').scanTimeline(ms([0, 10, 5, 3, 2, 1]), 1, 500);
    assert.equal(many.events.length, 1, '两秒内的连续回退合并为一个事件');
    assert.equal(many.events[0].count, 4);

    const ok = require('../main/media/analyze').scanTimeline(ms([0, 33, 66, 400, 433]), 1, 500);
    assert.equal(ok.events.length, 0);
    assert.equal(ok.stalls, 1);
});

test('干净的 FLV / MP4 通过检测', { skip: SKIP }, async () => {
    const flv = await check(files.cleanFlv);
    assert.equal(flv.level, 'pass', JSON.stringify(flv.issues, null, 2));
    assert.equal(flv.stats.video.codec, 'h264');
    assert.ok(Math.abs(flv.stats.durationMs - 20000) < 600, `duration=${flv.stats.durationMs}`);
    const mp4 = await check(files.cleanMp4);
    assert.equal(mp4.level, 'pass', JSON.stringify(mp4.issues, null, 2));
});

test('时间戳回退：检出并定位到具体时间点', { skip: SKIP }, async () => {
    const r = await check(files.backFlv);
    assert.equal(r.level, 'fail');
    assert.equal(r.jumpCount, 2, '视频、音频各一处');
    const codes = r.issues.filter((i) => i.severity === 'error').map((i) => i.code);
    assert.deepEqual(codes, ['TS_BACKWARD', 'TS_BACKWARD']);
    const v = r.issues.find((i) => i.code === 'TS_BACKWARD' && i.stream === 'video');
    assert.equal(v.samples[0].timeText, '00:09', `sample=${JSON.stringify(v.samples[0])}`);
    assert.ok(Math.abs(v.samples[0].amountMs + 5000) < 40);
    assert.match(v.message, /视频时间戳有 1 处回退/);
});

test('时间戳断档：FLV 与 MP4 都能检出', { skip: SKIP }, async () => {
    const flv = await check(files.gapFlv);
    assert.equal(flv.level, 'fail');
    const gaps = flv.issues.filter((i) => i.code === 'TS_GAP');
    assert.equal(gaps.length, 2);
    assert.equal(gaps[0].samples[0].timeText, '00:09');
    assert.ok(Math.abs(gaps[0].samples[0].amountMs - 8000) < 50);

    const mp4 = await check(files.gapMp4);
    assert.equal(mp4.level, 'fail');
    assert.ok(mp4.issues.some((i) => i.code === 'TS_GAP'), JSON.stringify(mp4.issues));
});

test('只有音频断档时同样拦截', { skip: SKIP }, async () => {
    const r = await check(files.audioOnlyGapFlv);
    assert.equal(r.level, 'fail');
    assert.ok(r.issues.some((i) => i.code === 'TS_GAP' && i.stream === 'audio'));
});

test('无损修复回退：修复后通过检测，且 ffmpeg 解码无时间戳报错', { skip: SKIP }, async () => {
    const out = path.join(dir, 'backward_fixed.flv');
    const res = fixFlvSync(files.backFlv, out);
    assert.equal(res.videoJumps, 1);
    assert.equal(res.audioJumps, 1);
    assert.equal(res.backJumps, 2);
    const ts = flvtool.readFlvTimestamps(out);
    assertMonotonic(ts.video);
    assertMonotonic(ts.audio);
    assert.ok(Math.abs(res.durationMs - 20000) < 300, `duration=${res.durationMs}`);

    const r = await check(out);
    assert.equal(r.level, 'pass', JSON.stringify(r.issues, null, 2));
    assert.equal(r.jumpCount, 0);

    const dec = spawnSync(FFMPEG, ['-hide_banner', '-v', 'warning', '-i', out, '-f', 'null', '-'], { encoding: 'utf8' });
    assert.equal(dec.status, 0, dec.stderr);
    assert.equal((dec.stderr || '').trim(), '', '解码不应有任何警告');
    // 元数据只能改 duration 一个数字，其余字节必须与原文件完全一致
    const orig = fs.readFileSync(files.backFlv);
    const fixed = fs.readFileSync(out);
    assert.equal(fixed.length, orig.length, '无损修复不应改变文件大小');
    const metaSize = orig.readUIntBE(14, 3); // 第一个 Tag（onMetaData）的 DataSize
    const metaStart = orig.readUInt32BE(5) + 4 + 11;
    let diff = 0;
    for (let i = 0; i < metaSize; i++) if (orig[metaStart + i] !== fixed[metaStart + i]) diff++;
    assert.ok(diff <= 8, `onMetaData 只应有 duration 的 8 个字节变化，实际 ${diff}`);
});

test('无损修复断档：时长缩短，onMetaData 的 duration 同步改写', { skip: SKIP }, async () => {
    const out = path.join(dir, 'gap_fixed.flv');
    const res = fixFlvSync(files.gapFlv, out);
    assert.ok(Math.abs(res.originalDurationMs - 28000) < 300, `orig=${res.originalDurationMs}`);
    assert.ok(Math.abs(res.durationMs - 20000) < 300, `fixed=${res.durationMs}`);
    assert.ok(res.metadataPatched, '应找到并改写 onMetaData');
    const dec = spawnSync(FFMPEG, ['-hide_banner', '-v', 'warning', '-i', out, '-f', 'null', '-'], { encoding: 'utf8' });
    assert.equal((dec.stderr || '').trim(), '', '解码不应有任何警告');

    const info = await probe.probeInfo(FFPROBE, out);
    assert.ok(Math.abs(Number(info.format.duration) - 20) < 0.6, `ffprobe duration=${info.format.duration}`);

    const r = await check(out);
    assert.equal(r.level, 'pass', JSON.stringify(r.issues, null, 2));
});

test('无损修复单路断档：另一路保持不动，结果仍通过', { skip: SKIP }, async () => {
    const out = path.join(dir, 'audio_gap_fixed.flv');
    const res = fixFlvSync(files.audioOnlyGapFlv, out);
    assert.equal(res.audioJumps, 1);
    assert.equal(res.videoJumps, 0);
    const r = await check(out);
    assert.equal(r.level, 'pass', JSON.stringify(r.issues, null, 2));
});

test('worker 线程版无损修复可用并上报进度', { skip: SKIP }, async () => {
    const out = path.join(dir, 'gap_fixed_worker.flv');
    const progress = [];
    const res = await fixFlv(files.gapFlv, out, { jumpMs: 500, onProgress: (p) => progress.push(p) });
    assert.equal(res.audioJumps, 1);
    assert.ok(progress.length >= 1 && progress[progress.length - 1] === 1, `progress=${progress}`);
    assert.ok(fs.statSync(out).size > 0);
});

test('非 FLV 文件会给出明确错误', { skip: SKIP }, () => {
    assert.throws(() => fixFlvSync(files.cleanMp4, path.join(dir, 'x.flv')), /不是 FLV 文件/);
});

function assertMonotonic(arr) {
    for (let i = 1; i < arr.length; i++) assert.ok(arr[i] >= arr[i - 1], `时间戳在第 ${i} 帧回退：${arr[i - 1]} → ${arr[i]}`);
}
