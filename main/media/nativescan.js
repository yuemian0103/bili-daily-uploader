'use strict';

// 原生快速扫描：不经过 ffprobe 的文本管道，直接从文件结构里读出每一路的时间戳序列。
//
// 为什么快：
//   - FLV：每个 Tag 头的 11 字节里就带时间戳，顺序扫文件即可，速度 ≈ 磁盘读取速度；
//     不再让 ffprobe 把上百万个数据包逐个打印成文本再由 Node 逐行解析。
//   - MP4 / MOV：时间戳集中在文件头（或尾部）的 moov 索引表里（stts / ctts / stss），
//     读取量只有几十 MB，完全不用碰音视频数据本体，秒级完成。
//
// 为什么用异步 I/O：
//   - 直播录像动辄几个 GB，如果用同步 readSync 一口气读完，Electron 主进程会被堵住，
//     整个窗口显示“未响应”。这里全部用 fs.promises 的异步读，每个数据块读取期间
//     事件循环可以照常处理界面事件，检测再大的文件界面也不会卡。
//
// 输出与 probe.scanPackets 的结果同构（streams[index] = { pts, dts, key, count, type, factor }），
// 直接交给 analyze() 使用。解析失败返回 null，由上层回退到 ffprobe 路径；
// 用户取消时抛出 code='ABORTED' 的错误，由上层直接终止而不是回退。

const fs = require('fs');
const fsp = fs.promises;

const TAG_AUDIO = 8;
const TAG_VIDEO = 9;
const TAG_SCRIPT = 18;

function abortError() {
    const e = new Error('aborted');
    e.code = 'ABORTED';
    return e;
}

// FLV Tag 时间戳：大端 24 位 + 扩展字节（在高位）
function readTs(buf, off) {
    return (buf[off + 3] << 24) + (buf[off] << 16) + (buf[off + 1] << 8) + buf[off + 2];
}

function toSigned(ts) {
    return ts >= 0x80000000 ? ts - 0x100000000 : ts;
}

function isVideoHeaderAt(buf, i, end) {
    if (i + 2 > end) return false;
    const codec = buf[i] & 0x0f;
    if (codec === 7 || codec === 12) {
        // AVC/HEVC：sequence header(0) 与 end-of-sequence(2) 都不是一帧数据
        if (buf[i + 1] === 0 || buf[i + 1] === 2) return true;
    }
    return false;
}

function isAudioHeaderAt(buf, i, end) {
    if (i + 2 > end) return false;
    if (buf[i] >> 4 === 10) return buf[i + 1] === 0; // AAC 序列头
    return false;
}

// 进度节流：至少前进 1% 才上报一次，避免高频 IPC
function makeProgress(onProgress) {
    if (!onProgress) return () => {};
    let last = 0;
    return (ratio) => {
        if (ratio - last >= 0.01 || ratio >= 1) {
            last = ratio;
            onProgress(ratio);
        }
    };
}

/**
 * 顺序扫描 FLV 的全部 Tag，收集音视频两路的时间戳（毫秒 time_base，factor=1）与关键帧标记。
 * 返回 scanPackets 同构结果；结构不对就抛普通 Error。
 */
