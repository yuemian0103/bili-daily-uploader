'use strict';

// 导入时按文件夹自动识别主播档案的测试。
// 场景：录播软件按「主播名/录像文件」建目录，一次拖入多个主播的文件夹，
// 每个文件夹应自动建/复用同名档案，日期绑定各自的档案，不用手动改。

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

test('导入：拖入上层目录时，每个主播子文件夹自动建同名档案并绑定各自日期', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-autoprofile-'));
    try {
        // 模拟录播目录：斗鱼TV/邻家白兔Q/xxx.flv、斗鱼TV/伊娃月evayue/xxx.flv
        const base = path.join(dir, '斗鱼TV');
        fs.mkdirSync(path.join(base, '邻家白兔Q'), { recursive: true });
        fs.mkdirSync(path.join(base, '伊娃月evayue'), { recursive: true });
        touchVideo(path.join(base, '邻家白兔Q'), '2023-11-15 [21-45-19] 直播.flv');
        touchVideo(path.join(base, '邻家白兔Q'), '2023-11-16 [19-49-44] 直播.flv');
        touchVideo(path.join(base, '伊娃月evayue'), '2023-10-03 [22-30-47] 直播.flv');

        const core = makeCore(dir);
        // 拖入上层「斗鱼TV」文件夹（包含多个主播）
        const r = await core.handle('import', { paths: [base] });
        assert.equal(r.added, 3);

        // 自动建了两个同名档案
        const names = Object.values(core.state.profiles).map((p) => p.name).sort();
        assert.ok(names.includes('邻家白兔Q'), '应自动建「邻家白兔Q」档案');
        assert.ok(names.includes('伊娃月evayue'), '应自动建「伊娃月evayue」档案');

        // 各日期绑定自己文件夹对应的档案
        const t15 = tplByDate(core, '2023-11-15');
        const t03 = tplByDate(core, '2023-10-03');
        assert.equal(core.state.profiles[t15.profileId].name, '邻家白兔Q');
        assert.equal(core.state.profiles[t03.profileId].name, '伊娃月evayue');
    } finally {
        await removeDir(dir);
    }
});

test('导入：同名文件夹再次导入复用已有档案，不重复建', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-autoprofile2-'));
    try {
        const room = path.join(dir, '某主播');
        fs.mkdirSync(room);
        touchVideo(room, '2023-11-15 [21-45-19] a.flv');
        const core = makeCore(dir);
        await core.handle('import', { paths: [room] });
        assert.equal(Object.keys(core.state.profiles).length, 1);
        assert.equal(Object.values(core.state.profiles)[0].name, '某主播');

        // 同一个文件夹再来一个新日期的文件
        touchVideo(room, '2023-11-16 [19-49-44] b.flv');
        await core.handle('import', { paths: [room] });
        assert.equal(Object.keys(core.state.profiles).length, 1, '同名文件夹不重复建档');
        const t16 = tplByDate(core, '2023-11-16');
        assert.equal(core.state.profiles[t16.profileId].name, '某主播');
    } finally {
        await removeDir(dir);
    }
});

test('导入：拖入单个文件夹时档案名=文件夹名（原行为保持），日期共享该档案', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-autoprofile3-'));
    try {
        const room = path.join(dir, '文件夹主播');
        fs.mkdirSync(room);
        touchVideo(room, '2023-11-15 [21-45-19] a.flv');
        touchVideo(room, '2023-11-16 [19-49-44] b.flv');
        const core = makeCore(dir);
        const r = await core.handle('import', { paths: [room] });
        assert.equal(r.added, 2);
        assert.equal(Object.keys(core.state.profiles).length, 1);
        assert.equal(Object.values(core.state.profiles)[0].name, '文件夹主播');
        // 两个日期都绑同一个档案
        assert.equal(tplByDate(core, '2023-11-15').profileId, tplByDate(core, '2023-11-16').profileId);
    } finally {
        await removeDir(dir);
    }
});

const { guessStreamerFromFileName } = require('../shared/dateparse');

test('文件名识别主播名：日期前的前缀 = 主播名；日期打头则识别不出', () => {
    assert.equal(guessStreamerFromFileName('斗鱼-七哥张琪格-2023-04-05 [02-04-32] 人在上海.flv'), '斗鱼-七哥张琪格');
    assert.equal(guessStreamerFromFileName('某某_2025-11-29 20-00-00.flv'), '某某');
    assert.equal(guessStreamerFromFileName('虎牙-张三-2024年1月2日 直播.mp4'), '虎牙-张三');
    assert.equal(guessStreamerFromFileName('2023-11-15 [21-45-19] 直播.flv'), null, '日期打头识别不出，回退文件夹名');
    assert.equal(guessStreamerFromFileName('20231003_220000.mp4'), null);
    assert.equal(guessStreamerFromFileName('123456_2023-11-15.flv'), null, '纯数字前缀不当主播名');
    assert.equal(guessStreamerFromFileName('直播录像_2023-11-15.flv'), null, '通用词前缀不当主播名，回退文件夹名');
});

