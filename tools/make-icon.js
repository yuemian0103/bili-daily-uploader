'use strict';

// 生成应用图标（多尺寸 ICO + 256px PNG）。不依赖任何图像库：自己画、自己编码 PNG。
// 用法：node tools/make-icon.js

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT_DIR = path.join(__dirname, '..', 'assets');

// ---------- 配色 ----------
const PINK_TOP = [246, 106, 138];
const PINK_BOTTOM = [232, 68, 108];
const WHITE = [255, 255, 255];

// ---------- 几何：有向距离场（坐标都在 0~1 之间） ----------
function sdRoundRect(px, py, cx, cy, hw, hh, r) {
    const dx = Math.abs(px - cx) - hw + r;
    const dy = Math.abs(py - cy) - hh + r;
    return Math.min(Math.max(dx, dy), 0) + Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) - r;
}

function inTriangle(px, py, a, b, c) {
    const s = (px - c[0]) * (a[1] - c[1]) - (a[0] - c[0]) * (py - c[1]);
    const t = (px - a[0]) * (b[1] - a[1]) - (b[0] - a[0]) * (py - a[1]);
    if (s < 0 !== t < 0 && s !== 0 && t !== 0) return false;
    const d = (px - b[0]) * (c[1] - b[1]) - (c[0] - b[0]) * (py - b[1]);
    return d === 0 || d < 0 === (s + t <= 0);
}

// 圆角三角形（播放键）：普通三角形 + 三个圆角（圆心在顶点向内收的位置）
function inPlayTriangle(px, py) {
    const A = [0.445, 0.515];
    const B = [0.695, 0.64];
    const C = [0.445, 0.765];
    const r = 0.035;
    if (inTriangle(px, py, A, B, C)) return true;
    // 顶点向三角形重心方向收一点，作为圆角圆心
    const g = [(A[0] + B[0] + C[0]) / 3, (A[1] + B[1] + C[1]) / 3];
    const shrink = (p) => {
        const dx = g[0] - p[0];
        const dy = g[1] - p[1];
        const len = Math.hypot(dx, dy);
        const k = r / len;
        return [p[0] + dx * k * 0.9, p[1] + dy * k * 0.9];
    };
    for (const p of [A, B, C]) {
        const o = shrink(p);
        if (Math.hypot(px - o[0], py - o[1]) <= r) return true;
    }
    return false;
}

// 线段距离：点 p 到线段 (a, b) 的距离
function sdSegment(px, py, ax, ay, bx, by) {
    const vx = bx - ax;
    const vy = by - ay;
    const wx = px - ax;
    const wy = py - ay;
    const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / (vx * vx + vy * vy || 1)));
    return Math.hypot(px - (ax + vx * t), py - (ay + vy * t));
}

// 带线宽的线段（相当于圆头描边）
function inSegment(px, py, ax, ay, bx, by, w) {
    return sdSegment(px, py, ax, ay, bx, by) <= w;
}

/**
 * 窗口内品牌图标的复刻：粉色渐变圆角方块上，画一个白色粗描边的“线条日历”。
 * 布局与界面里的 Feather calendar 图标一致：圆角矩形轮廓 + 顶部两个竖挂钩 + 横分隔线。
 */
