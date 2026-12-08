'use strict';

// 重新压制：用 ffmpeg 把视频重做成恒定帧率的 MP4（H.264 + AAC），时间戳全部重新生成。
// 这是 B 站报错里说的“重新压制”，通用但比无损修复慢得多。

const fs = require('fs');
const { spawn } = require('child_process');
const ffutil = require('./ffmpeg');

const QUALITY = {
    fast: { x264: ['-preset', 'ultrafast', '-crf', '23'], nvenc: ['-preset', 'p1', '-rc', 'vbr', '-cq', '27', '-b:v', '0'], qsv: ['-global_quality', '27'], amf: ['-quality', 'speed', '-rc', 'cqp', '-qp_i', '25', '-qp_p', '27'] },
    balanced: { x264: ['-preset', 'veryfast', '-crf', '20'], nvenc: ['-preset', 'p4', '-rc', 'vbr', '-cq', '23', '-b:v', '0'], qsv: ['-global_quality', '23'], amf: ['-quality', 'balanced', '-rc', 'cqp', '-qp_i', '22', '-qp_p', '24'] },
    quality: { x264: ['-preset', 'medium', '-crf', '18'], nvenc: ['-preset', 'p5', '-rc', 'vbr', '-cq', '20', '-b:v', '0'], qsv: ['-global_quality', '20'], amf: ['-quality', 'quality', '-rc', 'cqp', '-qp_i', '19', '-qp_p', '21'] },
};

const ENCODER_KEY = { libx264: 'x264', h264_nvenc: 'nvenc', h264_qsv: 'qsv', h264_amf: 'amf' };
const AUTO_ORDER = ['h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264'];

/** 把检测到的帧率归到常见档位，并限制在 60 以内。 */
function normalizeFps(fps) {
    if (!(fps > 0)) return 30;
    const common = [10, 12, 15, 20, 23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 90, 120];
    const capped = Math.min(fps, 60);
    let best = common[0];
    for (const c of common) {
        if (Math.abs(c - capped) < Math.abs(best - capped)) best = c;
    }
    // 帧率与常见档位差得很远（可变帧率的平均值）时，四舍五入到整数
    if (Math.abs(best - capped) > 3) best = Math.max(5, Math.round(capped));
    return best;
}

function encoderArgs(encoder, quality) {
    const q = QUALITY[quality] || QUALITY.balanced;
    const args = q[ENCODER_KEY[encoder] || 'x264'];
    return ['-c:v', encoder, ...args];
}

/** 选一个这台机器上真正能用的编码器（会跑一次极短的试编码）。 */
function pickEncoder(ffmpeg, preference) {
    if (!ffmpeg) return 'libx264';
    if (preference && preference !== 'auto') return preference;
    const have = ffutil.detectEncoders(ffmpeg);
    for (const name of AUTO_ORDER) {
        const short = name.replace('h264_', '');
        if (name === 'libx264' ? have.libx264 : have[short]) {
            if (name === 'libx264' || ffutil.encoderWorks(ffmpeg, name)) return name;
        }
    }
    return 'libx264';
}

function parseClock(s) {
    if (!s) return null;
    const m = /^(-?)(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(s.trim());
    if (!m) return null;
    const v = Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4]);
    return m[1] ? -v : v;
}

function uniquePath(file) {
    if (!fs.existsSync(file)) return file;
    const ext = require('path').extname(file);
    const base = file.slice(0, file.length - ext.length);
    for (let i = 2; i < 1000; i++) {
        const p = `${base}(${i})${ext}`;
        if (!fs.existsSync(p)) return p;
    }
    return `${base}-${Date.now()}${ext}`;
}

