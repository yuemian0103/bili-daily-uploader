'use strict';

// 上传前检测 / 一键修复的流水线。

const fs = require('fs');
const path = require('path');
const probe = require('./probe');
const { analyze } = require('./analyze');
const { fixFlv } = require('./flvfix');
const { reencode, uniquePath } = require('./reencode');
const { nativeScan } = require('./nativescan');

function isAborted(e) {
    return !!(e && (e.code === 'ABORTED' || (e.name === 'AbortError')));
}

/** 把 ffprobe 常见的报错翻译成用户能看懂的原因；认不出来返回空串。 */
function explainProbeError(text) {
    const t = String(text || '');
    if (/moov atom not found/i.test(t)) return '文件不完整或已损坏：MP4 的索引信息还没有写入，通常是录制还没结束、程序被强行关闭或文件被截断';
    if (/Invalid data found when processing the input/i.test(t)) return '文件内容不是有效的视频，可能已经损坏或者还没写完';
    if (/unexpected end of file|End of file|partial file/i.test(t)) return '文件没有写完，数据在中途就结束了';
    if (/Permission denied|EBUSY|EPERM|being used by another process/i.test(t)) return '文件正被其它程序占用，或者没有读取权限';
    if (/Unable to open|No such file|ENOENT/i.test(t)) return '打不开这个文件，可能已经被移动、重命名或删除';
    return '';
}

function unreadable(rawError) {
    // 技术详情去掉 “[mov,mp4,m4a @ 0123abcd]” 这类前缀，只留关键信息
    const detail = String(rawError || '')
        .replace(/\[[^\]]*@[^\]]*\]\s*/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200);
    const reason = explainProbeError(detail);
    return {
        ok: false,
        level: 'fail',
        summary: '文件无法读取，不能上传',
        issues: [{ severity: 'error', code: 'UNREADABLE', message: reason ? reason + '。这个文件无法修复，需要等录制结束后重新检测，或重新获取。' : `ffprobe 无法读取这个文件：${detail}`, detail: reason ? detail : '', fixable: false }],
        stats: null,
        jumpCount: 0,
        jumps: [],
        checkedAt: Date.now(),
    };
}

/** 检测一个文件：读取信息 → 流式扫描全部数据包 → 分析时间戳。
 * 时间戳扫描优先走原生路径（FLV 直接读 Tag 头、MP4 解析 moov 表，不经过 ffprobe 的文本管道），
 * 原生不支持或解析失败时回退 ffprobe。信息读取（编码、分辨率等）仍然用 ffprobe，它只读文件头，很快。 */
async function checkFile(tools, file, { jumpMs = 500, signal, onProgress } = {}) {
    let info;
    try {
        info = await probe.probeInfo(tools.ffprobe, file, { signal });
    } catch (e) {
        if (isAborted(e) || !e.code || e.code !== 'PROBE_FAILED') throw e;
        return unreadable(e.message);
    }
    // 原生快速路径：FLV / MP4 / MOV 直接从文件结构读时间戳，快一个数量级。
    // 全程异步 I/O，大文件也不会阻塞主进程；用户取消时直接终止，不回退 ffprobe。
    let packets = null;
    try {
        packets = await nativeScan(file, { signal, onProgress });
    } catch (e) {
        if (isAborted(e)) throw e;
        packets = null; // 原生解析失败：回退 ffprobe
    }
    if (!packets) {
        // 回退：ffprobe 逐包输出（所有格式通用）
        packets = await probe.scanPackets(tools.ffprobe, file, info, { signal, onProgress });
    }
    const result = analyze(info, packets, { jumpMs });
    result.creationTime = info.format && info.format.tags ? info.format.tags.creation_time || null : null;
    return result;
}

const hasBackward = (result) => !!(result && result.issues && result.issues.some((i) => i.code === 'TS_BACKWARD'));

/**
 * 修复一个视频，返回 { path, method, check, encoder?, lossless?, notes }。
 * - lossless：FLV 专用，只改时间戳，几秒完成；
 * - reencode：重新压制为 CFR MP4，通用但慢；FLV 会先做无损修复再压制。
 */
async function fixFile(tools, video, opts) {
    const { method = 'auto', jumpMs = 500, encoder = 'auto', quality = 'balanced', signal, onProgress } = opts;
    const src = video.path;
    const ext = path.extname(src);
    const isFlv = ext.toLowerCase() === '.flv';
    const outDir = opts.outputDir && fs.existsSync(opts.outputDir) ? opts.outputDir : path.dirname(src);
    const stem = path.basename(src, ext);
    const chosen = method === 'auto' ? (isFlv ? 'lossless' : 'reencode') : method;
    const notes = [];
    let workPath = src;
    let lossless = null;
    let losslessIsFinal = false;

    if (isFlv) {
        const out = uniquePath(path.join(outDir, `${stem}.修复.flv`));
        lossless = await fixFlv(src, out, {
            jumpMs,
            signal,
            onProgress: (ratio) => onProgress && onProgress({ stage: 'lossless', ratio }),
        });
        workPath = out;
        losslessIsFinal = chosen === 'lossless';
    } else if (chosen === 'lossless') {
        throw Object.assign(new Error('无损快速修复只支持 FLV 文件，其它格式请用“重新压制”。'), { code: 'LOSSLESS_UNSUPPORTED' });
    }

    if (chosen === 'lossless') {
        const check = await checkFile(tools, workPath, { jumpMs, signal });
        if (check.ok) return { path: workPath, method: 'lossless', check, lossless, notes };
        notes.push('无损修复后仍然检测到问题，已自动改用重新压制。');
        losslessIsFinal = false;
    }

    const nonMonotonic = lossless ? false : hasBackward(video.check);
    const out = path.join(outDir, `${stem}.修复.mp4`);
    const r = await reencode({
        ffmpeg: tools.ffmpeg,
        input: workPath,
        output: out,
        durationMs: video.check && video.check.stats ? video.check.stats.durationMs : 0,
        fps: video.check && video.check.stats && video.check.stats.video ? video.check.stats.video.fps : 0,
        encoder,
        quality,
        nonMonotonic,
        signal,
        onProgress: (p) => onProgress && onProgress({ stage: 'reencode', ...p }),
    });
    if (isFlv && !losslessIsFinal) {
        try {
            fs.unlinkSync(workPath);
        } catch {
            /* 中间文件删不掉也不影响结果 */
        }
    }
    const check = await checkFile(tools, r.output, { jumpMs, signal });
    return { path: r.output, method: 'reencode', check, encoder: r.encoder, lossless, notes };
}

module.exports = { checkFile, fixFile, isAborted, hasBackward };