async function scanFlv(file, { signal, onProgress } = {}) {
    const report = makeProgress(onProgress);
    const checkAbort = () => {
        if (signal && signal.aborted) throw abortError();
    };
    const fh = await fsp.open(file, 'r');
    try {
        const total = (await fh.stat()).size;
        const head = Buffer.alloc(9);
        if (total < 9 || (await fh.read(head, 0, 9, 0)).bytesRead !== 9) throw new Error('too small');
        if (head.toString('latin1', 0, 3) !== 'FLV') throw new Error('not flv');
        const headerSize = head.readUInt32BE(5);
        if (headerSize < 9 || headerSize > 1024) throw new Error('bad header');

        // 流式读：8 MB 缓冲，Tag 跨块时把剩余字节挪到开头。
        // 每次数据块读取都是异步的，等待磁盘期间主进程可以处理界面事件。
        const CHUNK = 8 << 20;
        let buf = Buffer.allocUnsafe(CHUNK);
        let bufLen = 0;
        let filePos = 0;
        const fill = async (need) => {
            if (bufLen - pos >= need) return true;
            if (pos > 0) {
                buf.copy(buf, 0, pos, bufLen);
                bufLen -= pos;
                pos = 0;
            }
            while (bufLen < need) {
                checkAbort();
                if (filePos >= total) return false;
                const want = Math.min(buf.length - bufLen, total - filePos);
                const { bytesRead } = await fh.read(buf, bufLen, want, filePos);
                if (bytesRead <= 0) return false;
                bufLen += bytesRead;
                filePos += bytesRead;
                report(filePos / total);
            }
            return true;
        };

        let pos = 0;
        if (!(await fill(headerSize + 4))) throw new Error('truncated header');
        pos = headerSize + 4; // 跳过 FileHeader + PreviousTagSize0

        const streams = {
            [TAG_VIDEO]: { pts: [], key: [], present: false },
            [TAG_AUDIO]: { pts: [], key: [], present: false },
        };

        for (;;) {
            if (!(await fill(11))) break; // 文件结束或末尾截断：交由计数判断
            const type = buf[pos];
            if (type !== TAG_AUDIO && type !== TAG_VIDEO && type !== TAG_SCRIPT) throw new Error('bad tag type');
            const size = (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3];
            if (size > 256 * 1024 * 1024) throw new Error('bad tag size');
            if (!(await fill(11 + size + 4))) break; // 末尾 Tag 不完整：当作截断，已读到的部分仍然有效
            const ts = toSigned(readTs(buf, pos + 4));
            const body = pos + 11;
            if (type === TAG_SCRIPT) {
                // onMetaData：没有帧时间戳，跳过
            } else if (size > 1) {
                const s = streams[type];
                // 跳过编码配置头（ AVC/HEVC sequence header、AAC AudioSpecificConfig ）：它们不代表一帧
                const isHeader = type === TAG_VIDEO ? isVideoHeaderAt(buf, body, body + size) : isAudioHeaderAt(buf, body, body + size);
                if (!isHeader) {
                    s.present = true;
                    s.pts.push(ts);
                    s.key.push(type === TAG_VIDEO && (buf[body] & 0xf0) === 0x10 ? 1 : 0);
                }
            }
            pos += 11 + size + 4;
        }

        const out = {};
        let idx = 0;
        if (streams[TAG_VIDEO].present) {
            out[idx++] = { pts: streams[TAG_VIDEO].pts, dts: streams[TAG_VIDEO].pts, key: Uint8Array.from(streams[TAG_VIDEO].key), count: streams[TAG_VIDEO].pts.length, type: 'video', factor: 1 };
        }
        if (streams[TAG_AUDIO].present) {
            out[idx++] = { pts: streams[TAG_AUDIO].pts, dts: streams[TAG_AUDIO].pts, key: Uint8Array.from(streams[TAG_AUDIO].key), count: streams[TAG_AUDIO].pts.length, type: 'audio', factor: 1 };
        }
        if (idx === 0) throw new Error('no media tags');
        report(1);
        return { streams: out, warning: undefined };
    } finally {
        await fh.close();
    }
}

// ---------------- MP4 / MOV：解析 moov 索引表 ----------------

// ISO-BMFF box：size(4) type(4)，size==1 时跟 8 字节 64 位 size，size==0 表示到文件末尾
function findBoxes(buf, start, end, types) {
    const out = [];
    let pos = start;
    while (pos + 8 <= end) {
        let size = buf.readUInt32BE(pos);
        const type = buf.toString('latin1', pos + 4, pos + 8);
        let header = 8;
        if (size === 1) {
            if (pos + 16 > end) break;
            const hi = buf.readUInt32BE(pos + 8);
            const lo = buf.readUInt32BE(pos + 12);
            size = hi * 4294967296 + lo;
            header = 16;
        } else if (size === 0) {
            size = end - pos;
        }
        if (size < header || pos + size > end) break;
        if (types.has(type)) out.push({ type, contentStart: pos + header, contentEnd: pos + size });
        pos += size;
    }
    return out;
}