/**
 * 重新压制。
 * @param {object} p
 * @param {string} p.ffmpeg
 * @param {string} p.input
 * @param {string} p.output 期望的输出路径（已存在时自动改名）
 * @param {number} [p.durationMs]
 * @param {number} [p.fps]
 * @param {'auto'|'libx264'|'h264_nvenc'|'h264_qsv'|'h264_amf'} [p.encoder]
 * @param {'fast'|'balanced'|'quality'} [p.quality]
 * @param {boolean} [p.nonMonotonic] 输入里有时间戳回退：按帧序号重排时间轴
 */
function reencode(p) {
    const { ffmpeg, input, encoder: pref, quality = 'balanced', nonMonotonic = false } = p;
    const output = uniquePath(p.output);
    const fps = normalizeFps(p.fps);
    const encoder = pickEncoder(ffmpeg, pref);
    const vf = nonMonotonic ? `setpts=N/FRAME_RATE/TB` : `fps=${fps}`;
    const args = [
        '-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-stats_period', '1',
        '-fflags', '+genpts', '-i', input,
        '-map', '0:v:0', '-map', '0:a:0?',
        '-vf', `${vf},scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p`,
        ...encoderArgs(encoder, quality),
        '-fps_mode', 'cfr', '-r', String(fps),
        '-af', 'aresample=async=1:first_pts=0', '-c:a', 'aac', '-b:a', '192k',
        '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', '-max_muxing_queue_size', '1024',
        output,
    ];
    return new Promise((resolve, reject) => {
        const child = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        let pending = '';
        let lastReport = 0;
        let killed = false;
        const onAbort = () => {
            killed = true;
            child.kill();
        };
        if (p.signal) {
            if (p.signal.aborted) {
                onAbort();
                reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }));
                return;
            }
            p.signal.addEventListener('abort', onAbort, { once: true });
        }
        const cleanup = () => {
            if (p.signal) p.signal.removeEventListener('abort', onAbort);
            if (killed) {
                try {
                    fs.unlinkSync(output);
                } catch {
                    /* 输出可能还没创建 */
                }
            }
        };

        child.stderr.on('data', (d) => {
            stderr += d.toString('utf8');
            if (stderr.length > 32768) stderr = stderr.slice(-32768);
        });
        child.stdout.on('data', (chunk) => {
            pending += chunk.toString('utf8');
            const idx = pending.lastIndexOf('\n');
            if (idx < 0) return;
            const block = pending.slice(0, idx);
            pending = pending.slice(idx + 1);
            const now = Date.now();
            if (!p.onProgress || now - lastReport < 500) return;
            lastReport = now;
            const get = (k) => {
                const m = new RegExp(`^${k}=(.*)$`, 'm').exec(block);
                return m ? m[1].trim() : null;
            };
            const outTime = parseClock(get('out_time'));
            const speed = Number(get('speed'));
            p.onProgress({
                ratio: p.durationMs > 0 && outTime !== null ? Math.min(0.995, (outTime * 1000) / p.durationMs) : null,
                outTimeMs: outTime !== null ? outTime * 1000 : null,
                speed: Number.isFinite(speed) ? speed : null,
                encoder,
            });
        });
        child.on('error', (e) => {
            cleanup();
            reject(e);
        });
        child.on('close', (code) => {
            cleanup();
            if (killed) {
                reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }));
                return;
            }
            let ok = code === 0;
            try {
                ok = ok && fs.statSync(output).size > 0;
            } catch {
                ok = false;
            }
            if (!ok) {
                const e = new Error((stderr || '').trim().split(/\r?\n/)[0] || `ffmpeg 退出码 ${code}`);
                e.code = 'REENCODE_FAILED';
                e.encoder = encoder;
                try {
                    fs.unlinkSync(output);
                } catch {
                    /* ignore */
                }
                reject(e);
                return;
            }
            if (p.onProgress) p.onProgress({ ratio: 1, outTimeMs: null, speed: null, encoder });
            resolve({ output, encoder, fps });
        });
    });
}

module.exports = { reencode, pickEncoder, normalizeFps, uniquePath, QUALITY };
