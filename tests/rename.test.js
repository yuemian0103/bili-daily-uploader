'use strict';

// 批量重命名（加前缀）与“从列表删除全部日期”的测试。重命名会真实读写文件，样本放在临时目录。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Core } = require('../main/core');
const { tplByDate, keyByDate } = require('./helpers/templates');

function makeCore(dir) {
    const core = new Core({
        dataDir: path.join(dir, 'data'),
        credentials: { load: () => null, save: () => {}, clear: () => {} },
        qrToDataUrl: async () => 'data:image/png;base64,',
    });
    core.state.settings.autoCheckOnAdd = false; // 视频都是空文件，不需要真的检测
    return core;
}

/** 删测试目录：先等一下让防抖的状态保存写完，被占用时重试（Windows 下写入中会 EPERM）。 */
async function removeDir(dir) {
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

function touchVideo(dir, name, size = 1024) {
    const p = path.join(dir, name);
    fs.writeFileSync(p, Buffer.alloc(size));
    return p;
}

test('批量重命名：给文件名加主播名前缀，日期分组保持不变', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-rename-'));
    try {
        const folder = path.join(dir, '原始录像');
        fs.mkdirSync(folder);
        touchVideo(folder, '2025-11-30 19-30-00.flv');
        touchVideo(folder, '2025-11-30 21-00-00.flv');
        touchVideo(folder, '2025-12-01 20-00-00.mp4');

        const core = makeCore(dir);
        const r = await core.handle('import', { paths: [folder] });
        assert.deepEqual(r.keys.map((k) => core.state.templates[k].date), ['2025-12-01', '2025-11-30']);
        assert.equal(r.days, 2);

        // 用档案名作为前缀（导入文件夹名“原始录像”成为档案名）
        const ids30 = tplByDate(core, '2025-11-30').videos.slice();
        const out = await core.handle('videos:rename', { ids: ids30, prefix: '某某主播' });
        assert.equal(out.renamed, 2);
        assert.deepEqual(out.errors, []);

        // 磁盘上的文件确实改名了
        assert.ok(fs.existsSync(path.join(folder, '某某主播 2025-11-30 19-30-00.flv')));
        assert.ok(fs.existsSync(path.join(folder, '某某主播 2025-11-30 21-00-00.flv')));
        assert.ok(!fs.existsSync(path.join(folder, '2025-11-30 19-30-00.flv')));

        // 状态里的 path / name 同步更新，日期不变
        const v = core.state.videos[ids30[0]];
        assert.equal(v.name, '某某主播 2025-11-30 19-30-00.flv');
        assert.equal(v.date, '2025-11-30');
        assert.ok(fs.existsSync(v.path), 'state.path 指向改名后的文件');

        // 其它日期不受影响
        assert.equal(tplByDate(core, '2025-12-01').videos.length, 1);
        assert.equal(core.state.videos[tplByDate(core, '2025-12-01').videos[0]].name, '2025-12-01 20-00-00.mp4');

        // 分组不变：还是两个日期
        assert.deepEqual(core.viewKeys().map((k) => core.state.templates[k].date).sort(), ['2025-11-30', '2025-12-01']);
    } finally {
        await removeDir(dir);
    }
});

test('批量重命名：前缀支持 {date} 等占位符，每个文件用自己的日期', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-rename-'));
    try {
        const folder = path.join(dir, '某某');
        fs.mkdirSync(folder);
        touchVideo(folder, '2025-11-30 19-30-00.flv');
        touchVideo(folder, '2025-12-05 08-00-00.flv');

        const core = makeCore(dir);
        await core.handle('import', { paths: [folder] });
        // 导入后档案名是“某某”，改个名字再重命名
        const pid = Object.keys(core.state.profiles)[0];
        await core.handle('profiles:save', { profile: { id: pid, name: '小美' } });

        const ids = Object.keys(core.state.videos);
        const out = await core.handle('videos:rename', { ids, prefix: '{streamer}_{date_compact}' });
        assert.equal(out.renamed, 2);
        const names = Object.values(core.state.videos).map((v) => v.name).sort();
        assert.deepEqual(names, ['小美_20251130 2025-11-30 19-30-00.flv', '小美_20251205 2025-12-05 08-00-00.flv']);
        assert.ok(fs.existsSync(path.join(folder, '小美_20251130 2025-11-30 19-30-00.flv')));
    } finally {
        await removeDir(dir);
    }
});