/** 找到 moov box 的文件偏移（MP4 的 moov 可能在头部也可能在尾部）。 */
async function locateMoov(fh, total, { signal, report } = {}) {
    const checkAbort = () => {
        if (signal && signal.aborted) throw abortError();
    };
    // moov 通常在开头或结尾；先扫头部的 2 MB，不行再读末尾的 64 MB 逐步扩大
    const probes = [2 << 20, 64 << 20, 512 << 20];
    for (const window of probes) {
        checkAbort();
        const len = Math.min(window, total);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, 0);
        if (bytesRead !== len) break;
        if (report) report(0.15);
        const boxes = findBoxes(buf, 0, len, new Set(['moov', 'mdat']));
        for (const b of boxes) if (b.type === 'moov') return { buf, contentStart: b.contentStart, contentEnd: b.contentEnd };
        // moov 在 mdat 之后且超出窗口：只可能出现在末尾
        if (boxes.some((b) => b.type === 'mdat') && window < total) continue;
        // 头部窗口里没有 moov 也没有 mdat：继续扩大窗口
    }
    // 末尾兜底：读最后一部分找 moov（慢速录像文件极少走到这里）
    checkAbort();
    const tailLen = Math.min(64 << 20, total);
    const buf = Buffer.alloc(tailLen);
    await fh.read(buf, 0, tailLen, total - tailLen);
    const boxes = findBoxes(buf, 0, tailLen, new Set(['moov']));
    for (const b of boxes) return { buf, contentStart: b.contentStart, contentEnd: b.contentEnd };
    return null;
}

