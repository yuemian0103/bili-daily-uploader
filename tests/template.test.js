'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tpl = require('../shared/template');
const { Core } = require('../main/core');

const ROOT = path.join(__dirname, '..');

test('render 支持单/双花括号与日期偏移', () => {
    const ctx = { streamer: '小A', date: '2025-11-30', count: 3, total: 3, n: 1, duration: '4小时3分' };
    assert.equal(tpl.render('【{streamer}】{date} 直播录像', ctx).text, '【小A】2025-11-30 直播录像');
    assert.equal(tpl.render('{{date_cn}}（{{weekday}}）', ctx).text, '2025年11月30日（星期日）');
    assert.equal(tpl.render('{date|-1} {date_short} {month_day}', ctx).text, '2025-11-29 11-30 11月30日');
    assert.equal(tpl.render('{count}/{total} {n}', ctx).text, '3/3 1');
});

test('render 报告未知占位符并原样保留', () => {
    const r = tpl.render('{streamer} {nope} {nope}', { streamer: 'x', date: '2025-11-30' });
    assert.equal(r.text, 'x {nope} {nope}');
    assert.deepEqual(r.unknown, ['nope']);
});

test('时长格式化', () => {
    assert.equal(tpl.cnDuration(4 * 3600000 + 180000), '4小时3分');
    assert.equal(tpl.hms(3725000), '01:02:05');
});

test('单日投稿开关：渲染与保存单日覆盖值', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-daily-flags-'));
    const core = new Core({
        dataDir: dir,
        credentials: { load: () => null, save: () => {}, clear: () => {} },
        qrToDataUrl: async () => '',
    });
    const profile = core.ensureProfile('测试主播');
    Object.assign(profile, { noReprint: 1, isOnlySelf: 0, upCloseReply: 1, upCloseDanmu: 0, scheduleHours: 2 });
    const date = '2026-01-01';
    // 空模板（没有视频）：一个主播一天一个，键 = 日期@档案
    const key = `${date}@${profile.id}`;
    core.state.templates[key] = { date, profileId: profile.id, overrides: null, videos: [], upload: null, createdAt: Date.now() };

    const base = core.renderDate(key);
    assert.equal(base.noReprint, 1);
    assert.equal(base.isOnlySelf, 0);
    assert.equal(base.upCloseReply, 1);
    assert.equal(base.upCloseDanmu, 0);
    assert.equal(base.scheduleHours, 2);

    await core.handle('template:update', {
        key,
        fields: { noReprint: 0, isOnlySelf: 1, upCloseReply: 0, upCloseDanmu: 1, scheduleHours: 5 },
    });
    const overridden = core.renderDate(key);
    assert.equal(overridden.noReprint, 0, '禁止转载可被单日覆盖');
    assert.equal(overridden.isOnlySelf, 1, '仅自己可见可被单日覆盖');
    assert.equal(overridden.upCloseReply, 0, '关闭评论可被单日覆盖');
    assert.equal(overridden.upCloseDanmu, 1, '关闭弹幕可被单日覆盖');
    assert.equal(overridden.scheduleHours, 5, '定时发布可被单日覆盖');
    assert.ok(overridden.overridden.includes('isOnlySelf'));

    await core.handle('template:resetFields', { key });
    const reset = core.renderDate(date);
    assert.equal(reset.isOnlySelf, 0, '恢复跟随后回到主播档案值');
    assert.equal(reset.scheduleHours, 2);
});

test('结构防回归：投稿信息区提供投稿开关，后端接受这些单日字段', () => {
    const appSrc = fs.readFileSync(path.join(ROOT, 'renderer/app.js'), 'utf8');
    const htmlSrc = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
    const coreSrc = fs.readFileSync(path.join(ROOT, 'main/core.js'), 'utf8');
    const docsSrc = fs.readFileSync(path.join(ROOT, 'docs/使用说明.txt'), 'utf8');

    for (const key of ['noReprint', 'isOnlySelf', 'upCloseReply', 'upCloseDanmu', 'scheduleHours']) {
        assert.match(appSrc, new RegExp(`'${key}'`), `前端字段列表应包含 ${key}`);
        const uiPattern = key === 'scheduleHours' ? /onScheduleHours/ : new RegExp(`onField\\('${key}'`);
        assert.match(htmlSrc, uiPattern, `投稿信息区应能编辑 ${key}`);
        assert.match(coreSrc, new RegExp(`o\\.${key} !== undefined \\? o\\.${key} : profile\\.${key}`), `renderDate 应支持 ${key} 单日覆盖`);
    }
    assert.match(coreSrc, /'noReprint', 'isOnlySelf', 'upCloseReply', 'upCloseDanmu', 'scheduleHours'/, 'template:update 应接受这些字段');
    assert.match(docsSrc, /右侧“投稿信息 → 更多选项”/, '使用说明应说明单日覆盖');
});