function sample(x, y, size, ss = 4) {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;
    for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
            const px = (x + (sx + 0.5) / ss) / size;
            const py = (y + (sy + 0.5) / ss) / size;
            // 背景：圆角方块，对角渐变（左上亮粉 → 右下深粉），和 .brand-mark 一致
            const bgSd = sdRoundRect(px, py, 0.5, 0.5, 0.47, 0.47, 0.21);
            const bg = bgSd <= 0 ? 1 : 0;
            if (!bg) continue;
            const k = Math.min(1, Math.max(0, (px + py) / 2 / 1));
            let cr = PINK_TOP[0] + (PINK_BOTTOM[0] - PINK_TOP[0]) * k;
            let cg = PINK_TOP[1] + (PINK_BOTTOM[1] - PINK_TOP[1]) * k;
            let cb = PINK_TOP[2] + (PINK_BOTTOM[2] - PINK_TOP[2]) * k;
            // 白色描边线条日历（Feather calendar 布局，0~1 坐标）
            // 轮廓矩形：x 3~21、y 4~22（22px 网格 → /24），rx=2
            const W = 0.045; // 描边宽度（半宽），太粗会在 16~32px 小尺寸下糊成一团
            const calLeft = 3 / 24;
            const calRight = 21 / 24;
            const calTop = 4.5 / 24;
            const calBottom = 21.5 / 24;
            const calRx = 2.5 / 24;
            const edge = Math.abs(sdRoundRect(px, py, (calLeft + calRight) / 2, (calTop + calBottom) / 2, (calRight - calLeft) / 2, (calBottom - calTop) / 2, calRx));
            const inOutline = edge <= W;
            // 横分隔线 y=10.5
            const inHLine = inSegment(px, py, calLeft + W, 10.5 / 24, calRight - W, 10.5 / 24, W * 0.8);
            // 两个竖挂钩：x=8、x=16，从 y=2 到 y=6.5（伸进轮廓内一点，视觉上和界面图标一致）
            const inPeg1 = inSegment(px, py, 8 / 24, 2 / 24, 8 / 24, 6.5 / 24, W * 0.8);
            const inPeg2 = inSegment(px, py, 16 / 24, 2 / 24, 16 / 24, 6.5 / 24, W * 0.8);
            if (inOutline || inHLine || inPeg1 || inPeg2) {
                cr = WHITE[0];
                cg = WHITE[1];
                cb = WHITE[2];
            }
            r += cr;
            g += cg;
            b += cb;
            a += 255;
        }
    }
    const n = ss * ss;
    if (a === 0) return [0, 0, 0, 0];
    // 颜色按覆盖到的样本求平均（边缘处与透明混合会偏暗，这里只对被覆盖的样本平均）
    return [Math.round(r / (a / 255)), Math.round(g / (a / 255)), Math.round(b / (a / 255)), Math.round(a / n)];
}

/** 画一个 size×size 的 RGBA 位图。 */
function render(size) {
    const buf = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const [r, g, b, a] = sample(x, y, size);
            const i = (y * size + x) * 4;
            buf[i] = r;
            buf[i + 1] = g;
            buf[i + 2] = b;
            buf[i + 3] = a;
        }
    }
    return buf;
}

// ---------- PNG 编码 ----------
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
    for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
}

function encodePng(rgba, size) {
    const raw = Buffer.alloc((size * 4 + 1) * size);
    for (let y = 0; y < size; y++) {
        raw[y * (size * 4 + 1)] = 0; // filter: none
        rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // color type: RGBA
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

// ---------- ICO 封装 ----------
function buildIco(pngs) {
    const head = Buffer.alloc(6);
    head.writeUInt16LE(0, 0);
    head.writeUInt16LE(1, 2); // type: icon
    head.writeUInt16LE(pngs.length, 4);
    const entries = [];
    let offset = 6 + 16 * pngs.length;
    for (const { size, png } of pngs) {
        const e = Buffer.alloc(16);
        e[0] = size >= 256 ? 0 : size;
        e[1] = size >= 256 ? 0 : size;
        e[2] = 0;
        e[3] = 0;
        e.writeUInt16LE(1, 4); // planes
        e.writeUInt16LE(32, 6); // bit count
        e.writeUInt32LE(png.length, 8);
        e.writeUInt32LE(offset, 12);
        offset += png.length;
        entries.push(e);
    }
    return Buffer.concat([head, ...entries, ...pngs.map((p) => p.png)]);
}

const SIZES = [16, 24, 32, 48, 64, 128, 256];
const pngs = SIZES.map((size) => ({ size, png: encodePng(render(size), size) }));
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), buildIco(pngs));
fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), pngs[pngs.length - 1].png);
console.log('已生成：', path.join(OUT_DIR, 'icon.ico'), `(${SIZES.join('/')} px)`);