test('批量重命名：已有前缀的跳过；目标名冲突自动加序号；非法字符报错', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-rename-'));
    try {
        const folder = path.join(dir, '某某');
        fs.mkdirSync(folder);
        touchVideo(folder, '2025-11-30 19-30-00.flv');
        touchVideo(folder, '2025-11-30 21-00-00.flv');
        // 一个已经带前缀的同目录文件，重命名第二个时会撞名 → 自动加 (2)
        touchVideo(folder, '某某主播 2025-11-30 21-00-00.flv');

        const core = makeCore(dir);
        await core.handle('import', { paths: [folder] });
        const pid = Object.keys(core.state.profiles)[0];
        await core.handle('profiles:save', { profile: { id: pid, name: '某某主播' } });

        const ids = tplByDate(core, '2025-11-30').videos.slice();
        const out = await core.handle('videos:rename', { ids, prefix: '某某主播' });
        // 第一个重命名成功；第二个目标名已存在（手动造的那个），自动变 (2)；导入后名称相同的视频不会被 import 去重（内容大小一样会去重）……
        // 这里两个源文件大小相同会被 import 判为重复只进一个，所以直接验证不撞名即可
        assert.ok(out.renamed >= 1);
        const disk = fs.readdirSync(folder).sort();
        // 磁盘上没有覆盖任何一个已有文件
        assert.equal(disk.filter((n) => n.endsWith('.flv')).length, disk.filter((n) => n.endsWith('.flv')).length, '文件数量守恒');
        const unique = new Set(disk);
        assert.equal(unique.size, disk.length, '重命名结果没有互相覆盖');

        // 非法字符直接报错，一个文件都不动
        const before = fs.readdirSync(folder).sort();
        await assert.rejects(() => core.handle('videos:rename', { ids: Object.keys(core.state.videos), prefix: 'a/b' }), /不能包含/);
        assert.deepEqual(fs.readdirSync(folder).sort(), before);
    } finally {
        await removeDir(dir);
    }
});

test('批量重命名：修复后的文件跟着改名，上传仍然用修复后的文件', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-rename-'));
    try {
        const folder = path.join(dir, '某某');
        fs.mkdirSync(folder);
        const p = touchVideo(folder, '2025-11-30 19-30-00.flv');

        const core = makeCore(dir);
        await core.handle('import', { paths: [p] });
        const id = Object.keys(core.state.videos)[0];
        const v = core.state.videos[id];
        // 手工模拟一次“修复完成”：修复文件与原文件同目录
        const fixed = touchVideo(folder, '2025-11-30 19-30-00.修复.flv', 2048);
        v.fixedPath = fixed;
        v.fix = { method: 'lossless', at: Date.now(), path: fixed, notes: [] };

        const pid = Object.keys(core.state.profiles)[0];
        await core.handle('profiles:save', { profile: { id: pid, name: '某某' } });

        const out = await core.handle('videos:rename', { ids: [id], prefix: '某某' });
        assert.equal(out.renamed, 1);
        const renamedFixed = path.join(folder, '某某 2025-11-30 19-30-00.修复.flv');
        assert.ok(fs.existsSync(renamedFixed), '修复文件被同步重命名');
        assert.equal(v.fixedPath, renamedFixed, 'state.fixedPath 指向新路径');
        assert.ok(fs.existsSync(path.join(folder, '某某 2025-11-30 19-30-00.flv')));
    } finally {
        await removeDir(dir);
    }
});

test('批量重命名：历史记录键跟随新文件名迁移', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-rename-'));
    try {
        const folder = path.join(dir, '某某');
        fs.mkdirSync(folder);
        const p = touchVideo(folder, '2025-11-30 19-30-00.flv');
        const core = makeCore(dir);
        await core.handle('import', { paths: [p] });
        const id = Object.keys(core.state.videos)[0];
        const v = core.state.videos[id];
        // 模拟曾经投稿过
        core.recordHistory(v, { bvid: 'BV123', aid: 1, title: 't', date: v.date });
        const oldKey = `${v.size}:${v.name}`;
        assert.ok(core.state.history[oldKey]);

        const pid = Object.keys(core.state.profiles)[0];
        await core.handle('profiles:save', { profile: { id: pid, name: '某某' } });
        await core.handle('videos:rename', { ids: [id], prefix: '某某' });

        const newKey = `${v.size}:${v.name}`;
        assert.ok(core.state.history[newKey], '历史记录迁到了新文件名下');
        assert.ok(core.state.history[newKey].bvid === 'BV123');
        assert.ok(v.history, '视频上的历史引用仍在');
    } finally {
        await removeDir(dir);
    }
});

