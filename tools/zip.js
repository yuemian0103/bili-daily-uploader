'use strict';

// 极简 zip 写入器（只用到 Node 自带的 zlib），给打包脚本用：支持 UTF-8 文件名、deflate 压缩。
// 限制：单次打包不超过 4 GB、65535 个文件（软件包远小于这个规模）。

const fs = require('fs');
const zlib = require('zlib');

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c >>> 0;
    }
    return t;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

/**
 * 把一组文件写成 zip。边写边释放，不会把整个包放在内存里。
 * @param {string} zipPath 输出路径
 * @param {Array<{name: string, data: Buffer}>} files 文件名统一用 / 分隔
 */
function writeZip(zipPath, files) {
    if (files.length > 65535) throw new Error('文件太多，超出了这个 zip 写入器支持的范围');
    const fd = fs.openSync(zipPath, 'w');
    const write = (buf) => fs.writeSync(fd, buf);
    const now = new Date();
    const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff;
    const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;
    const central = [];
    let offset = 0;
    try {
        for (const f of files) {
            const name = Buffer.from(f.name, 'utf8');
            const data = f.data;
            const compressed = zlib.deflateRawSync(data, { level: 6 });
            const useDeflate = compressed.length < data.length;
            const payload = useDeflate ? compressed : data;
            const crc = crc32(data);
            const local = Buffer.alloc(30);
            local.writeUInt32LE(0x04034b50, 0);
            local.writeUInt16LE(20, 4); // 需要的版本
            local.writeUInt16LE(0x0800, 6); // 标志位：文件名是 UTF-8
            local.writeUInt16LE(useDeflate ? 8 : 0, 8);
            local.writeUInt16LE(dosTime, 10);
            local.writeUInt16LE(dosDate, 12);
            local.writeUInt32LE(crc, 14);
            local.writeUInt32LE(payload.length, 18);
            local.writeUInt32LE(data.length, 22);
            local.writeUInt16LE(name.length, 26);
            local.writeUInt16LE(0, 28);
            write(local);
            write(name);
            write(payload);

            const cd = Buffer.alloc(46);
            cd.writeUInt32LE(0x02014b50, 0);
            cd.writeUInt16LE(20, 4);
            cd.writeUInt16LE(20, 6);
            cd.writeUInt16LE(0x0800, 8);
            cd.writeUInt16LE(useDeflate ? 8 : 0, 10);
            cd.writeUInt16LE(dosTime, 12);
            cd.writeUInt16LE(dosDate, 14);
            cd.writeUInt32LE(crc, 16);
            cd.writeUInt32LE(payload.length, 20);
            cd.writeUInt32LE(data.length, 24);
            cd.writeUInt16LE(name.length, 28);
            cd.writeUInt32LE(offset, 42);
            central.push(Buffer.concat([cd, name]));
            offset += local.length + name.length + payload.length;
        }
        const cdBuf = Buffer.concat(central);
        write(cdBuf);
        const end = Buffer.alloc(22);
        end.writeUInt32LE(0x06054b50, 0);
        end.writeUInt16LE(files.length, 8);
        end.writeUInt16LE(files.length, 10);
        end.writeUInt32LE(cdBuf.length, 12);
        end.writeUInt32LE(offset, 16);
        write(end);
    } finally {
        fs.closeSync(fd);
    }
}

module.exports = { writeZip, crc32 };
