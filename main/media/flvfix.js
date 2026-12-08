'use strict';

// FLV 无损修复：只改写每个 Tag 的时间戳（以及 onMetaData 里的时长/关键帧时间），不重新编码。
//
// 思路与录播姬的 UpdateTimestampJumpRule 一致，但逐 Tag 处理：
//   某一路的时间戳相对上一帧出现回退、或间隔超过阈值时，把它“接回”到上一帧之后，
//   后面的帧整体平移同样的量，直到下一次跳变。音视频各自维护，互不干扰。

const fs = require('fs');
const { Worker, isMainThread, parentPort } = require('worker_threads');

const TAG_AUDIO = 8;
const TAG_VIDEO = 9;
const TAG_SCRIPT = 18;
const MAX_TAG_SIZE = 256 * 1024 * 1024;
const MAX_META_SIZE = 64 * 1024 * 1024;
const INITIAL_BUFFER_TAGS = 200;
const VIDEO_DEFAULT_DURATION = 33;
const AUDIO_DEFAULT_DURATION = 21;
const CHUNK_SIZE = 8 << 20;

class FlvError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'FlvError';
        this.code = code || 'FLV_FIX_FAILED';
    }
}

// FLV Tag 的时间戳是“大端 24 位 + 1 字节扩展”，与 Tag 大小等字段的字节序相同。
function readUInt32(buf, off) {
    return ((buf[off] << 16) | (buf[off + 1] << 8) | buf[off + 2]) + buf[off + 3] * 0x1000000;
}

function writeUInt32(buf, off, value) {
    const u = value >>> 0;
    buf[off] = (u >>> 16) & 0xff;
    buf[off + 1] = (u >>> 8) & 0xff;
    buf[off + 2] = u & 0xff;
    buf[off + 3] = (u >>> 24) & 0xff;
}

function toSigned(ts) {
    return ts >= 0x80000000 ? ts - 0x100000000 : ts;
}

function isVideoHeaderAt(buf, i, end) {
    if (i + 2 > end) return false;
    const codec = buf[i] & 0x0f;
    if (codec === 7 || codec === 12) return buf[i + 1] === 0; // AVC / HEVC 序列头
    return false;
}

function isAudioHeaderAt(buf, i, end) {
    if (i + 2 > end) return false;
    if (buf[i] >> 4 === 10) return buf[i + 1] === 0; // AAC 序列头
    return false;
}

function isVideoKeyframeAt(buf, i, end) {
    return i < end && buf[i] >> 4 === 1;
}

/**
 * 解析 onMetaData 的 AMF0 数据，记录需要改写的数字字段在 [start, end) 内的偏移（相对 start）。
 * 只记录偏移、原地改写 8 字节 double，因此文件大小与后续偏移都不会变化。
 */
function locateMetaNumbers(buf, start, end) {
    const out = { duration: [], lasttimestamp: [], lastkeyframetimestamp: [], keyframeTimes: [] };
    let pos = start;
    try {
        if (buf[pos] !== 0x02) return null;
        const nameLen = buf.readUInt16BE(pos + 1);
        pos += 3;
        if (buf.toString('latin1', pos, pos + nameLen) !== 'onMetaData') return null;
        pos += nameLen;

        const readObject = (path) => {
            for (;;) {
                const keyLen = buf.readUInt16BE(pos);
                pos += 2;
                if (keyLen === 0 && buf[pos] === 0x09) {
                    pos += 1;
                    return;
                }
                const key = buf.toString('latin1', pos, pos + keyLen).toLowerCase();
                pos += keyLen;
                readValue(path ? `${path}.${key}` : key);
            }
        };
        const readValue = (path) => {
            const type = buf[pos++];
            switch (type) {
                case 0x00:
                    if (path in out) out[path].push(pos - start);
                    pos += 8;
                    return;
                case 0x01:
                    pos += 1;
                    return;
                case 0x02:
                    pos += 2 + buf.readUInt16BE(pos);
                    return;
                case 0x05:
                case 0x06:
                    return;
                case 0x03:
                    return readObject(path);
                case 0x08:
                    pos += 4;
                    return readObject(path);
                case 0x0a: {
                    const count = buf.readUInt32BE(pos);
                    pos += 4;
                    for (let i = 0; i < count; i++) {
                        if (path === 'keyframes.times' && buf[pos] === 0x00) {
                            out.keyframeTimes.push(pos - start);
                            pos += 8;
                        } else {
                            readValue(`${path}[${i}]`);
                        }
                    }
                    return;
                }
                case 0x0b:
                    pos += 10;
                    return;
                case 0x0c:
                case 0x0f:
                    pos += 4 + buf.readUInt32BE(pos);
                    return;
                case 0x10:
                    pos += 2 + buf.readUInt16BE(pos);
                    return readObject(path);
                default:
                    throw new Error(`unsupported AMF type ${type}`);
            }
        };
        readValue('');
        return pos <= end ? out : null;
    } catch {
        return null;
    }
}

