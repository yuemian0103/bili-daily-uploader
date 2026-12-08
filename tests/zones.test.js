'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { FALLBACK_ZONES } = require('../main/bilibili/submit');

test('内置分区表覆盖 B 站全部分区（>= 100 个，tid 唯一）', () => {
    assert.ok(FALLBACK_ZONES.length >= 100, `分区数应 >= 100，实际 ${FALLBACK_ZONES.length}`);
    const ids = FALLBACK_ZONES.map((z) => z.id);
    assert.equal(new Set(ids).size, ids.length, 'tid 不应重复');
    const mainNames = new Set(FALLBACK_ZONES.map((z) => z.name));
    for (const z of FALLBACK_ZONES) {
        assert.ok(Number.isInteger(z.id) && z.id > 0);
        assert.ok(z.name && z.path, '每个分区要有 name/path');
        // 主分区 path 就是名字本身；子分区 path 含「一级 / 二级」层级
        assert.ok(z.path.includes(' / ') || mainNames.has(z.path), 'path 要么有层级，要么是主分区名');
    }
});

test('常用分区 tid 正确（直播录像场景）', () => {
    const byId = Object.fromEntries(FALLBACK_ZONES.map((z) => [z.id, z]));
    assert.equal(byId[21].path, '生活 / 日常');
    assert.equal(byId[138].path, '生活 / 搞笑');
    assert.equal(byId[171].path, '游戏 / 电子竞技');
    assert.equal(byId[124].name, '社科·法律·心理');
    assert.equal(byId[95].name, '数码');
    assert.equal(byId[76].name, '美食制作');
});

test('一级分区覆盖齐全（动画/音乐/舞蹈/游戏/知识/生活/美食等）', () => {
    const parents = new Set(FALLBACK_ZONES.map((z) => z.path.split(' / ')[0]));
    const needed = ['动画', '音乐', '舞蹈', '游戏', '知识', '科技', '运动', '汽车', '生活', '美食', '动物圈', '鬼畜', '时尚', '资讯', '娱乐', '影视', '纪录片', '电影', '电视剧'];
    for (const p of needed) assert.ok(parents.has(p), `缺少一级分区：${p}`);
});
