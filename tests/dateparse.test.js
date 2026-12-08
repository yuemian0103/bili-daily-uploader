'use strict';

const test = require('node:test');
const assert = require('node:assert');
const dp = require('../shared/dateparse');

const cases = [
    ['主播_2025-11-30 19-30-00.mp4', '2025-11-30', { h: 19, m: 30, s: 0 }],
    ['2025-11-30_19-30-00.flv', '2025-11-30', { h: 19, m: 30, s: 0 }],
    ['20251130-193000.flv', '2025-11-30', { h: 19, m: 30, s: 0 }],
    ['20251130_193000.mp4', '2025-11-30', { h: 19, m: 30, s: 0 }],
    ['20251130193000.mp4', '2025-11-30', { h: 19, m: 30, s: 0 }],
    ['20251130.mp4', '2025-11-30', null],
    ['2025年11月30日19时30分00秒.mp4', '2025-11-30', { h: 19, m: 30, s: 0 }],
    ['2025年11月30日 下午3点20分.mp4', '2025-11-30', { h: 15, m: 20, s: 0 }],
    ['录播 2025.11.30 1080p.mp4', '2025-11-30', null],
    ['【某某】2025.12.01 直播回放.mkv', '2025-12-01', null],
    ['room-21792853-2025-01-05T02-10-11.flv', '2025-01-05', { h: 2, m: 10, s: 11 }],
    ['11-30-2025 20-00.mkv', '2025-11-30', null],
    ['30-11-2025.mkv', '2025-11-30', null],
    ['2025-11-305.mp4', null, null],
    ['21792853.flv', null, null],
    ['2025-13-30.mp4', null, null],
    ['2025-02-30.mp4', null, null],
];

test('findExplicitDates 覆盖常见录制文件名', () => {
    for (const [name, date, time] of cases) {
        const base = name.replace(/\.[^.]+$/, '');
        const explicit = dp.findExplicitDates(base);
        if (date === null) {
            assert.equal(explicit.length, 0, `${name} 不应解析出日期`);
            continue;
        }
        assert.equal(explicit.length, 1, `${name} 应恰好解析出一个日期`);
        assert.equal(explicit[0].date, date, `${name} 日期`);
        assert.deepEqual(explicit[0].time, time, `${name} 时间`);
    }
});

test('resolveFileDate 按文件名 → 上级目录 → 时间戳 → 文件时间 兜底', () => {
    assert.deepEqual(dp.resolveFileDate({ fileName: 'a_2025-11-30 19-30-00.mp4' }), {
        date: '2025-11-30',
        time: { h: 19, m: 30, s: 0 },
        source: 'name',
    });
    assert.equal(dp.resolveFileDate({ fileName: 'part1.mp4', parents: ['2025-11-30', '主播'] }).source, 'parent');
    assert.equal(dp.resolveFileDate({ fileName: 'part1.mp4', parents: ['2025-11-30', '主播'] }).date, '2025-11-30');
    // 纯数字不当作时间戳猜测，退回文件创建时间，避免房间号被误判成日期
    const stat = { birthtime: new Date(2024, 11, 4, 1, 0, 0), mtime: new Date(2024, 11, 4, 3, 0, 0) };
    assert.equal(dp.resolveFileDate({ fileName: 'video_1733266800.mp4', stat }).source, 'birthtime');
    assert.equal(dp.resolveFileDate({ fileName: '2179285311.flv', stat }).source, 'birthtime');

    const birth = new Date(2025, 10, 30, 23, 5, 0);
    const byBirth = dp.resolveFileDate({ fileName: 'x.mp4', stat: { birthtime: birth, mtime: birth } });
    assert.equal(byBirth.source, 'birthtime');
    assert.equal(byBirth.date, '2025-11-30');
});

test('日切：凌晨 point 之前的时间归到前一天', () => {
    const r = dp.resolveFileDate({ fileName: '2025-12-01 01-30-00.flv', dayBoundaryHour: 6 });
    assert.equal(r.date, '2025-11-30');
    const r2 = dp.resolveFileDate({ fileName: '2025-12-01 08-30-00.flv', dayBoundaryHour: 6 });
    assert.equal(r2.date, '2025-12-01');
    const r3 = dp.resolveFileDate({ fileName: '2025-12-01.flv', dayBoundaryHour: 6 });
    assert.equal(r3.date, '2025-12-01', '没有具体时间时不做日切');
});

test('weekday / shiftDays', () => {
    assert.equal(dp.WEEKDAYS[dp.weekdayOf('2025-11-30')], '星期日');
    assert.equal(dp.shiftDays('2025-01-01', -1), '2024-12-31');
    assert.equal(dp.shiftDays('2024-02-28', 1), '2024-02-29');
});