/** 同步执行无损修复。文件较大时会占用几十秒，请放在 worker 线程里调用。 */
function fixFlvSync(input, output, opts = {}) {
    const jumpMs = opts.jumpMs > 0 ? opts.jumpMs : 500;
    const onProgress = opts.onProgress;

    const fd = fs.openSync(input, 'r');
    const out = fs.openSync(output, 'w');
    try {
        const total = fs.fstatSync(fd).size;
        let buf = Buffer.allocUnsafe(CHUNK_SIZE);
        let bufLen = 0; // buf 中有效字节数
        let pos = 0; // 读取游标（buf 内偏移）
        let filePos = 0; // 下一个要读的文件偏移
        let outPos = 0; // 已写出的字节数
        let unwritten = 0; // buf 中从这里开始尚未写出
        let lastBucket = -1;

        const writeRange = (start, end) => {
            let off = start;
            while (off < end) off += fs.writeSync(out, buf, off, end - off);
            outPos += end - start;
        };
        const flush = () => {
            if (pos > unwritten) {
                writeRange(unwritten, pos);
                unwritten = pos;
            }
        };
        const readMore = () => {
            let got = 0;
            while (bufLen < buf.length && filePos < total) {
                const n = fs.readSync(fd, buf, bufLen, Math.min(buf.length - bufLen, total - filePos), filePos);
                if (n <= 0) break;
                bufLen += n;
                filePos += n;
                got += n;
            }
            return got;
        };
        /**
         * 保证从 pos 起至少有 need 字节可读。
         * hold=true 时只用于预读，不写出也不丢弃任何字节。
         */
        const fill = (need, hold = false) => {
            if (bufLen - pos >= need) return true;
            const keepFrom = hold ? unwritten : pos;
            if (!hold) flush();
            if (keepFrom > 0) {
                buf.copy(buf, 0, keepFrom, bufLen);
                bufLen -= keepFrom;
                pos -= keepFrom;
                unwritten = 0;
            }
            for (;;) {
                if (bufLen >= need) return true;
                if (buf.length < Math.min(need, MAX_TAG_SIZE + 16)) {
                    const grown = Buffer.allocUnsafe(Math.min(need, MAX_TAG_SIZE + 16));
                    buf.copy(grown, 0, 0, bufLen);
                    buf = grown;
                }
                if (buf.length < need) return false;
                if (!readMore()) return false;
            }
        };
        const report = () => {
            if (!onProgress) return;
            const consumed = filePos - (bufLen - pos);
            const bucket = Math.floor((consumed / Math.max(1, total)) * 200);
            if (bucket !== lastBucket) {
                lastBucket = bucket;
                onProgress(Math.min(1, consumed / Math.max(1, total)));
            }
        };

        // ---- 文件头 ----
        if (!fill(9, true)) throw new FlvError('文件太小，不是有效的 FLV。');
        if (buf.toString('latin1', 0, 3) !== 'FLV') throw new FlvError('不是 FLV 文件（无损快速修复只支持 FLV）。');
        const headerSize = buf.readUInt32BE(5);
        if (headerSize < 9 || headerSize > 1024) throw new FlvError('FLV 文件头异常。');
        if (!fill(headerSize + 4, true)) throw new FlvError('FLV 文件头不完整。');
        const firstTag = headerSize + 4;

        // ---- 预读开头一小段，确定公共起点（各路最早的时间戳，归零）----
        pos = firstTag;
        const initial = [];
        let minTs = null;
        while (initial.length < INITIAL_BUFFER_TAGS && fill(11, true)) {
            const type = buf[pos];
            const size = buf.readUIntBE(pos + 1, 3);
            const ts = toSigned(readUInt32(buf, pos + 4));
            if (type !== TAG_AUDIO && type !== TAG_VIDEO && type !== TAG_SCRIPT) {
                throw new FlvError('文件开头遇到无法识别的 FLV Tag，可能不是标准的 FLV 文件。');
            }
            if (size > MAX_TAG_SIZE) throw new FlvError('FLV Tag 大小异常，文件可能已损坏。');
            if (!fill(11 + size + 4, true)) break;
            const isData = (type === TAG_AUDIO || type === TAG_VIDEO) && size > 1;
            const isHeader = isData && (type === TAG_VIDEO ? isVideoHeaderAt(buf, pos + 11, pos + 11 + size) : isAudioHeaderAt(buf, pos + 11, pos + 11 + size));
            const data = isData && !isHeader;
            if (data && (minTs === null || ts < minTs)) minTs = ts;
            initial.push({ type, size, ts, header: isHeader, data });
            pos += 11 + size + 4;
        }
        const base = minTs === null ? 0 : minTs;
        pos = firstTag;

        // ---- 时间轴状态 ----
        const mk = (est) => ({ started: false, lastOrig: 0, lastNew: 0, offset: 0, est, jumps: 0, backJumps: 0, gapMs: 0 });
        const state = { [TAG_VIDEO]: mk(VIDEO_DEFAULT_DURATION), [TAG_AUDIO]: mk(AUDIO_DEFAULT_DURATION) };
        const keyNew = [];
        let lastKeyNew = 0;
        let metaBuf = null;
        let metaNumbers = null;
        let metaOutOffset = -1;
        let metaCount = 0;
        let tags = 0;

        const patchMeta = (target, off, numbers) => {
            const duration = Math.max(state[TAG_VIDEO].lastNew, state[TAG_AUDIO].lastNew) / 1000;
            for (const p of numbers.duration) target.writeDoubleBE(duration, off + p);
            for (const p of numbers.lasttimestamp) target.writeDoubleBE(duration, off + p);
            for (const p of numbers.lastkeyframetimestamp) target.writeDoubleBE(lastKeyNew / 1000, off + p);
            const n = Math.min(numbers.keyframeTimes.length, keyNew.length);
            for (let i = 0; i < n; i++) target.writeDoubleBE(keyNew[i] / 1000, off + numbers.keyframeTimes[i]);
        };

        /** 计算某个数据 Tag 的新时间戳并更新状态。 */
        const mapDataTag = (type, origTs, isKeyframe) => {
            const s = state[type];
            let newTs;
            if (!s.started) {
                s.started = true;
                s.offset = base;
                newTs = Math.max(0, origTs - s.offset);
            } else {
                const d = origTs - s.lastOrig;
                if (d < 0 || d > jumpMs) {
                    s.offset = origTs - (s.lastNew + s.est);
                    if (d < 0) s.backJumps++;
                    else s.gapMs += d;
                    s.jumps++;
                }
                newTs = Math.max(s.lastNew, origTs - s.offset);
                if (d > 0 && d <= s.est * 4 + 5) s.est = Math.round((s.est * 7 + d) / 8);
            }
            s.lastOrig = origTs;
            s.lastNew = newTs;
            if (isKeyframe) {
                keyNew.push(newTs);
                lastKeyNew = newTs;
            }
            return newTs;
        };

        /** 处理 buf 中位于 tagPos 的一个完整 Tag（Tag 头 11 字节 + 数据）。 */
        const handleTag = (tagPos, type, size, origTs, isData, isHeader) => {
            let newTs = origTs;
            if (isData) {
                if (isHeader) {
                    const s = state[type];
                    newTs = s.started ? Math.max(0, origTs - s.offset) : 0;
                } else {
                    const isKey = type === TAG_VIDEO && isVideoKeyframeAt(buf, tagPos + 11, tagPos + 11 + size);
                    newTs = mapDataTag(type, origTs, isKey);
                }
            } else if (type === TAG_SCRIPT) {
                const ends = [];
                if (state[TAG_VIDEO].started) ends.push(state[TAG_VIDEO].lastNew);
                if (state[TAG_AUDIO].started) ends.push(state[TAG_AUDIO].lastNew);
                newTs = ends.length ? Math.min(...ends) + AUDIO_DEFAULT_DURATION : 0;
            }
            writeUInt32(buf, tagPos + 4, Math.max(0, Math.round(newTs)));

            if (type === TAG_SCRIPT && size >= 13 && size <= MAX_META_SIZE) {
                const dataStart = tagPos + 11;
                const numbers = locateMetaNumbers(buf, dataStart, dataStart + size);
                if (numbers) {
                    metaCount++;
                    if (metaBuf) {
                        patchMeta(buf, dataStart, numbers);
                    } else {
                        // 文件开头的 onMetaData：先原样写出，扫完后用最终时长原地回写
                        metaBuf = Buffer.from(buf.subarray(dataStart, dataStart + size));
                        metaNumbers = numbers;
                        metaOutOffset = outPos + (dataStart - unwritten);
                    }
                }
            }
        };

        // ---- 先处理开头预读的那一段 ----
        for (const t of initial) {
            handleTag(pos, t.type, t.size, t.ts, t.data, t.header);
            pos += 11 + t.size + 4;
            tags++;
        }

        // ---- 流式处理其余部分 ----
        for (;;) {
            if (!fill(11)) break;
            const type = buf[pos];
            const size = buf.readUIntBE(pos + 1, 3);
            const origTs = toSigned(readUInt32(buf, pos + 4));
            if (type !== TAG_AUDIO && type !== TAG_VIDEO && type !== TAG_SCRIPT) {
                throw new FlvError(`在约 ${Math.round((filePos - bufLen + pos) / 1048576)} MB 处遇到无法识别的 FLV Tag（类型 ${type}），文件可能已损坏。`);
            }
            if (size > MAX_TAG_SIZE) throw new FlvError('FLV Tag 大小异常，文件可能已损坏。');
            // 末尾不完整的 Tag（录制被中断）直接丢弃
            if (!fill(11 + size + 4)) break;
            const isData = (type === TAG_AUDIO || type === TAG_VIDEO) && size > 1;
            const isHeader = isData && (type === TAG_VIDEO ? isVideoHeaderAt(buf, pos + 11, pos + 11 + size) : isAudioHeaderAt(buf, pos + 11, pos + 11 + size));
            handleTag(pos, type, size, origTs, isData, isHeader);
            pos += 11 + size + 4;
            tags++;
            if ((tags & 0x3ff) === 0) report();
        }

        flush();
        if (metaBuf && metaNumbers) {
            patchMeta(metaBuf, 0, metaNumbers);
            fs.writeSync(out, metaBuf, 0, metaBuf.length, metaOutOffset);
        }
        if (onProgress) onProgress(1);

        const origSpan = Math.max(state[TAG_VIDEO].lastOrig, state[TAG_AUDIO].lastOrig) - base;
        return {
            tags,
            videoJumps: state[TAG_VIDEO].jumps,
            audioJumps: state[TAG_AUDIO].jumps,
            backJumps: state[TAG_VIDEO].backJumps + state[TAG_AUDIO].backJumps,
            gapMs: state[TAG_VIDEO].gapMs + state[TAG_AUDIO].gapMs,
            originalDurationMs: Math.max(0, origSpan),
            durationMs: Math.max(state[TAG_VIDEO].lastNew, state[TAG_AUDIO].lastNew),
            keyframes: keyNew.length,
            metadataPatched: !!metaBuf,
            metadataTags: metaCount,
        };
    } finally {
        fs.closeSync(fd);
        fs.closeSync(out);
    }
}

