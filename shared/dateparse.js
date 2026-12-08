'use strict';

// 从文件名 / 文件夹名中解析录制日期与时间，用于“一个日期一个模板”的自动分组。

const DAY_MS = 86400000;

function isValidYmd(y, m, d) {
    if (m < 1 || m > 12 || d < 1 || d > 31) return false;
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function isValidTime(h, mi, s) {
    return h >= 0 && h <= 23 && mi >= 0 && mi <= 59 && (s === undefined || (s >= 0 && s <= 59));
}

const pad = (n) => String(n).padStart(2, '0');

function ymdString(y, m, d) {
    return `${y}-${pad(m)}-${pad(d)}`;
}

function shiftDays(dateStr, offset) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d + offset);
    return ymdString(dt.getFullYear(), dt.getMonth() + 1, dt.getDate());
}

/** 在文本中查找所有显式的年月日日期（按出现顺序）。 */
function findExplicitDates(text) {
    const out = [];
    if (!text) return out;

    // 2025-11-30 / 2025/11/30 / 2025.11.30 / 2025_11_30 / 2025年11月30日，后面可跟时间
    const reFull = /(20\d{2})(?:年|[-_/. ])(0?[1-9]|1[0-2])(?:月|[-_/. ])(0?[1-9]|[12]\d|3[01])(?:日|(?!\d))(?:[T ]?(下午|上午)?[-_ T]?(\d{1,2})(?:[:点时_\-](\d{1,2})(?:[:_分\-](\d{1,2}))?秒?)(?![\dxX]))?/g;
    let m;
    while ((m = reFull.exec(text)) !== null) {
        const y = +m[1];
        const mo = +m[2];
        const d = +m[3];
        if (!isValidYmd(y, mo, d)) continue;
        let time = null;
        if (m[5] !== undefined) {
            let h = +m[5];
            const mi = m[6] !== undefined ? +m[6] : null;
            const s = m[7] !== undefined ? +m[7] : 0;
            if (m[4] === '下午' && h < 12) h += 12;
            if (mi !== null && isValidTime(h, mi, s)) time = { h, m: mi, s };
        }
        out.push({ date: ymdString(y, mo, d), time, index: m.index, length: m[0].length });
    }
    if (out.length) return out;

    // 30-11-2025 / 11.30.2025（月日在前）
    const reMdy = /(?<!\d)(\d{1,2})[-_/.](\d{1,2})[-_/.](20\d{2})(?!\d)/g;
    while ((m = reMdy.exec(text)) !== null) {
        let a = +m[1];
        let b = +m[2];
        if (a > 12 && b <= 12) [a, b] = [b, a];
        const mo = a;
        const d = b;
        const y = +m[3];
        if (mo >= 1 && mo <= 12 && isValidYmd(y, mo, d)) {
            out.push({ date: ymdString(y, mo, d), time: null, index: m.index, length: m[0].length });
        }
    }
    if (out.length) return out;

    // 20251130（年月日）、20251130193000（年月日时分秒）、20251130-193000、20251130 19:30:00
    const reCompact = /(?<![\d.])(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?:[-_ T](\d{2}):?([0-5]\d)(?::?([0-5]\d))?|(\d{2})([0-5]\d)([0-5]\d))?(?![\d.])/g;
    while ((m = reCompact.exec(text)) !== null) {
        const y = +m[1];
        const mo = +m[2];
        const d = +m[3];
        if (!isValidYmd(y, mo, d)) continue;
        let time = null;
        if (m[4] !== undefined) {
            time = { h: +m[4], m: +m[5], s: m[6] !== undefined ? +m[6] : 0 };
        } else if (m[7] !== undefined) {
            time = { h: +m[7], m: +m[8], s: +m[9] };
        }
        if (time && !isValidTime(time.h, time.m, time.s)) continue;
        out.push({ date: ymdString(y, mo, d), time, index: m.index, length: m[0].length });
    }
    return out;
}