async function scanMp4(file, { signal, onProgress } = {}) {
    const report = makeProgress(onProgress);
    const fh = await fsp.open(file, 'r');
    try {
        const total = (await fh.stat()).size;
        const moov = await locateMoov(fh, total, { signal, report });
        if (!moov) throw new Error('no moov');
        if (report) report(0.5);
        const { buf, contentStart, contentEnd } = moov;
        const tracks = findBoxes(buf, contentStart, contentEnd, new Set(['trak']));
        if (!tracks.length) throw new Error('no trak');

        const out = {};
        let idx = 0;
        for (const trak of tracks) {
            if (signal && signal.aborted) throw abortError();
            // mdia → minf → stbl 里的四张表
            const mdias = findBoxes(buf, trak.contentStart, trak.contentEnd, new Set(['mdia']));
            if (!mdias.length) continue;
            const minfs = findBoxes(buf, mdias[0].contentStart, mdias[0].contentEnd, new Set(['minf']));
            if (!minfs.length) continue;
            const stbls = findBoxes(buf, minfs[0].contentStart, minfs[0].contentEnd, new Set(['stbl']));
            if (!stbls.length) continue;
            const stbl = stbls[0];

            const hdlrs = findBoxes(buf, mdias[0].contentStart, mdias[0].contentEnd, new Set(['hdlr']));
            const hdlr = hdlrs.length ? buf.toString('latin1', hdlrs[0].contentStart + 8, hdlrs[0].contentStart + 12) : '';
            const isVideo = hdlr === 'vide';
            const isAudio = hdlr === 'soun';
            if (!isVideo && !isAudio) continue;

            const stts = findBoxes(buf, stbl.contentStart, stbl.contentEnd, new Set(['stts']));
            const ctts = findBoxes(buf, stbl.contentStart, stbl.contentEnd, new Set(['ctts']));
            const stss = findBoxes(buf, stbl.contentStart, stbl.contentEnd, new Set(['stss']));
            const stsz = findBoxes(buf, stbl.contentStart, stbl.contentEnd, new Set(['stsz']));
            if (!stts.length) continue;

            // stts: version/flags(4) entry_count(4) 然后每项 sample_count(4) + sample_delta(4)
            let p = stts[0].contentStart + 4;
            const entryCount = buf.readUInt32BE(p);
            p += 4;
            const dtsTicks = [];
            for (let i = 0; i < entryCount && p + 8 <= stts[0].contentEnd; i++) {
                const count = buf.readUInt32BE(p);
                const delta = buf.readInt32BE(p + 4);
                for (let k = 0; k < count; k++) dtsTicks.push(dtsTicks.length ? dtsTicks[dtsTicks.length - 1] + delta : delta);
                p += 8;
                if (dtsTicks.length > 50e6) throw new Error('too many samples');
            }
            if (!dtsTicks.length) continue;

            // ctts（可选）：B 帧时 DTS 与 PTS 不同；version 0 无符号、version 1 有符号。
            // ctts 按解码顺序给出每个样本的 PTS-DTS 偏移，与 stts 的样本一一对应。
            let ptsTicks = dtsTicks;
            if (ctts.length) {
                let q = ctts[0].contentStart + 4;
                const cCount = buf.readUInt32BE(q);
                q += 4;
                const version = buf[ctts[0].contentStart];
                const offs = [];
                for (let i = 0; i < cCount && q + 8 <= ctts[0].contentEnd; i++) {
                    const count = buf.readUInt32BE(q);
                    const offset = version === 1 ? buf.readInt32BE(q + 4) : buf.readUInt32BE(q + 4);
                    for (let k = 0; k < count; k++) offs.push(offset);
                    q += 8;
                }
                // 只有偏移数量与样本数一致时才可靠，否则退回用 DTS
                if (offs.length === dtsTicks.length) {
                    ptsTicks = Float64Array.from(dtsTicks);
                    for (let i = 0; i < ptsTicks.length; i++) ptsTicks[i] += offs[i];
                }
            }

            // stss（视频可选）：同步采样（关键帧）表，1-based 样本序号
            const key = new Uint8Array(dtsTicks.length);
            if (isVideo && stss.length) {
                let q = stss[0].contentStart + 4;
                const sCount = buf.readUInt32BE(q);
                q += 4;
                for (let i = 0; i < sCount && q + 4 <= stss[0].contentEnd; i++) {
                    const n = buf.readUInt32BE(q);
                    q += 4;
                    if (n >= 1 && n <= key.length) key[n - 1] = 1;
                }
            } else if (isVideo) {
                key.fill(1); // 全 intra 流（如 mjpeg）没有 stss
            }

            // timescale 在 mdia 里
            const mdhd = findBoxes(buf, mdias[0].contentStart, mdias[0].contentEnd, new Set(['mdhd']));
            if (!mdhd.length) continue;
            const timescale = buf.readUInt32BE(mdhd[0].contentStart + 12);
            if (!timescale) continue;
            const factor = 1000 / timescale;

            // stsz 只用于把音视频轨分清顺序，不需要内容
            void stsz;
            out[idx] = {
                pts: Float64Array.from(ptsTicks),
                dts: Float64Array.from(dtsTicks),
                key,
                count: dtsTicks.length,
                type: isVideo ? 'video' : 'audio',
                factor,
            };
            idx++;
        }
        if (!idx) throw new Error('no media tracks');
        // video 排前面，和 ffprobe 的习惯一致
        const ordered = {};
        let i = 0;
        for (const k of Object.keys(out)) if (out[k].type === 'video') ordered[i++] = out[k];
        for (const k of Object.keys(out)) if (out[k].type !== 'video') ordered[i++] = out[k];
        if (report) report(1);
        return { streams: ordered, warning: undefined };
    } finally {
        await fh.close();
    }
}

/**
 * 尝试用原生方式扫描；不支持或解析失败时返回 null（上层回退 ffprobe）；
 * 用户取消时抛出 code='ABORTED' 的错误（上层直接终止，不回退）。
 * 注意 pts/dts 是普通数组（FLV）或 TypedArray（MP4），analyze 两种都能处理。
 */
async function nativeScan(file, { signal, onProgress } = {}) {
    const lower = String(file).toLowerCase();
    try {
        if (lower.endsWith('.flv')) return await scanFlv(file, { signal, onProgress });
        if (/\.(mp4|m4v|mov)$/i.test(lower)) return await scanMp4(file, { signal, onProgress });
    } catch (e) {
        if (e && e.code === 'ABORTED') throw e;
        return null;
    }
    return null;
}

module.exports = { nativeScan, scanFlv, scanMp4 };
