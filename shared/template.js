'use strict';

// 标题 / 简介 / 标签里的占位符渲染，支持 {name} 与 {{name}}，日期类占位符支持 {|偏移天数}。

const dateparse = require('./dateparse');

const pad = (n) => String(n).padStart(2, '0');

function cnDuration(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h}小时${m}分`;
    if (m > 0) return `${m}分${s}秒`;
    return `${s}秒`;
}

function hms(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

function dateFields(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const wd = dateparse.weekdayOf(dateStr);
    return {
        date: dateStr,
        date_cn: `${y}年${m}月${d}日`,
        date_short: `${m}-${d}`,
        date_dot: `${y}.${pad(m)}.${pad(d)}`,
        date_compact: `${y}${pad(m)}${pad(d)}`,
        month_day: `${m}月${d}日`,
        year: String(y),
        year2: pad(y % 100),
        month: String(m),
        month0: pad(m),
        day: String(d),
        day0: pad(d),
        weekday: dateparse.WEEKDAYS[wd],
        weekday_short: dateparse.WEEKDAYS_SHORT[wd],
    };
}

const DATE_KEYS = new Set(Object.keys(dateFields('2000-01-01')));

/** 把 base 上下文中的日期整体平移 offset 天，生成新的上下文。 */
function contextWithDateOffset(base, offset) {
    if (!offset) return base;
    const shifted = dateparse.shiftDays(base.date, offset);
    return Object.assign({}, base, dateFields(shifted), { _offset: (base._offset || 0) + offset });
}

/**
 * @returns {{ text: string, unknown: string[] }}
 */
function render(tpl, ctx) {
    const unknown = [];
    if (tpl === undefined || tpl === null) return { text: '', unknown };
    const base = typeof ctx.date === 'string' ? Object.assign({}, ctx, dateFields(ctx.date)) : ctx;
    const text = String(tpl).replace(/\{\{?\s*([A-Za-z_][\w]*)\s*(?:\|(-?\d+))?\s*\}?\}/g, (whole, key, offset) => {
        if (!(key in base)) {
            unknown.push(key);
            return whole;
        }
        if (offset) {
            if (!DATE_KEYS.has(key)) return whole;
            const c = contextWithDateOffset(base, Number(offset));
            return String(c[key]);
        }
        const v = base[key];
        return v === undefined || v === null ? '' : String(v);
    });
    return { text, unknown: Array.from(new Set(unknown)) };
}

module.exports = { render, dateFields, cnDuration, hms };
