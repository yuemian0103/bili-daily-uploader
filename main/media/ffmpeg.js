'use strict';

// 查找 ffmpeg / ffprobe：优先应用自带（bin/），其次是用户在设置里指定的目录，最后是系统 PATH。

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const EXE = process.platform === 'win32' ? '.exe' : '';

function candidates(name, customDir) {
    const list = [];
    if (customDir) list.push(path.join(customDir, `${name}${EXE}`), path.join(customDir, 'bin', `${name}${EXE}`));
    const appRoot = path.resolve(__dirname, '..', '..');
    list.push(path.join(appRoot, 'bin', `${name}${EXE}`));
    list.push(path.join(process.resourcesPath || '', 'bin', `${name}${EXE}`));
    return list.filter(Boolean);
}

function findOnPath(name) {
    const dirs = (process.env.PATH || '').split(path.delimiter);
    for (const dir of dirs) {
        if (!dir) continue;
        const full = path.join(dir, `${name}${EXE}`);
        try {
            if (fs.statSync(full).isFile()) return full;
        } catch {
            /* 不存在则继续 */
        }
    }
    return null;
}

/** 返回 { ffmpeg, ffprobe } 的可执行文件路径，找不到时为 null。 */
function locate(customDir) {
    const find = (name) => {
        for (const c of candidates(name, customDir)) {
            try {
                if (fs.statSync(c).isFile()) return c;
            } catch {
                /* 继续 */
            }
        }
        return findOnPath(name);
    };
    return { ffmpeg: find('ffmpeg'), ffprobe: find('ffprobe') };
}

function runVersion(exe) {
    if (!exe) return null;
    const r = spawnSync(exe, ['-version'], { encoding: 'utf8', timeout: 20000, windowsHide: true });
    if (r.error || r.status !== 0) return null;
    const first = (r.stdout || '').split(/\r?\n/)[0] || '';
    return first;
}

let encoderCache = null;

/** 探测可用的硬件编码器，结果缓存。 */
function detectEncoders(ffmpeg) {
    if (encoderCache || !ffmpeg) return encoderCache;
    const r = spawnSync(ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    if (r.error || r.status !== 0) return (encoderCache = { nvenc: false, qsv: false, amf: false, libx264: false });
    const text = r.stdout || '';
    encoderCache = {
        nvenc: /\bh264_nvenc\b/.test(text),
        qsv: /\bh264_qsv\b/.test(text),
        amf: /\bh264_amf\b/.test(text),
        libx264: /\blibx264\b/.test(text),
    };
    return encoderCache;
}

/** 实际跑一次极短的编码，确认硬件编码器在这台机器上真的可用。 */
function encoderWorks(ffmpeg, encoder) {
    const r = spawnSync(
        ffmpeg,
        ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.2:r=30', '-c:v', encoder, '-f', 'null', '-'],
        { encoding: 'utf8', timeout: 30000, windowsHide: true }
    );
    return !r.error && r.status === 0;
}

module.exports = { locate, runVersion, detectEncoders, encoderWorks };