function fromJsDate(dt) {
    if (!(dt instanceof Date) || Number.isNaN(dt.getTime())) return null;
    return {
        date: ymdString(dt.getFullYear(), dt.getMonth() + 1, dt.getDate()),
        time: { h: dt.getHours(), m: dt.getMinutes(), s: dt.getSeconds() },
    };
}

const timeOfSeconds = (t) => (t ? t.h * 3600 + t.m * 60 + t.s : null);

/**
 * 解析单个文件的归属信息。
 * @param {object} p
 * @param {string} p.fileName
 * @param {string[]} [p.parents] 由近到远的上级目录名
 * @param {{birthtime?: Date|null, mtime?: Date|null}} [p.stat]
 * @param {number} [p.dayBoundaryHour] 日切小时：该小时之前的时间算作前一天（0 表示不启用）
 */
function resolveFileDate({ fileName, parents = [], stat = {}, dayBoundaryHour = 0 }) {
    const base = (fileName || '').replace(/\.[^.]+$/, '');
    let found = findExplicitDates(base);
    let source = 'name';
    if (!found.length) {
        for (const dir of parents) {
            found = findExplicitDates(dir);
            if (found.length) {
                source = 'parent';
                break;
            }
        }
    }
    let date = null;
    let time = null;
    // 没有显式日期时不猜测数字（房间号、UID 等极易误判），直接退回文件时间。
    if (found.length) {
        found.sort((a, b) => a.index - b.index);
        date = found[0].date;
        time = found[0].time || null;
    } else {
        const bt = stat.birthtime ? fromJsDate(stat.birthtime) : null;
        const mt = fromJsDate(stat.mtime);
        const pick = bt || mt;
        if (!pick) return null;
        date = pick.date;
        time = pick.time;
        source = bt ? 'birthtime' : 'mtime';
    }
    if (dayBoundaryHour > 0 && time && time.h < dayBoundaryHour) {
        date = shiftDays(date, -1);
    }
    return { date, time, source };
}

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const WEEKDAYS_SHORT = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function weekdayOf(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d).getDay();
}

/**
 * 从录像文件名里猜主播名：取第一个显式日期之前的前缀，去掉首尾分隔/空白。
 * 录播软件常按「主播名-日期 [时间] 标题.flv」命名，如
 *   「斗鱼-七哥张琪格-2023-04-05 [02-04-32] 人在上海.flv」→「斗鱼-七哥张琪格」
 * 「2023-11-15 [21-45-19] 直播.flv」这种日期打头的，取不到前缀，返回 null，
 * 交给调用方回退到文件夹名（保持原有按文件夹识别的行为）。
 * @param {string} fileName
 * @returns {string|null}
 */
function guessStreamerFromFileName(fileName) {
    const base = String(fileName || '').replace(/\.[^.]+$/, '');
    const found = findExplicitDates(base).sort((a, b) => a.index - b.index);
    if (!found.length || found[0].index <= 0) return null;
    let name = base.slice(0, found[0].index).replace(/^[\s\-_—–.、]+|[\s\-_—–.、]+$/g, '').trim();
    if (!name) return null;
    // 纯数字前缀多半是房间号/序号，不当主播名
    if (/^\d+$/.test(name)) return null;
    // 通用词前缀不是主播名（录制软件默认命名），交给文件夹名
    const GENERIC = /^(直播录像|录像|录播|视频|视频下载|新建文件夹|download|recordings?|live|video)$/i;
    if (GENERIC.test(name)) return null;
    return name;
}

module.exports = {
    isValidYmd,
    ymdString,
    shiftDays,
    findExplicitDates,
    guessStreamerFromFileName,
    resolveFileDate,
    timeOfSeconds,
    weekdayOf,
    WEEKDAYS,
    WEEKDAYS_SHORT,
    DAY_MS,
};