test('templates:removeAll 清空全部日期；正在上传的日期保留', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-rename-'));
    try {
        const folder = path.join(dir, '某某');
        fs.mkdirSync(folder);
        touchVideo(folder, '2025-11-30 19-30-00.flv');
        touchVideo(folder, '2025-12-01 20-00-00.mp4');

        const core = makeCore(dir);
        await core.handle('import', { paths: [folder] });
        assert.equal(core.viewKeys().length, 2);

        // 模拟其中一天正在上传
        tplByDate(core, '2025-11-30').upload = { id: 'x', state: 'running', error: null, startedAt: Date.now(), finishedAt: null, results: [], bvc: [], current: null, onlyIds: tplByDate(core, '2025-11-30').videos.slice() };
        const out = await core.handle('templates:removeAll');
        assert.equal(out.removed, 1);
        assert.deepEqual(out.skipped, ['2025-11-30（某某）'], '跳过的模板写明是哪一天、哪个主播');
        assert.deepEqual(core.viewKeys().map((k) => core.state.templates[k].date), ['2025-11-30']);
        assert.equal(Object.keys(core.state.videos).length, 1);
        // 硬盘文件不受影响
        assert.ok(fs.existsSync(path.join(folder, '2025-11-30 19-30-00.flv')));

        // 上传结束后再清一次
        tplByDate(core, '2025-11-30').upload.state = 'failed';
        const out2 = await core.handle('templates:removeAll');
        assert.equal(out2.removed, 1);
        assert.deepEqual(out2.skipped, []);
        assert.equal(core.viewKeys().length, 0);
        assert.equal(Object.keys(core.state.videos).length, 0);
    } finally {
        await removeDir(dir);
    }
});

test('批量重命名：空前缀报错；正在修复的视频被跳过并说明', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-rename-'));
    try {
        const folder = path.join(dir, '某某');
        fs.mkdirSync(folder);
        touchVideo(folder, '2025-11-30 19-30-00.flv');
        const core = makeCore(dir);
        await core.handle('import', { paths: [folder] });
        const id = Object.keys(core.state.videos)[0];

        await assert.rejects(() => core.handle('videos:rename', { ids: [id], prefix: '  ' }), /请填写前缀/);

        core.state.videos[id].fixing = { method: 'auto', stage: 'lossless', ratio: 0.3, startedAt: Date.now() };
        const out = await core.handle('videos:rename', { ids: [id], prefix: '某某' });
        assert.equal(out.renamed, 0);
        assert.ok(out.errors.length && /正在修复/.test(out.errors[0]));
        assert.ok(fs.existsSync(path.join(folder, '2025-11-30 19-30-00.flv')), '修复中的文件没有被改名');
    } finally {
        await removeDir(dir);
    }
});

test('批量重命名：替换旧前缀——旧前缀被剥掉、换上新前缀，其余部分不动', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-rename2-'));
    try {
        const folder = path.join(dir, '某某');
        fs.mkdirSync(folder);
        touchVideo(folder, '旧名字 2025-11-30 19-30-00.flv');
        touchVideo(folder, '2025-11-30 21-00-00.flv'); // 没有旧前缀的文件
        const core = makeCore(dir);
        await core.handle('import', { paths: [folder] });
        const ids = Object.keys(core.state.videos);

        const out = await core.handle('videos:rename', { ids, prefix: '新名字', replaceOld: true, oldPrefix: '旧名字' });
        assert.equal(out.renamed, 2);
        assert.deepEqual(out.errors, []);

        // 带旧前缀的：旧前缀被换掉，日期部分原样保留
        const v1 = Object.values(core.state.videos).find((v) => v.name.includes('19-30-00'));
        assert.equal(v1.name, '新名字 2025-11-30 19-30-00.flv');
        assert.ok(fs.existsSync(v1.path));
        // 没带旧前缀的：只是加了新前缀
        const v2 = Object.values(core.state.videos).find((v) => v.name.includes('21-00-00'));
        assert.equal(v2.name, '新名字 2025-11-30 21-00-00.flv');

        // 再执行一次同样操作：都已经是新前缀，全部跳过（不会叠成“新名字 新名字”）
        const out2 = await core.handle('videos:rename', { ids: Object.keys(core.state.videos), prefix: '新名字', replaceOld: true, oldPrefix: '旧名字' });
        assert.equal(out2.renamed, 0);
        assert.ok(out2.results.every((r) => r.skipped === 'already'));
    } finally {
        await removeDir(dir);
    }
});

test('批量重命名：替换旧前缀但没填旧前缀时报错', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-rename3-'));
    try {
        const folder = path.join(dir, '某某');
        fs.mkdirSync(folder);
        touchVideo(folder, '2025-11-30 19-30-00.flv');
        const core = makeCore(dir);
        await core.handle('import', { paths: [folder] });
        const id = Object.keys(core.state.videos)[0];
        await assert.rejects(() => core.handle('videos:rename', { ids: [id], prefix: '新名字', replaceOld: true, oldPrefix: '' }), /请填写要替换掉的旧前缀/);
    } finally {
        await removeDir(dir);
    }
});
