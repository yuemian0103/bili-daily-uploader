'use strict';

// 测试辅助：直接改写 FLV 里某个时间点之后的时间戳，用来合成“时间戳跳变”的样本。

const fs = require('fs');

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

/**
 * @param {string} input
 * @param {string} output
 * @param {{fromMs:number, deltaMs:number, streams?:('video'|'audio')[]}} rule
 */
function patchFlvTimestamps(input, output, rule) {
    const buf = fs.readFileSync(input);
    const headerSize = buf.readUInt32BE(5);
    let pos = headerSize + 4;
    const want = new Set(rule.streams || ['video', 'audio']);
    let changed = 0;
    while (pos + 11 <= buf.length) {
        const type = buf[pos];
        const size = buf.readUIntBE(pos + 1, 3);
        if (pos + 11 + size + 4 > buf.length) break;
        const kind = type === 9 ? 'video' : type === 8 ? 'audio' : 'script';
        const ts = readUInt32(buf, pos + 4);
        if (ts >= rule.fromMs && want.has(kind)) {
            writeUInt32(buf, pos + 4, ts + rule.deltaMs);
            changed++;
        }
        pos += 11 + size + 4;
    }
    fs.writeFileSync(output, buf);
    return changed;
}

/** 读取 FLV 中各路时间戳序列（毫秒）。 */
function readFlvTimestamps(file) {
    const buf = fs.readFileSync(file);
    const headerSize = buf.readUInt32BE(5);
    let pos = headerSize + 4;
    const out = { video: [], audio: [] };
    while (pos + 11 <= buf.length) {
        const type = buf[pos];
        const size = buf.readUIntBE(pos + 1, 3);
        if (pos + 11 + size + 4 > buf.length) break;
        if (type === 9 || type === 8) {
            const isHeader = type === 9 ? (buf[pos + 11] & 0x0f) === 7 && buf[pos + 12] === 0 : buf[pos + 11] >> 4 === 10 && buf[pos + 12] === 0;
            if (!isHeader) out[type === 9 ? 'video' : 'audio'].push(readUInt32(buf, pos + 4));
        } else if (type === 18) {
            out.meta = out.meta || [];
            out.meta.push({ ts: readUInt32(buf, pos + 4), offset: pos + 11, size });
        }
        pos += 11 + size + 4;
    }
    return out;
}

module.exports = { patchFlvTimestamps, readFlvTimestamps };
