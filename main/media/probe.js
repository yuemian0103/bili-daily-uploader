'use strict';

// ffprobe 封装：读取容器/流信息，以及流式读取全部数据包的时间戳。

const { spawn } = require('child_process');

const VIDEO_EXTS = new Set([
    '.mp4', '.flv', '.mkv', '.mov', '.ts', '.m2ts', '.mts', '.webm', '.avi', '.wmv', '.m4v',
    '.mpg', '.mpeg', '.3gp', '.rm', '.rmvb', '.mxf', '.ogv', '.vob', '.asf',
]);

function isVideoFile(name) {
    const lower = String(name).toLowerCase();
    const i = lower.lastIndexOf('.');
    return i > 0 && VIDEO_EXTS.has(lower.slice(i));
}

function abortError() {
    const e = new Error('aborted');
    e.code = 'ABORTED';
    return e;
}

function hookAbort(signal, child) {
    if (!signal) return () => {};
    const onAbort = () => child.kill();
    signal.addEventListener('abort', onAbort, { once: true });
    return () => signal.removeEventListener('abort', onAbort);
}

/** 容器与流信息。 */
async function probeInfo(ffprobe, file, { signal } = {}) {
    if (signal && signal.aborted) throw abortError();
    const r = await new Promise((resolve, reject) => {
        const child = spawn(ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', '--', file], {
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        const unhook = hookAbort(signal, child);
        const out = [];
        const err = [];
        child.stdout.on('data', (d) => out.push(d));
        child.stderr.on('data', (d) => err.push(d));
        child.on('error', (e) => {
            unhook();
            reject(e);
        });
        child.on('close', (code) => {
            unhook();
            resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') });
        });
    });
    if (signal && signal.aborted) throw abortError();
    if (r.code !== 0) {
        const e = new Error(firstLine(r.stderr) || `ffprobe 退出码 ${r.code}`);
        e.code = 'PROBE_FAILED';
        e.stderr = r.stderr;
        throw e;
    }
    try {
        return JSON.parse(r.stdout.toString('utf8'));
    } catch {
        const e = new Error('ffprobe 输出无法解析');
        e.code = 'PROBE_FAILED';
        throw e;
    }
}

function firstLine(s) {
    return String(s || '')
        .trim()
        .split(/\r?\n/)[0]
        .trim();
}

function parseRate(s) {
    if (!s || s === '0/0') return null;
    const m = /^(\d+)\/(\d+)$/.exec(s);
    if (!m) return null;
    const den = Number(m[2]);
    return den ? Number(m[1]) / den : null;
}

/** time_base → 毫秒的换算系数。 */
function timebaseFactor(st) {
    const m = /^(\d+)\/(\d+)$/.exec((st && st.time_base) || '1/1000');
    if (!m || !Number(m[2])) return 1;
    return (1000 * Number(m[1])) / Number(m[2]);
}

/** 估算数据包总数，用于显示扫描进度；信息不足时返回 null。 */
function expectedPackets(info) {
    const duration = Number(info.format && info.format.duration);
    if (!(duration > 0)) return null;
    let total = 0;
    for (const st of info.streams || []) {
        if (st.codec_type === 'video') {
            total += duration * (parseRate(st.avg_frame_rate) || parseRate(st.r_frame_rate) || 30);
        } else if (st.codec_type === 'audio') {
            total += duration * ((Number(st.sample_rate) || 48000) / 1024);
        }
    }
    return Math.round(total * 1.03) + 10;
}

/**
 * 流式读取全部音视频数据包的时间戳。
 * @returns {Promise<{streams: Record<number, {pts:number[], dts:number[], key:Uint8Array, count:number, type:string, factor:number}>, warning?: string}>}
 *          pts/dts 单位为流自身的 time_base，factor 为换算到毫秒的系数。
 */
function scanPackets(ffprobe, file, info, { signal, onProgress } = {}) {
    return new Promise((resolve, reject) => {
        if (signal && signal.aborted) {
            reject(abortError());
            return;
        }
        const expected = expectedPackets(info);
        const result = {};
        for (const st of info.streams || []) {
            if (st.codec_type === 'video' || st.codec_type === 'audio') {
                result[st.index] = { pts: [], dts: [], key: [], count: 0, type: st.codec_type, factor: timebaseFactor(st), stream: st };
            }
        }
        const args = ['-v', 'error', '-show_entries', 'packet=stream_index,pts,dts,flags', '-of', 'csv=p=0', '--', file];
        const child = spawn(ffprobe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const unhook = hookAbort(signal, child);
        let pending = Buffer.alloc(0);
        let seen = 0;
        let lastReport = 0;
        let stderr = '';

        child.stderr.on('data', (d) => {
            stderr += d.toString('utf8');
            if (stderr.length > 65536) stderr = stderr.slice(-65536);
        });

        child.stdout.on('data', (chunk) => {
            pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
            const nl = pending.lastIndexOf(10);
            if (nl < 0) return;
            const text = pending.subarray(0, nl).toString('latin1');
            pending = pending.subarray(nl + 1);
            const lines = text.split('\n');
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                const a = line.indexOf(',');
                if (a < 0) continue;
                const s = result[line.slice(0, a)];
                if (!s) continue;
                const b = line.indexOf(',', a + 1);
                const c = line.indexOf(',', b + 1);
                if (b < 0 || c < 0) continue;
                const pts = line.slice(a + 1, b);
                const dts = line.slice(b + 1, c);
                s.pts.push(pts === 'N/A' ? NaN : Number(pts));
                s.dts.push(dts === 'N/A' ? NaN : Number(dts));
                s.key.push(line.charCodeAt(c + 1) === 75 ? 1 : 0);
            }
            seen += lines.length;
            if (onProgress) {
                const now = Date.now();
                if (now - lastReport > 400) {
                    lastReport = now;
                    onProgress(expected ? Math.min(0.995, seen / expected) : null, seen);
                }
            }
        });

        child.on('error', (e) => {
            unhook();
            reject(e);
        });
        child.on('close', (code) => {
            unhook();
            if (signal && signal.aborted) {
                reject(abortError());
                return;
            }
            let total = 0;
            for (const k of Object.keys(result)) {
                const s = result[k];
                s.count = s.pts.length;
                s.key = Uint8Array.from(s.key);
                total += s.count;
            }
            let warning;
            if (code !== 0) {
                // 已经读到大量数据包时，末尾的截断/损坏不算致命，但要告诉用户
                if (total < 100) {
                    const e = new Error(firstLine(stderr) || `ffprobe 退出码 ${code}`);
                    e.code = 'PROBE_FAILED';
                    e.stderr = stderr;
                    reject(e);
                    return;
                }
                warning = firstLine(stderr) || `ffprobe 退出码 ${code}`;
            }
            if (onProgress) onProgress(1, seen);
            resolve({ streams: result, warning });
        });
    });
}

module.exports = { isVideoFile, probeInfo, scanPackets, parseRate, timebaseFactor, expectedPackets };
