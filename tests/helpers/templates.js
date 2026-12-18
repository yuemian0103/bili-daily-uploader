'use strict';

// 测试辅助：按日期找模板。
// 现在一个主播一天一个模板（键 = “日期@主播档案 id”），同一个日期可能有多个模板；
// 下面这些测试数据里每个日期只有一个主播，所以“日期”能唯一确定一个模板。

/** 按日期取那个模板（core.state.templates 里的原始对象）；没有就返回 null。 */
function tplByDate(core, date) {
    const s = core.state || core;
    return Object.values(s.templates).find((t) => t && t.date === date) || null;
}

/** 按日期取模板的键（调用 upload:start、template:update 等接口时用）。 */
function keyByDate(core, date) {
    const t = tplByDate(core, date);
    return t ? `${t.date}@${t.profileId || ''}` : undefined;
}

/** 某个日期下的全部模板，按界面上的排列顺序。 */
function tplsOnDate(core, date) {
    const keys = core.viewKeys ? core.viewKeys() : Object.keys(core.state.templates);
    return keys.map((k) => core.state.templates[k]).filter((t) => t && t.date === date);
}

module.exports = { tplByDate, keyByDate, tplsOnDate };