test('导入：文件名带主播名时优先用它，不用文件夹名（视频下载文件夹场景）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-autoprofile-fn-'));
    try {
        const folder = path.join(dir, '视频下载');
        fs.mkdirSync(folder);
        touchVideo(folder, '斗鱼-七哥张琪格-2023-04-05 [02-04-32] 人在上海.flv');
        touchVideo(folder, '斗鱼-七哥张琪格-2023-04-05 [21-35-50] 人在上海.flv');
        const core = makeCore(dir);
        const r = await core.handle('import', { paths: [folder] });
        assert.equal(r.added, 2);
        const names = Object.values(core.state.profiles).map((p) => p.name);
        assert.deepEqual(names, ['斗鱼-七哥张琪格'], '档案名应来自文件名，不是「视频下载」');
        assert.equal(core.state.profiles[tplByDate(core, '2023-04-05').profileId].name, '斗鱼-七哥张琪格');
    } finally {
        await removeDir(dir);
    }
});

test('重新识别：把旧数据里「视频下载」档案按文件名改成真实主播名', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-reidentify-'));
    try {
        const folder = path.join(dir, '视频下载');
        fs.mkdirSync(folder);
        touchVideo(folder, '斗鱼-七哥张琪格-2023-04-05 [02-04-32] a.flv');
        touchVideo(folder, '斗鱼-七哥张琪格-2023-04-05 [21-35-50] b.flv');
        const core = makeCore(dir);
        await core.handle('import', { paths: [folder] });

        // 模拟旧数据：把档案改名成「视频下载」（旧版按文件夹名建的行为）
        const oldProfile = Object.values(core.state.profiles)[0];
        oldProfile.name = '视频下载';
        assert.equal(core.state.profiles[tplByDate(core, '2023-04-05').profileId].name, '视频下载');

        // 重新识别
        const r = await core.handle('profiles:reidentify');
        assert.equal(r.ok, true);
        assert.equal(r.changed, 1);
        assert.equal(core.state.profiles[tplByDate(core, '2023-04-05').profileId].name, '斗鱼-七哥张琪格');
        assert.equal(Object.values(core.state.profiles).filter((p) => p.name === '斗鱼-七哥张琪格').length, 1, '同名档案只建一个');
    } finally {
        await removeDir(dir);
    }
});

test('重新识别：清理被腾空的「视频下载」旧档案，保留手动建的空档案', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-autoprofile-clean-'));
    try {
        const folder = path.join(dir, '视频下载');
        fs.mkdirSync(folder);
        touchVideo(folder, '斗鱼-七哥张琪格-2023-04-05 [02-04-32] a.flv');
        const core = makeCore(dir);
        await core.handle('import', { paths: [folder] });
        // 模拟旧档案 + 手动建的一个空档案
        const old = Object.values(core.state.profiles)[0];
        old.name = '视频下载';
        await core.handle('profiles:save', { profile: { name: '我手动建的档案' } });
        const r = await core.handle('profiles:reidentify');
        assert.equal(r.ok, true);
        assert.equal(r.changed, 1);
        assert.equal(r.removed, 1, '腾空的「视频下载」被清理');
        const names = Object.values(core.state.profiles).map((p) => p.name);
        assert.ok(!names.includes('视频下载'), '旧空档案不在列表里');
        assert.ok(names.includes('我手动建的档案'), '手动建的空档案保留');
        assert.ok(names.includes('斗鱼-七哥张琪格'), '正确档案存在');
    } finally {
        await removeDir(dir);
    }
});

test('设置：新档案默认仅自己可见，只影响以后新建的档案', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-autoprofile-private-'));
    try {
        const folder = path.join(dir, '录像');
        fs.mkdirSync(folder);
        const core = makeCore(dir);

        // 先按默认设置导入一个主播：仍是公开
        touchVideo(folder, '甲主播_2023-11-15 20-00-00.flv');
        await core.handle('import', { paths: [folder] });
        const jia = Object.values(core.state.profiles).find((p) => p.name === '甲主播');
        assert.equal(jia.isOnlySelf, 0, '默认设置下新档案是公开');

        // 打开设置后再导入一个新主播
        await core.handle('settings:set', { patch: { newProfileOnlySelf: 1 } });
        touchVideo(folder, '乙主播_2023-11-16 20-00-00.flv');
        await core.handle('import', { paths: [folder] });
        const yi = Object.values(core.state.profiles).find((p) => p.name === '乙主播');
        assert.equal(yi.isOnlySelf, 1, '设置打开后新建的档案默认仅自己可见');
        assert.equal(jia.isOnlySelf, 0, '已有档案不受影响');
        assert.equal(core.renderDate(keyByDate(core, '2023-11-16')).isOnlySelf, 1, '投稿信息跟随档案');

        // 单日覆盖仍然优先
        await core.handle('template:update', { key: keyByDate(core, '2023-11-16'), fields: { isOnlySelf: 0 } });
        assert.equal(core.renderDate(keyByDate(core, '2023-11-16')).isOnlySelf, 0, '单日覆盖仍优先于档案默认值');

        // 按文件名重新识别时新建的档案也跟随设置：先导入一个没有主播前缀的文件，再模拟用户给它加上前缀
        touchVideo(folder, '2023-11-17 20-00-00.flv');
        await core.handle('import', { paths: [folder] });
        const renamed = Object.values(core.state.videos).find((v) => v.name === '2023-11-17 20-00-00.flv');
        renamed.name = '丙主播_2023-11-17 20-00-00.flv';
        await core.handle('profiles:reidentify');
        const bing = Object.values(core.state.profiles).find((p) => p.name === '丙主播');
        assert.ok(bing, '重新识别建了「丙主播」档案');
        assert.equal(bing.isOnlySelf, 1, '重新识别新建的档案也默认仅自己可见');
    } finally {
        await removeDir(dir);
    }
});
