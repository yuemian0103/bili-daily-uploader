'use strict';

// 时间戳分析：逐帧检查解码/显示时间戳是否连续。
//
// 判定参考录播姬“录播修复”工具（社区实测修复后可通过 B 站转码检查）的规则：
//   - 同一路（音频/视频）时间戳出现回退即为问题；
//   - 相邻数据间隔超过阈值（默认 500ms）即为“跳变”。
// 这里按逐个数据包检查，比按 GOP 检查更细，能在上传前把 B 站 21588（时间戳跳变）拦下来。

const probe = require('./probe');

const DEFAULT_JUMP_MS = 500;

const WELL_KNOWN_VIDEO = new Set(['h264', 'hevc', 'av1', 'vp9', 'mpeg4', 'mpeg2video', 'vp8', 'flv1', 'theora', 'h263', 'wmv1', 'wmv2', 'wmv3', 'prores', 'dnxhd', 'msmpeg4v3', 'vvc']);
const WELL_KNOWN_AUDIO = new Set(['aac', 'mp3', 'opus', 'flac', 'vorbis', 'ac3', 'eac3', 'mp2', 'pcm_s16le', 'pcm_s24le', 'alac', 'aac_latm', 'mp4als', 'wmav2', 'dts', 'truehd']);

function fmtClock(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function fmtAmount(ms) {
    const abs = Math.abs(ms);
    if (abs < 1000) return `${abs.toFixed(0)} 毫秒`;
    if (abs < 60000) return `${(abs / 1000).toFixed(1)} 秒`;
    return `${fmtClock(abs)}`;
}

function fmtDuration(ms) {
    if (!Number.isFinite(ms)) return '未知';
    const total = Math.round(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? `${h} 小时 ${String(m).padStart(2, '0')} 分 ${String(s).padStart(2, '0')} 秒` : `${m} 分 ${String(s).padStart(2, '0')} 秒`;
}

function firstValid(arr) {
    for (let i = 0; i < arr.length; i++) if (!Number.isNaN(arr[i])) return i;
    return -1;
}

/**
 * 扫描一条时间轴，返回回退 / 断档事件。
 * values 单位为 tick，factor 为 tick → 毫秒系数。
 */
function scanTimeline(values, factor, jumpMs) {
    const jumpTicks = jumpMs / factor;
    const warnTicks = Math.min(jumpMs, 250) / factor;
    const mergeWindow = 2000 / factor;
    const oneMs = 1 / factor;
    const events = [];
    let stalls = 0;
    let dups = 0;
    let tinyBackward = 0;
    let maxDupRun = 0;
    let dupRun = 0;
    let nan = 0;
    let prev = null;

    const push = (type, at, amount) => {
        const last = events[events.length - 1];
        if (last && last.type === type && at - last.endAt <= mergeWindow) {
            last.count += 1;
            last.endAt = at;
            last.minAmount = Math.min(last.minAmount, amount);
            last.maxAmount = Math.max(last.maxAmount, amount);
            if (Math.abs(amount) > Math.abs(last.worstAmount)) {
                last.worstAmount = amount;
                last.worstAt = at;
            }
        } else {
            events.push({ type, startAt: at, endAt: at, worstAt: at, worstAmount: amount, minAmount: amount, maxAmount: amount, count: 1 });
        }
    };

    for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (Number.isNaN(v)) {
            nan++;
            continue;
        }
        if (prev !== null) {
            const d = v - prev;
            if (d < 0) {
                // 毫秒精度的容器里哪怕回退 1 毫秒也算回退；只有比毫秒更细的时间基才容忍不足 1 毫秒的抖动
                if (factor < 1 && -d * factor < 1) tinyBackward++;
                else push('backward', prev, d);
                dupRun = 0;
            } else if (d > jumpTicks) {
                push('gap', prev, d);
                dupRun = 0;
            } else if (d > warnTicks) {
                stalls++;
                dupRun = 0;
            } else if (d === 0) {
                dups++;
                dupRun++;
                if (dupRun > maxDupRun) maxDupRun = dupRun;
            } else {
                dupRun = 0;
            }
        }
        prev = v;
    }
    return { events, stalls, dups, tinyBackward, maxDupRun, nan };
}

function issue(severity, code, message, extra) {
    return Object.assign({ severity, code, message }, extra || {});
}

function samplesOf(events, factor, start) {
    return events.slice(0, 8).map((e) => ({
        timeMs: (e.worstAt - start) * factor,
        timeText: fmtClock((e.worstAt - start) * factor),
        amountMs: e.worstAmount * factor,
        count: e.count,
    }));
}

function totalOf(events) {
    let n = 0;
    for (const e of events) n += e.count;
    return n;
}

/**
 * @param {object} info ffprobe -show_format -show_streams 的结果
 * @param {object} packets scanPackets 的结果
 * @param {{jumpMs?: number}} [opts]
 */
function analyze(info, packets, opts = {}) {
    const jumpMs = Number(opts.jumpMs) > 0 ? Number(opts.jumpMs) : DEFAULT_JUMP_MS;
    const issues = [];
    const streams = (info.streams || []).filter((s) => s.codec_type === 'video' || s.codec_type === 'audio');
    const video = streams.find((s) => s.codec_type === 'video');
    const audio = streams.find((s) => s.codec_type === 'audio');
    const jumps = { video: [], audio: [] };

    const stats = {
        container: (info.format && info.format.format_name) || '',
        size: Number((info.format && info.format.size)) || 0,
        durationMs: Number(info.format && info.format.duration) * 1000,
        video: video
            ? {
                  codec: video.codec_name,
                  profile: video.profile || '',
                  width: video.width,
                  height: video.height,
                  fps: probe.parseRate(video.avg_frame_rate) || probe.parseRate(video.r_frame_rate),
                  pixFmt: video.pix_fmt,
              }
            : null,
        audio: audio
            ? {
                  codec: audio.codec_name,
                  sampleRate: Number(audio.sample_rate),
                  channels: audio.channels,
              }
            : null,
    };

    if (packets && packets.warning) {
        issues.push(issue('warn', 'TRUNCATED', `文件末尾似乎不完整（${packets.warning}），可能是录制未正常结束。`));
    }

    if (!video) {
        issues.push(issue('error', 'NO_VIDEO', '文件里没有视频轨。'));
        return finish(issues, stats, jumps);
    }

    // ---- 容器 / 编码的兼容性提示（不拦截，只是提醒）----
    if (!WELL_KNOWN_VIDEO.has(video.codec_name)) {
        issues.push(issue('warn', 'CODEC', `视频编码 ${video.codec_name} 很少见，B 站可能无法处理。`));
    }
    if (video.width % 2 || video.height % 2) {
        issues.push(issue('warn', 'ODD_DIM', `视频分辨率 ${video.width}×${video.height} 不是偶数，部分转码器会处理失败。`));
    }
    const pf = video.pix_fmt || '';
    if (/^(yuv444|yuv422|rgb|gbr|bgr|gray|pal)/.test(pf) && !(video.codec_name === 'av1' && /10/.test(pf))) {
        issues.push(issue('warn', 'PIXFMT', `像素格式 ${pf} 兼容性较差，B 站转码可能失败，建议重新压制为 yuv420p。`));
    }
    if (!audio) {
        issues.push(issue('info', 'NO_AUDIO', '文件里没有音轨。'));
    } else if (!WELL_KNOWN_AUDIO.has(audio.codec_name)) {
        issues.push(issue('warn', 'CODEC', `音频编码 ${audio.codec_name} 很少见，B 站可能无法处理。`));
    }

    // ---- 时间轴 ----
    const range = {};
    const analyzeStream = (st, kind) => {
        const p = packets && packets.streams ? packets.streams[st.index] : null;
        if (!p || !p.count) {
            issues.push(issue('error', 'NO_PACKETS', `读不到${kind === 'video' ? '视频' : '音频'}数据包，文件可能已损坏。`));
            return;
        }
        const factor = p.factor;
        const pts = p.pts;
        const dts = p.dts;
        const usePts = kind === 'audio' || firstValid(dts) < 0;
        const timeline = usePts ? pts : dts;
        const startIdx = firstValid(timeline);
        const start = timeline[startIdx];
        const end = timeline[timeline.length - 1];
        range[kind] = { start: start * factor, end: end * factor };
        if (!(stats.durationMs > 0)) stats.durationMs = (end - start) * factor;

        const r = scanTimeline(timeline, factor, jumpMs);
        const label = kind === 'video' ? '视频' : '音频';
        const back = r.events.filter((e) => e.type === 'backward');
        const gap = r.events.filter((e) => e.type === 'gap');
        const nBack = totalOf(back);
        const nGap = totalOf(gap);
        if (nBack) {
            const samples = samplesOf(back, factor, start);
            jumps[kind].push(...samples.map((s) => Object.assign({ kind: 'backward' }, s)));
            issues.push(
                issue('error', 'TS_BACKWARD', `${label}时间戳有 ${nBack} 处回退（越往后时间反而变小），B 站会判定为“时间戳跳变”。`, {
                    stream: kind,
                    count: nBack,
                    samples,
                    fixable: true,
                })
            );
        }
        if (nGap) {
            const samples = samplesOf(gap, factor, start);
            jumps[kind].push(...samples.map((s) => Object.assign({ kind: 'gap' }, s)));
            issues.push(
                issue(
                    'error',
                    'TS_GAP',
                    `${label}时间戳有 ${nGap} 处间隔超过 ${fmtAmount(jumpMs)}（最大 ${fmtAmount(Math.max(...gap.map((e) => e.maxAmount)) * factor)}），B 站会判定为“时间戳跳变”。`,
                    { stream: kind, count: nGap, samples, fixable: true }
                )
            );
        }
        if (r.tinyBackward) {
            issues.push(issue('warn', 'TS_TINY_BACKWARD', `${label}有 ${r.tinyBackward} 处不足 1 毫秒的微小回退，一般不影响上传。`, { stream: kind }));
        }
        if (r.maxDupRun >= 3) {
            issues.push(
                issue('warn', 'TS_DUP', `${label}有连续 ${r.maxDupRun} 帧时间戳完全相同（共 ${r.dups} 处重复），可能是录制掉帧或时间戳异常。`, { stream: kind })
            );
        }
        if (r.stalls) {
            issues.push(issue('info', 'TS_STALL', `${label}有 ${r.stalls} 处 ${fmtAmount(Math.min(jumpMs, 250))} ~ ${fmtAmount(jumpMs)} 的卡顿，属于正常掉帧范围。`, { stream: kind }));
        }

        // 视频额外检查 PTS 与 DTS 的偏移是否突变（显示顺序错乱）
        if (kind === 'video' && !usePts) {
            let cMax = null;
            let ctsBad = 0;
            let ctsAt = null;
            let ctsAmount = 0;
            const jumpTicks = jumpMs / factor;
            for (let i = 0; i < pts.length; i++) {
                if (Number.isNaN(pts[i]) || Number.isNaN(dts[i])) continue;
                const c = pts[i] - dts[i];
                if (cMax === null) {
                    cMax = c; // 第一帧的偏移就是正常的 B 帧重排深度
                    continue;
                }
                if (c < -jumpTicks || c > cMax + jumpTicks) {
                    ctsBad++;
                    if (ctsAt === null) {
                        ctsAt = dts[i];
                        ctsAmount = c - cMax;
                    }
                }
                if (c > cMax) cMax = c;
            }
            if (ctsBad) {
                issues.push(
                    issue(
                        'warn',
                        'TS_CTS',
                        `视频显示时间戳与解码时间戳的偏移有 ${ctsBad} 处突变（首次在 ${fmtClock((ctsAt - start) * factor)}），显示顺序可能错乱。`,
                        { stream: kind, samples: [{ timeMs: (ctsAt - start) * factor, timeText: fmtClock((ctsAt - start) * factor), amountMs: ctsAmount * factor }] }
                    )
                );
            }
            const pk = p.key;
            let firstKey = 0;
            while (firstKey < pk.length && Number.isNaN(dts[firstKey])) firstKey++;
            if (firstKey < pk.length && !pk[firstKey]) {
                issues.push(issue('info', 'FIRST_NOT_KEY', '视频不是从关键帧开始的，开头可能有一小段花屏，不影响上传。'));
            }
        }
    };

    analyzeStream(video, 'video');
    if (audio) analyzeStream(audio, 'audio');

    if (range.video && range.audio) {
        const drift = range.video.end - range.audio.end - (range.video.start - range.audio.start);
        if (Math.abs(drift) > 200) {
            issues.push(
                issue('warn', 'AV_DRIFT', `音视频时长不一致（开头与结尾相差 ${fmtAmount(Math.abs(drift))}），可能存在音画不同步。`, { amountMs: drift })
            );
        }
    }
    if (range.video && range.video.start < -1000) {
        issues.push(issue('warn', 'NEGATIVE_START', `视频起始时间是负数（${fmtAmount(range.video.start)}），部分转码器会因此报“时间戳跳变”。`));
    }

    return finish(issues, stats, jumps);
}

function finish(issues, stats, jumps) {
    const has = (sev) => issues.some((i) => i.severity === sev);
    const level = has('error') ? 'fail' : has('warn') ? 'warn' : 'pass';
    const jumpIssues = issues.filter((i) => i.code === 'TS_BACKWARD' || i.code === 'TS_GAP');
    const jumpCount = jumpIssues.reduce((n, i) => n + (i.count || 0), 0);
    let summary;
    if (level === 'fail') {
        summary = jumpCount
            ? `检测到 ${jumpCount} 处时间戳跳变，直接上传 B 站会报“该视频内部存在时间戳跳变”`
            : '文件存在问题，无法上传';
    } else if (level === 'warn') {
        summary = '可以上传（有提示，见详情）';
    } else {
        summary = '时间戳连续，可以上传';
    }
    return {
        ok: level !== 'fail',
        level,
        summary,
        issues,
        stats,
        jumpCount,
        jumps: [...jumps.video, ...jumps.audio].sort((a, b) => a.timeMs - b.timeMs),
        checkedAt: Date.now(),
    };
}

module.exports = { analyze, scanTimeline, fmtClock, fmtAmount, fmtDuration, DEFAULT_JUMP_MS };