/** 在 worker 线程里运行无损修复。 */
function fixFlv(input, output, opts = {}) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let worker = null;
        const done = (fn, arg) => {
            if (settled) return;
            settled = true;
            if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
            fn(arg);
        };
        const onAbort = () => {
            if (worker) worker.terminate();
            done(reject, Object.assign(new Error('aborted'), { code: 'ABORTED' }));
        };
        worker = new Worker(__filename, { argv: [input, output, String(opts.jumpMs || 500)] });
        worker.on('message', (m) => {
            if (m && m.progress !== undefined) {
                if (opts.onProgress) opts.onProgress(m.progress);
            } else if (m && m.result) {
                done(resolve, m.result);
            } else if (m && m.error) {
                done(reject, new FlvError(m.error.message, m.error.code));
            }
        });
        worker.on('error', (e) => done(reject, e));
        worker.on('exit', (code) => done(reject, new FlvError(`修复线程异常退出（代码 ${code}）。`)));
        if (opts.signal) {
            if (opts.signal.aborted) onAbort();
            else opts.signal.addEventListener('abort', onAbort, { once: true });
        }
    });
}

if (!isMainThread && parentPort) {
    try {
        const [input, output, jumpMs] = process.argv.slice(2);
        const result = fixFlvSync(input, output, {
            jumpMs: Number(jumpMs),
            onProgress: (p) => parentPort.postMessage({ progress: p }),
        });
        parentPort.postMessage({ result });
    } catch (e) {
        parentPort.postMessage({ error: { message: e.message, code: e.code } });
    }
}

module.exports = { fixFlv, fixFlvSync, locateMetaNumbers, FlvError };
