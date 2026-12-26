'use strict';

// 一个主播一天一个模板：同一天有多个主播时，录像各自一个模板、各自投稿。
// 另外覆盖旧数据（v1：模板只按日期分组）的升级，以及上次退出时被打断的任务的恢复。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Core, defaultProfile, tplKey } = require('../main/core');
const { normalizeConfig } = require('../main/monitor');
const { tplsOnDate } = require('./helpers/templates');
const { startMockBili } = require('./helpers/mockbili');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeCore(dir) {
    const core = new Core({
        dataDir: path.join(dir, 'data'),
        credentials: { load: () => null, save: () => {}, clear: () => {}, loadAll: () => null },
        qrToDataUrl: async () => '',
    });
    // 这里的视频都是空文件：关掉“导入后自动检测”，免得真的去跑 ffmpeg
    core.state.settings.autoCheckOnAdd = false;
    return core;
}

function touchVideo(dir, name, size = 1024) {
    const p = path.join(dir, name);
    fs.writeFileSync(p, Buffer.alloc(size));
    return p;
}

const profileNames = (core, date) => tplsOnDate(core, date).map((t) => core.state.profiles[t.profileId].name);
const sorted = (list) => [...list].sort();
const videoNames = (core, t) => t.videos.map((id) => core.state.videos[id].name);
/** 某一天、某个主播的模板（测试里用主播名找模板，不依赖同一天里模板的先后）。 */
const tplOf = (core, date, name) => tplsOnDate(core, date).find((t) => core.profileName(t.profileId) === name);

/** 把模板里的视频都标成“检测通过”（不真的检测，上传测试用）。 */
function markChecked(core, t) {
    for (const id of t.videos) {
        Object.assign(core.state.videos[id], {
            checkState: 'done',
            check: { ok: true, level: 'ok', summary: '时间戳连续，可以上传', issues: [], stats: { durationMs: 3600000, video: { width: 1920, height: 1080, codec: 'h264' }, audio: { codec: 'aac' } } },
        });
    }
}

/** 造一个旧版本（v1）的状态文件：模板只按日期分组。extra 是要一并写进去的其它字段（比如监控设置）。 */
function writeV1State(dir, { profiles, templates, videos, extra }) {
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const state = { version: 1, settings: {}, profiles: {}, profileOrder: Object.keys(profiles), currentProfileId: Object.keys(profiles)[0], account: null, videos: {}, templates: {}, history: {}, ...(extra || {}) };
    for (const [id, name] of Object.entries(profiles)) state.profiles[id] = { ...defaultProfile(name), id };
    for (const v of videos) state.videos[v.id] = v;
    for (const [key, t] of Object.entries(templates)) state.templates[key] = t;
    fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(state));
    return path.join(dataDir, 'state.json');
}

const v1Video = (id, file, date) => ({
    id,
    path: file,
    name: path.basename(file),
    size: 1024,
    mtimeMs: 0,
    date,
    timeOfDay: null,
    dateSource: 'name',
    sortKey: 0,
    addedAt: 0,
    check: null,
    checkState: 'none',
    originalCheck: null,
    fixedPath: null,
    fix: null,
    fixing: null,
    upload: null,
    bvcIssue: null,
    history: null,
});

async function cleanup(core, dir) {
    core.monitor.stop('manual', true);
    core.cancelCheck();
    if (core.uploadActive) core.uploadActive.abort.abort();
    await sleep(250); // 等 emitState 的防抖定时器写完 state.json
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

/** 两个主播、同一天各有一段录像的目录（主播乙 11-16 另有一段）。 */
function twoStreamers(dir) {
    const base = path.join(dir, '录播');
    for (const name of ['主播甲', '主播乙']) fs.mkdirSync(path.join(base, name), { recursive: true });
    touchVideo(path.join(base, '主播甲'), '2023-11-15 20-00-00.flv');
    touchVideo(path.join(base, '主播甲'), '2023-11-15 21-00-00.flv');
    touchVideo(path.join(base, '主播乙'), '2023-11-15 20-30-00.flv');
    touchVideo(path.join(base, '主播乙'), '2023-11-16 20-30-00.flv');
    return base;
}

// ------------------------------------------------------------------ 导入

test('导入：同一天有多个主播时各自一个模板（按所在文件夹识别主播）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-'));
    const base = path.join(dir, '斗鱼TV');
    for (const name of ['邻家白兔Q', '伊娃月evayue']) fs.mkdirSync(path.join(base, name), { recursive: true });
    touchVideo(path.join(base, '邻家白兔Q'), '2023-11-15 [21-45-19] 直播.flv');
    touchVideo(path.join(base, '邻家白兔Q'), '2023-11-16 [19-49-44] 直播.flv');
    touchVideo(path.join(base, '伊娃月evayue'), '2023-11-15 [22-30-47] 直播.flv');
    const core = makeCore(dir);
    try {
        const r = await core.handle('import', { paths: [base] });
        assert.equal(r.added, 3);
        assert.equal(r.days, 2, '一共两天');
        assert.equal(r.keys.length, 3, '两天里有三个模板');
        // 11-15 这一天：两个主播各一个模板，每个模板里只有自己的录像
        assert.deepEqual(sorted(profileNames(core, '2023-11-15')), ['伊娃月evayue', '邻家白兔Q']);
        assert.deepEqual(videoNames(core, tplOf(core, '2023-11-15', '邻家白兔Q')), ['2023-11-15 [21-45-19] 直播.flv']);
        assert.deepEqual(videoNames(core, tplOf(core, '2023-11-15', '伊娃月evayue')), ['2023-11-15 [22-30-47] 直播.flv']);
        // 列表顺序：日期新的在前；同一天按主播档案的先后
        const view = core.publicState();
        assert.equal(view.templates[view.keys[0]].date, '2023-11-16', '日期新的在前');
        const order = core.state.profileOrder;
        const sameDay = view.keys.filter((k) => view.templates[k].date === '2023-11-15').map((k) => order.indexOf(view.templates[k].profileId));
        assert.equal(sameDay.length, 2);
        assert.ok(sameDay[0] <= sameDay[1], '同一天按主播档案的先后排');
        for (const k of view.keys) {
            assert.equal(view.templates[k].key, k);
            assert.equal(view.templates[k].rendered.title, `【${view.profiles[view.templates[k].profileId].name}】${view.templates[k].date} 直播录像`, '标题用各自档案的模板');
            assert.equal(view.templates[k].summary.total, view.templates[k].videos.length);
        }
        // 再往其中一天追加同一主播的录像：进到那个主播的模板里，不会多出模板
        touchVideo(path.join(base, '邻家白兔Q'), '2023-11-15 [23-45-19] 直播.flv');
        const again = await core.handle('import', { paths: [path.join(base, '邻家白兔Q')] });
        assert.equal(again.keys.length, 1, '只影响一个模板');
        assert.equal(Object.keys(core.state.templates).length, 3);
        assert.deepEqual(videoNames(core, tplOf(core, '2023-11-15', '邻家白兔Q')), ['2023-11-15 [21-45-19] 直播.flv', '2023-11-15 [23-45-19] 直播.flv']);
    } finally {
        await cleanup(core, dir);
    }
});

test('导入：主播名写在文件名里时，同一个文件夹里同一天的两个主播也分开', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-fn-'));
    const folder = path.join(dir, '视频下载');
    fs.mkdirSync(folder);
    touchVideo(folder, '斗鱼-七哥张琪格-2023-04-05 [02-04-32] 人在上海.flv');
    touchVideo(folder, '虎牙-张三-2023-04-05 [21-35-50] 直播.flv');
    const core = makeCore(dir);
    try {
        const r = await core.handle('import', { paths: [folder] });
        assert.equal(r.days, 1);
        assert.equal(r.keys.length, 2);
        assert.deepEqual(sorted(profileNames(core, '2023-04-05')), ['斗鱼-七哥张琪格', '虎牙-张三']);
        assert.ok(!Object.values(core.state.profiles).some((p) => p.name === '视频下载'), '不会按文件夹名多建一个档案');
        assert.ok(core.logs.some((l) => l.msg.includes('同一天有多个主播')), '日志里说明同一天有多个主播');
    } finally {
        await cleanup(core, dir);
    }
});

test('上传：同一天的两个主播分别投稿，各自是自己档案的标题', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-up-'));
    const mock = await startMockBili({ failMulti: false });
    process.env.BILI_DAILY_API_BASE = `http://127.0.0.1:${mock.port}`;
    const base = path.join(dir, '录播');
    for (const name of ['主播甲', '主播乙']) fs.mkdirSync(path.join(base, name), { recursive: true });
    touchVideo(path.join(base, '主播甲'), '2023-11-15 20-00-00.flv', 4096);
    touchVideo(path.join(base, '主播甲'), '2023-11-15 21-00-00.flv', 4096);
    touchVideo(path.join(base, '主播乙'), '2023-11-15 20-30-00.flv', 4096);
    const core = makeCore(dir);
    try {
        const r = await core.handle('import', { paths: [base] });
        assert.equal(r.keys.length, 2);
        for (const k of core.viewKeys()) markChecked(core, core.state.templates[k]);
        core.login = { cookie_info: { cookies: [{ name: 'SESSDATA', value: 's' }, { name: 'bili_jct', value: 'csrf' }, { name: 'DedeUserID', value: '1' }] }, token_info: {} };
        await core.handle('upload:start', { keys: core.viewKeys() });
        const end = Date.now() + 30000;
        while (core.uploadActive || core.uploadQueue.length) {
            if (Date.now() > end) throw new Error('上传超时');
            await sleep(100);
        }
        assert.equal(mock.state.submits.length, 2, '两个主播各投一个稿件');
        assert.deepEqual(mock.state.submits.map((s) => s.title).sort(), ['【主播乙】2023-11-15 直播录像', '【主播甲】2023-11-15 直播录像']);
        const jia = mock.state.submits.find((s) => s.title.includes('主播甲'));
        assert.equal(jia.videos.length, 2, '主播甲这一天的两个视频合成一个多 P 稿件');
        const yi = mock.state.submits.find((s) => s.title.includes('主播乙'));
        assert.equal(yi.videos.length, 1, '主播乙的稿件里只有主播乙自己的录像');
        for (const k of core.viewKeys()) {
            const t = core.state.templates[k];
            assert.equal(t.upload.state, 'done', t.upload.error);
            const expected = `${t.date}（${core.profileName(t.profileId)}）投稿成功：${t.upload.bvid}`;
            assert.ok(core.logs.some((l) => l.msg === expected), `日志里写明是哪个主播的哪一天。日志：${JSON.stringify(core.logs.map((l) => l.msg))}`);
        }
    } finally {
        await cleanup(core, dir);
        mock.server.close();
        delete process.env.BILI_DAILY_API_BASE;
    }
});

test('上传进度：不是每传一片就通知界面一次（隔一会儿报一次，传完时一定报满）', async () => {
    // 界面每收到一次进度都要重绘整个视频列表；不节流的话 30 MB/s 就是每秒 30 次，视频多时界面会卡。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-prog-'));
    const mock = await startMockBili({ failMulti: false });
    process.env.BILI_DAILY_API_BASE = `http://127.0.0.1:${mock.port}`;
    const base = path.join(dir, '录播', '主播甲');
    fs.mkdirSync(base, { recursive: true });
    touchVideo(base, '2023-11-15 20-00-00.flv', 6 * 1024 * 1024); // 模拟 B 站每片 64 KB：一共 96 片
    const core = makeCore(dir);
    try {
        await core.handle('import', { paths: [base] });
        const key = core.viewKeys()[0];
        markChecked(core, core.state.templates[key]);
        core.login = { cookie_info: { cookies: [{ name: 'SESSDATA', value: 's' }, { name: 'bili_jct', value: 'csrf' }, { name: 'DedeUserID', value: '1' }] }, token_info: {} };
        const events = [];
        core.on('event', (e) => {
            if (e.type === 'progress' && e.kind === 'upload') events.push({ ...e, at: Date.now() });
        });
        await core.handle('upload:start', { keys: [key] });
        const end = Date.now() + 30000;
        while (core.uploadActive || core.uploadQueue.length) {
            if (Date.now() > end) throw new Error('上传超时');
            await sleep(50);
        }
        assert.equal(core.state.templates[key].upload.state, 'done', core.state.templates[key].upload.error);
        assert.equal(mock.state.puts, 96, '96 片都传了');
        assert.ok(events.length >= 2, `至少报了开始和传完：${events.length}`);
        // 不节流的话每传一片至少报一次（96 次以上）
        assert.ok(events.length < mock.state.puts / 2, `96 片只应该报几次到十几次，实际报了 ${events.length} 次`);
        // 除了“传完”的那一次，相邻两次至少隔 200 毫秒（机器慢时只会隔得更久）
        for (let i = 1; i < events.length; i++) {
            if (events[i].ratio === 1) continue;
            assert.ok(events[i].at - events[i - 1].at >= 200, `第 ${i + 1} 次进度离上一次只隔了 ${events[i].at - events[i - 1].at} 毫秒`);
        }
        assert.ok(events[events.length - 1].ratio === 1, '最后一次是传满');
        for (const e of events) assert.ok(e.videoId && e.key === key && e.ratio >= 0 && e.ratio <= 1);
    } finally {
        await cleanup(core, dir);
        mock.server.close();
        delete process.env.BILI_DAILY_API_BASE;
    }
});

// ------------------------------------------------------------------ 移动 / 换档案

test('移动：改到新日期时主播不变；移到另一个主播的模板后，就按那个主播投稿', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-move-'));
    const base = twoStreamers(dir);
    const core = makeCore(dir);
    try {
        await core.handle('import', { paths: [base] });
        const jia15 = tplOf(core, '2023-11-15', '主播甲');
        const yi16 = tplOf(core, '2023-11-16', '主播乙');
        const [jiaFirst, jiaSecond] = jia15.videos;

        // 挪到新日期：还是主播甲
        const r1 = await core.handle('videos:move', { ids: [jiaFirst], date: '2023-11-20' });
        assert.equal(r1.moved, 1);
        const moved = core.state.templates[tplKey('2023-11-20', jia15.profileId)];
        assert.ok(moved, '主播甲在 11-20 有了自己的模板');
        assert.equal(core.state.videos[jiaFirst].profileId, jia15.profileId);
        assert.deepEqual(videoNames(core, jia15), ['2023-11-15 21-00-00.flv']);

        // 挪到主播乙 11-16 的模板：归到主播乙下面
        await core.handle('videos:move', { ids: [jiaSecond], key: tplKey('2023-11-16', yi16.profileId) });
        assert.equal(core.state.videos[jiaSecond].profileId, yi16.profileId, '视频改归主播乙');
        assert.equal(core.state.videos[jiaSecond].date, '2023-11-16');
        assert.deepEqual(videoNames(core, yi16), ['2023-11-16 20-30-00.flv', '2023-11-15 21-00-00.flv'], '按时间先后排进主播乙的 11-16');
        assert.ok(!core.state.templates[tplKey('2023-11-15', jia15.profileId)], '主播甲 11-15 空了，模板随之删除');
        assert.deepEqual(profileNames(core, '2023-11-15'), ['主播乙'], '11-15 只剩主播乙');

        // 正在上传的模板不能移出 / 移入
        core.state.templates[tplKey('2023-11-20', jia15.profileId)].upload = { id: 'x', state: 'running', error: null, startedAt: 0, finishedAt: null, results: [], bvc: [], current: null, onlyIds: null };
        await assert.rejects(core.handle('videos:move', { ids: [jiaFirst], date: '2023-11-21' }), /正在上传/);
        // 移到自己在的模板：什么都不做，也不报错
        const same = await core.handle('videos:move', { ids: [jiaFirst], date: '2023-11-20' });
        assert.equal(same.moved, 0);
    } finally {
        await cleanup(core, dir);
    }
});

test('更换主播档案：并到目标主播同一天已有的模板里，视频合在一起重排', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-reassign-'));
    const base = twoStreamers(dir);
    const core = makeCore(dir);
    try {
        await core.handle('import', { paths: [base] });
        const jia = tplOf(core, '2023-11-15', '主播甲');
        const yi = tplOf(core, '2023-11-15', '主播乙');
        await core.handle('template:update', { key: tplKey('2023-11-15', jia.profileId), fields: { title: '手动改过的标题' } });
        // 目标正在上传时不能并进去
        core.state.templates[tplKey('2023-11-15', yi.profileId)].upload = { id: 'x', state: 'queued', error: null, startedAt: 0, finishedAt: null, results: [], bvc: [], current: null, onlyIds: null };
        await assert.rejects(core.handle('template:setProfile', { key: tplKey('2023-11-15', jia.profileId), profileId: yi.profileId }), /正在上传/);
        assert.equal(core.state.templates[tplKey('2023-11-15', jia.profileId)].overrides.title, '手动改过的标题', '被拒绝时什么都不改');
        core.state.templates[tplKey('2023-11-15', yi.profileId)].upload = null;

        const r = await core.handle('template:setProfile', { key: tplKey('2023-11-15', jia.profileId), profileId: yi.profileId });
        assert.equal(r.key, tplKey('2023-11-15', yi.profileId), '返回新的键');
        assert.equal(tplsOnDate(core, '2023-11-15').length, 1, '并成了一个模板');
        const merged = tplOf(core, '2023-11-15', '主播乙');
        assert.deepEqual(videoNames(core, merged), ['2023-11-15 20-00-00.flv', '2023-11-15 20-30-00.flv', '2023-11-15 21-00-00.flv'], '三个视频按时间排在一起');
        assert.ok(jia.videos.every((id) => core.state.videos[id].profileId === yi.profileId), '视频都记着自己新的档案');
        const rendered = core.renderDate(r.key);
        // 手动改过的标题是用户自己输入的内容，并过去时保留；其余字段按主播乙的档案生成
        assert.equal(rendered.title, '手动改过的标题');
        assert.equal(rendered.tag, '主播乙,直播录像');
        assert.ok(rendered.desc.startsWith('主播乙 2023年11月15日'), rendered.desc);
        assert.equal(rendered.profileId, yi.profileId);
        assert.equal(rendered.profileName, '主播乙');

        // 换到一个在同一天还没有档案的档案：只是换到那个档案下面，不会多出模板
        const other = await core.handle('profiles:save', { profile: { name: '主播丙' } });
        const r2 = await core.handle('template:setProfile', { key: r.key, profileId: other.id });
        assert.equal(r2.key, tplKey('2023-11-15', other.id));
        assert.equal(tplsOnDate(core, '2023-11-15').length, 1);
        assert.equal(tplsOnDate(core, '2023-11-15')[0].videos.length, 3);
        assert.equal(core.state.videos[jia.videos[0]].profileId, other.id);
    } finally {
        await cleanup(core, dir);
    }
});

test('删除主播档案：用它过的模板改到第一个档案下面，同一天的并在一起', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-del-'));
    const base = path.join(dir, '录播');
    for (const name of ['主播甲', '主播乙']) fs.mkdirSync(path.join(base, name), { recursive: true });
    touchVideo(path.join(base, '主播甲'), '2023-11-15 20-00-00.flv');
    touchVideo(path.join(base, '主播乙'), '2023-11-15 20-30-00.flv');
    const core = makeCore(dir);
    try {
        await core.handle('import', { paths: [base] });
        const jia = tplOf(core, '2023-11-15', '主播甲');
        const yi = tplOf(core, '2023-11-15', '主播乙');
        // 删掉的是排在后面的那个档案：它下面的模板改到第一个档案（另一个主播）下面
        await core.handle('profiles:delete', { id: jia.profileId });
        assert.equal(tplsOnDate(core, '2023-11-15').length, 1);
        const left = tplsOnDate(core, '2023-11-15')[0];
        assert.equal(left.profileId, yi.profileId, '改到剩下的那个档案下面');
        assert.equal(left.videos.length, 2);
        assert.equal(core.state.videos[jia.videos[0]].profileId, left.profileId);
        assert.ok(!core.state.templates[tplKey('2023-11-15', jia.profileId)], '旧键下的模板没有了');
        // 只剩一个档案、列表里还有日期在用它时不能再删（顶部下拉列表里每个主播后面的删除键也是走这里）
        await assert.rejects(core.handle('profiles:delete', { id: yi.profileId }), /还有 1 个日期在用这个主播档案/);
        assert.deepEqual(Object.keys(core.state.profiles), [yi.profileId], '档案还在');
        assert.ok(core.state.templates[tplKey('2023-11-15', yi.profileId)], '模板也原样保留');
        // 把日期从列表里移除后，最后一个档案也能删掉；再导入录像时会自动新建档案
        await core.handle('templates:removeAll');
        assert.deepEqual(Object.keys(core.state.templates), []);
        await core.handle('profiles:delete', { id: yi.profileId });
        assert.deepEqual(Object.keys(core.state.profiles), [], '最后一个档案删掉了');
        assert.equal(core.state.currentProfileId, null);
        await core.handle('import', { paths: [base] });
        assert.ok(Object.keys(core.state.profiles).length >= 1, '再导入时自动新建了档案');
        assert.equal(tplsOnDate(core, '2023-11-15').length, 2, '两个主播的这一天仍然各归各的档案');
    } finally {
        await cleanup(core, dir);
    }
});

test('按文件名识别主播：把混在同一个模板里、不同主播的视频拆开', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-reid-'));
    const folder = path.join(dir, '视频下载');
    fs.mkdirSync(folder);
    touchVideo(folder, '斗鱼-七哥张琪格-2023-04-05 [02-04-32] a.flv');
    touchVideo(folder, '虎牙-张三-2023-04-05 [21-35-50] b.flv');
    touchVideo(folder, '2023-04-05 [23-35-50] c.flv');
    const core = makeCore(dir);
    try {
        // 模拟“混在一起”的数据：三个视频都在“视频下载”这个档案的一天里
        const profile = { ...defaultProfile('视频下载'), id: 'p-download' };
        core.state.profiles[profile.id] = profile;
        core.state.profileOrder = [profile.id];
        core.state.currentProfileId = profile.id;
        for (const name of fs.readdirSync(folder)) {
            const video = { ...v1Video(name, path.join(folder, name), '2023-04-05'), sortKey: name < '2' ? 1 : 2 };
            core.state.videos[name] = video;
            core.attachVideo(video, '2023-04-05', profile.id);
        }
        assert.equal(Object.keys(core.state.templates).length, 1);

        const r = await core.handle('profiles:reidentify');
        assert.equal(r.changed, 1);
        // 结果：七哥张琪格、张三 各一个模板；文件名里没有主播名的留在“视频下载”
        assert.deepEqual(sorted(profileNames(core, '2023-04-05')), ['斗鱼-七哥张琪格', '虎牙-张三', '视频下载']);
        assert.deepEqual(videoNames(core, tplOf(core, '2023-04-05', '斗鱼-七哥张琪格')), ['斗鱼-七哥张琪格-2023-04-05 [02-04-32] a.flv']);
        assert.deepEqual(videoNames(core, tplOf(core, '2023-04-05', '虎牙-张三')), ['虎牙-张三-2023-04-05 [21-35-50] b.flv']);
        assert.deepEqual(videoNames(core, tplOf(core, '2023-04-05', '视频下载')), ['2023-04-05 [23-35-50] c.flv']);
        assert.equal(r.removed, 0, '“视频下载”还有视频在用，不清理');
        assert.equal(r.details.length, 1);
        assert.equal(r.details[0].date, '2023-04-05');

        // 再识别一次：没有变化
        const again = await core.handle('profiles:reidentify');
        assert.equal(again.changed, 0);
    } finally {
        await cleanup(core, dir);
    }
});

test('按文件名识别主播：一个模板里的视频全改成另一个档案时，腾空的旧档案被清理', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-reid2-'));
    const folder = path.join(dir, '视频下载');
    fs.mkdirSync(folder);
    touchVideo(folder, '斗鱼-七哥张琪格-2023-04-05 [02-04-32] a.flv');
    touchVideo(folder, '斗鱼-七哥张琪格-2023-04-05 [21-35-50] b.flv');
    const core = makeCore(dir);
    try {
        const profile = { ...defaultProfile('视频下载'), id: 'p-download' };
        core.state.profiles[profile.id] = profile;
        core.state.profileOrder = [profile.id];
        core.state.currentProfileId = profile.id;
        for (const name of fs.readdirSync(folder)) {
            const video = v1Video(name, path.join(folder, name), '2023-04-05');
            core.state.videos[name] = video;
            core.attachVideo(video, '2023-04-05', profile.id);
        }
        const r = await core.handle('profiles:reidentify');
        assert.equal(r.changed, 1);
        assert.equal(r.removed, 1, '腾空的“视频下载”被清理');
        assert.deepEqual(Object.values(core.state.profiles).map((p) => p.name), ['斗鱼-七哥张琪格']);
        assert.deepEqual(videoNames(core, tplsOnDate(core, '2023-04-05')[0]), ['斗鱼-七哥张琪格-2023-04-05 [02-04-32] a.flv', '斗鱼-七哥张琪格-2023-04-05 [21-35-50] b.flv']);
        assert.ok(Object.values(core.state.videos).every((v) => v.profileId !== 'p-download'));
    } finally {
        await cleanup(core, dir);
    }
});

// ------------------------------------------------------------------ 旧数据升级

test('旧数据升级：v1 里并在一起的一天，按所在文件夹拆给各个主播；旧文件留备份', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-v1-'));
    const a1 = v1Video('a1', path.join(dir, '录播', '邻家白兔Q', '2023-11-15 20-00-00.flv'), '2023-11-15');
    const a2 = v1Video('a2', path.join(dir, '录播', '邻家白兔Q', '2023-11-15 21-00-00.flv'), '2023-11-15');
    const b1 = v1Video('b1', path.join(dir, '录播', '伊娃月evayue', '2023-11-15 22-30-00.flv'), '2023-11-15');
    const a3 = v1Video('a3', path.join(dir, '录播', '邻家白兔Q', '2023-11-16 19-00-00.flv'), '2023-11-16');
    const stateFile = writeV1State(dir, {
        profiles: { pA: '邻家白兔Q', pB: '伊娃月evayue' },
        templates: {
            // v1：11-15 这一天并在一起，档案是先导入的主播的；单日修改的标题和已投稿记录也在这一天上
            '2023-11-15': { date: '2023-11-15', profileId: 'pA', overrides: { title: '手动改过的标题' }, videos: ['a1', 'a2', 'b1'], upload: { id: 'u1', state: 'done', error: null, startedAt: 0, finishedAt: 0, results: [], bvc: [], bvid: 'BV1x' }, createdAt: 1 },
            '2023-11-16': { date: '2023-11-16', profileId: 'pA', overrides: null, videos: ['a3'], upload: null, createdAt: 2 },
        },
        videos: [a1, a2, b1, a3],
    });
    const original = fs.readFileSync(stateFile, 'utf8');
    const core = makeCore(dir);
    try {
        assert.equal(core.state.version, 2);
        assert.deepEqual(sorted(profileNames(core, '2023-11-15')), ['伊娃月evayue', '邻家白兔Q'], '11-15 拆成了两个主播');
        const a = tplOf(core, '2023-11-15', '邻家白兔Q');
        const b = tplOf(core, '2023-11-15', '伊娃月evayue');
        assert.deepEqual(videoNames(core, a), ['2023-11-15 20-00-00.flv', '2023-11-15 21-00-00.flv']);
        assert.deepEqual(videoNames(core, b), ['2023-11-15 22-30-00.flv']);
        assert.equal(core.state.videos.b1.profileId, 'pB');
        // 单日修改的标题和上传记录留在原本那个档案的那部分
        assert.deepEqual(a.overrides, { title: '手动改过的标题' });
        assert.equal(a.upload.state, 'done');
        assert.equal(b.overrides, null);
        assert.equal(b.upload, null);
        assert.ok(core.state.templates[tplKey('2023-11-16', 'pA')], '没有并在一起的日期只是换了键');
        assert.ok(core.logs.some((l) => l.msg.includes('把 1 个日期里不同主播的录像拆开了')), '日志里说明拆分了几天');
        // 旧文件有备份；升级结果已经保存，下次启动不会再变
        assert.equal(fs.readFileSync(`${stateFile}.v1.bak`, 'utf8'), original, '旧数据原样备份');
        const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        assert.equal(saved.version, 2);
        assert.deepEqual(Object.keys(saved.templates).sort(), [tplKey('2023-11-15', 'pA'), tplKey('2023-11-15', 'pB'), tplKey('2023-11-16', 'pA')].sort());
        assert.equal(fs.readFileSync(`${stateFile}.v1.bak`, 'utf8'), original);
    } finally {
        core.monitor.stop('manual', true);
        await sleep(250); // 等它把状态写完，下面还要从同一个目录再启动一次
    }
    // 再启动一次：不会再升级、不会再拆，备份也不会被覆盖
    const again = makeCore(dir);
    try {
        assert.equal(again.state.version, 2);
        assert.equal(Object.keys(again.state.templates).length, 3);
        assert.ok(!again.logs.some((l) => l.msg.includes('已升级')));
        assert.equal(fs.readFileSync(`${stateFile}.v1.bak`, 'utf8'), original, '备份不会被覆盖');
    } finally {
        await cleanup(again, dir);
    }
});

test('旧数据升级：某一天的档案是手动选的（不是从它自己的录像得来）时，这一天整体保留', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-v1b-'));
    const a1 = v1Video('a1', path.join(dir, '录播', '邻家白兔Q', '2023-11-15 20-00-00.flv'), '2023-11-15');
    const a2 = v1Video('a2', path.join(dir, '录播', '邻家白兔Q', '2023-11-15 21-00-00.flv'), '2023-11-15');
    writeV1State(dir, {
        profiles: { pA: '邻家白兔Q', pC: '我手动选的档案' },
        templates: { '2023-11-15': { date: '2023-11-15', profileId: 'pC', overrides: null, videos: ['a1', 'a2'], upload: null, createdAt: 1 } },
        videos: [a1, a2],
    });
    const core = makeCore(dir);
    try {
        assert.deepEqual(Object.keys(core.state.templates), [tplKey('2023-11-15', 'pC')]);
        assert.equal(core.state.templates[tplKey('2023-11-15', 'pC')].videos.length, 2);
        assert.ok(core.state.videos.a1.profileId === 'pC' && core.state.videos.a2.profileId === 'pC');
        assert.ok(!core.logs.some((l) => l.msg.includes('拆开')), '没有拆分');
    } finally {
        await cleanup(core, dir);
    }
});

test('旧数据升级：文件名里带主播名的，按文件名拆（录像后来被批量重命名的情况）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-v1c-'));
    // 导入时档案是按文件夹名建的（“视频下载”），录像后来被批量重命名加上了主播名，真实主播的档案也已经有了
    const f1 = v1Video('f1', path.join(dir, '视频下载', '斗鱼-七哥张琪格 2023-04-05 [02-04-32] a.flv'), '2023-04-05');
    const f2 = v1Video('f2', path.join(dir, '视频下载', '虎牙-张三 2023-04-05 [21-35-50] b.flv'), '2023-04-05');
    writeV1State(dir, {
        profiles: { pD: '视频下载', pQ: '斗鱼-七哥张琪格', pZ: '虎牙-张三' },
        templates: { '2023-04-05': { date: '2023-04-05', profileId: 'pD', overrides: null, videos: ['f1', 'f2'], upload: null, createdAt: 1 } },
        videos: [f1, f2],
    });
    const core = makeCore(dir);
    try {
        assert.deepEqual(sorted(profileNames(core, '2023-04-05')), ['斗鱼-七哥张琪格', '虎牙-张三']);
        assert.equal(core.state.videos.f1.profileId, 'pQ');
        assert.equal(core.state.videos.f2.profileId, 'pZ');
        assert.ok(!Object.keys(core.state.templates).includes('2023-04-05'), '旧键不再存在');
    } finally {
        await cleanup(core, dir);
    }
});

test('旧数据升级：监控设置里的“新视频归到哪个主播档案”改回自动识别（旧版里它不起作用，留着反而会把别的主播的录像都归过去）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-v1d-'));
    const a1 = v1Video('a1', path.join(dir, '录播', '邻家白兔Q', '2023-11-15 20-00-00.flv'), '2023-11-15');
    const monitorSettings = { folders: [path.join(dir, '录播')], intervalSec: 30, stableCount: 2, maxEmptyChecks: 5, recursive: true, onlyNew: false, minFileSizeMb: 0, ignoreRegex: '', autoUpload: false, uploadMode: 'single', autoFix: false, profileId: 'pB' };
    const stateFile = writeV1State(dir, {
        profiles: { pA: '邻家白兔Q', pB: '伊娃月evayue' },
        templates: { '2023-11-15': { date: '2023-11-15', profileId: 'pA', overrides: null, videos: ['a1'], upload: null, createdAt: 1 } },
        videos: [a1],
        extra: { monitorAutoStart: false, monitorSettings },
    });
    let core = makeCore(dir);
    try {
        assert.equal(core.state.monitorSettings.profileId, null, '改回自动识别');
        assert.equal(core.state.monitorSettings.intervalSec, 30, '其它监控设置原样保留');
        assert.equal(core.state.monitorSettings.recursive, true);
        assert.ok(core.logs.some((l) => l.msg.includes('已改回“自动识别”')), '日志里说明了');
        assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).monitorSettings.profileId, null, '已经保存');
    } finally {
        core.monitor.stop('manual', true);
        await sleep(250);
    }
    // 新版里明确选了某个档案的监控设置不会被改动
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    saved.monitorSettings.profileId = 'pB';
    fs.writeFileSync(stateFile, JSON.stringify(saved));
    core = makeCore(dir);
    try {
        assert.equal(core.state.monitorSettings.profileId, 'pB');
        assert.ok(!core.logs.some((l) => l.msg.includes('自动识别')));
    } finally {
        await cleanup(core, dir);
    }
});

// ------------------------------------------------------------------ 上次退出时被打断的任务

test('启动恢复：上次退出时卡在“检测中 / 修复中 / 上传中”的，恢复成待处理；全自动时接着检测', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-resume-'));
    const folder = path.join(dir, '主播甲');
    fs.mkdirSync(folder);
    const files = ['2023-11-15 20-00-00.flv', '2023-11-15 21-00-00.flv', '2023-11-15 22-00-00.flv'].map((n) => touchVideo(folder, n));
    const vids = files.map((file, i) => ({ ...v1Video(`v${i}`, file, '2023-11-15'), profileId: 'pA', checkState: 'none' }));
    vids[0].checkState = 'checking'; // 被打断的检测
    vids[1].checkState = 'done';
    vids[1].check = { ok: false, level: 'fail', summary: '检测到 1 处时间戳跳变', issues: [{ severity: 'error', fixable: true }], stats: null };
    vids[1].fixing = { method: 'lossless', stage: 'fix', ratio: 50, startedAt: 0 }; // 被打断的修复
    vids[1].autoFixTried = true;
    vids[2].checkState = 'done';
    vids[2].check = { ok: true, level: 'ok', summary: 'ok', issues: [], stats: null };
    vids[2].upload = { state: 'uploading', startedAt: 0 }; // 被打断的上传
    const key = tplKey('2023-11-15', 'pA');
    const dataDir = path.join(dir, 'data');
    const stateFile = path.join(dataDir, 'state.json');
    const writeInterrupted = () =>
        fs.writeFileSync(
            stateFile,
            JSON.stringify({
                version: 2,
                settings: { autoAll: false, autoCheckOnAdd: false, autoFixOnAdd: false, autoUploadOnDone: false },
                profiles: { pA: { ...defaultProfile('主播甲'), id: 'pA' } },
                profileOrder: ['pA'],
                currentProfileId: 'pA',
                account: null,
                videos: Object.fromEntries(vids.map((v) => [v.id, { ...v }])),
                templates: { [key]: { date: '2023-11-15', profileId: 'pA', overrides: null, videos: ['v0', 'v1', 'v2'], upload: { id: 'u1', state: 'running', error: null, startedAt: 0, finishedAt: null, results: [], bvc: [], current: 'v2', onlyIds: null }, createdAt: 0 } },
                history: {},
            })
        );
    fs.mkdirSync(dataDir, { recursive: true });
    writeInterrupted();
    const core = makeCore(dir);
    try {
        assert.equal(core.state.videos.v0.checkState, 'none', '“检测中”恢复成未检测');
        assert.equal(core.state.videos.v1.fixing, null, '“修复中”恢复成未修复');
        assert.equal(core.state.videos.v1.check.ok, false, '修复前的检测结果还在');
        assert.equal(core.state.videos.v1.autoFixTried, false);
        assert.equal(core.state.videos.v2.upload, null);
        assert.equal(core.state.templates[key].upload.state, 'failed', '“上传中”不再卡住');
        assert.match(core.state.templates[key].upload.error, /上次退出时.*被中断/);
        assert.ok(core.state.templates[key].upload.error.includes('确认稿件有没有发出去'), '提醒先确认有没有投稿成功');
        // 单项开关都关着：不会自动开始任何东西
        await core.initAccount();
        assert.equal(core.checkQueue.length + (core.checkActive ? 1 : 0), 0);
        assert.ok(core.logs.some((l) => l.msg.includes('1 个视频没检测完') && l.msg.includes('1 个视频没修复完') && l.msg.includes('1 个模板没上传完')), '日志里说明恢复了什么');
        assert.doesNotThrow(() => core.publicState(), '恢复后的状态能正常显示');
    } finally {
        core.monitor.stop('manual', true);
        await sleep(250); // 等它把状态写完（如果有），下面的第二次启动要覆盖同一个文件
    }

    // 全自动开着：启动后接着检测、接着修（从同一份“被打断”的数据再启动一次）
    writeInterrupted();
    const core2 = makeCore(dir);
    try {
        Object.assign(core2.state.settings, { autoAll: true });
        const enqueued = [];
        core2.enqueueCheck = ({ ids }) => {
            enqueued.push(...ids);
            return { queued: ids.length };
        };
        const flows = [];
        core2.maybeAutoFlow = (k) => flows.push(k);
        await core2.initAccount();
        assert.deepEqual(enqueued, ['v0'], '接着检测上次没检测完的视频');
        assert.deepEqual(flows, [key], '上次没修复完的模板重新走自动流程');
        // 只处理一次
        await core2.initAccount();
        assert.equal(enqueued.length, 1);
        assert.equal(flows.length, 1);
    } finally {
        await cleanup(core2, dir);
    }
});

test('退出时保存的状态不会卡在“进行中”', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-shutdown-'));
    const folder = path.join(dir, '主播甲');
    fs.mkdirSync(folder);
    const file = touchVideo(folder, '2023-11-15 20-00-00.flv');
    const key = tplKey('2023-11-15', 'pA');
    const dataDir = path.join(dir, 'data');
    const stateFile = path.join(dataDir, 'state.json');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
        stateFile,
        JSON.stringify({
            version: 2,
            settings: {},
            profiles: { pA: { ...defaultProfile('主播甲'), id: 'pA' } },
            profileOrder: ['pA'],
            currentProfileId: 'pA',
            account: null,
            videos: { v0: { ...v1Video('v0', file, '2023-11-15'), profileId: 'pA', checkState: 'none' } },
            templates: { [key]: { date: '2023-11-15', profileId: 'pA', overrides: null, videos: ['v0'], upload: null, createdAt: 0 } },
            history: {},
        })
    );
    const core = makeCore(dir);
    try {
        assert.deepEqual(core.resume, { checks: [], fixes: [], uploads: 0 }, '没有被打断的任务');
        // 软件运行中开始了新的检测 / 上传，然后软件退出
        core.state.videos.v0.checkState = 'checking';
        core.state.templates[key].upload = { id: 'u2', state: 'running', error: null, startedAt: 0, finishedAt: null, results: [], bvc: [], current: null, onlyIds: null };
        core.shutdown();
        const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        assert.equal(saved.videos.v0.checkState, 'none');
        assert.equal(saved.templates[key].upload.state, 'failed');
        // 下次启动：没有任何“进行中”的状态需要恢复
        const again = makeCore(dir);
        assert.deepEqual(again.resume, { checks: [], fixes: [], uploads: 0 });
    } finally {
        await cleanup(core, dir);
    }
});

// ------------------------------------------------------------------ 其它

test('文件夹监控：选了“新视频归到哪个主播档案”时，新视频一律归到那个档案', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-mon-'));
    const watch = path.join(dir, '监控');
    fs.mkdirSync(watch);
    const core = makeCore(dir);
    try {
        const chosen = core.ensureProfile('我选的档案');
        const other = { ...defaultProfile('别的档案'), id: 'pOther' };
        core.state.profiles[other.id] = other;
        core.state.profileOrder.push(other.id);
        const r = core.addFiles([{ file: touchVideo(watch, '2023-11-15 20-00-00.flv'), parents: ['监控'] }, { file: touchVideo(watch, '虎牙-张三-2023-11-15 21-00-00.flv'), parents: ['监控'] }], { profileId: chosen.id });
        assert.equal(r.added.length, 2);
        assert.equal(r.keys.length, 1, '两个视频在同一个模板里');
        assert.equal(core.state.templates[r.keys[0]].profileId, chosen.id);
        assert.ok(!Object.values(core.state.profiles).some((p) => p.name === '监控' || p.name === '虎牙-张三'), '不按文件夹名 / 文件名另建档案');

        // 没选档案（默认）：仍然按文件名里的主播名 → 文件夹名识别
        const r2 = core.addFiles([{ file: touchVideo(watch, '2023-11-16 20-00-00.flv'), parents: ['监控'] }], {});
        assert.equal(core.profileName(core.state.templates[r2.keys[0]].profileId), '监控');
    } finally {
        core.monitor.stop('manual', true);
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    }
});

test('监控默认是自动识别：弹窗里的“新视频归到哪个主播档案”不再默认成当前选中的档案，并且始终能选回自动识别', () => {
    // 旧版界面保存监控设置时会默认填上当时选中的档案（旧版导入时并不使用它）；现在这一项真正生效，
    // 默认绑定某个主播会把监控文件夹里别的主播的录像也归到它下面。
    assert.equal(normalizeConfig({}).profileId, null, '监控配置的默认值是自动识别');
    const app = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
    const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
    const open = app.slice(app.indexOf('openMonitor() {'), app.indexOf('monitorConfig() {'));
    assert.ok(open.length > 0, '找到了 openMonitor');
    assert.ok(!/profileId\s*=\s*this\.view\.currentProfileId/.test(open), '不再默认成当前选中的档案');
    const auto = html.match(/<option([^>]*)>自动识别（按文件名 \/ 文件夹名）<\/option>/);
    assert.ok(auto, '有“自动识别”这个选项');
    assert.ok(!/\bv-if\b/.test(auto[1]), '“自动识别”始终显示：选了某个档案后还能改回来');
    const monitor = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
    assert.ok(!/monitorDraft\.profileId\s*=\s*this\.(view\.)?currentProfileId/.test(monitor), '没有别处再把它默认成当前档案');
});

test('分 P 标题模板：设置后能正常渲染，{n} 是第几个视频', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-parttitle-'));
    const folder = path.join(dir, '主播甲');
    fs.mkdirSync(folder);
    touchVideo(folder, '2023-11-15 20-00-00.flv');
    touchVideo(folder, '2023-11-15 21-00-00.flv');
    const core = makeCore(dir);
    try {
        await core.handle('import', { paths: [folder] });
        const t = tplsOnDate(core, '2023-11-15')[0];
        core.state.profiles[t.profileId].partTitleTemplate = '第{n}段';
        const rendered = core.renderDate(tplKey('2023-11-15', t.profileId));
        assert.deepEqual(rendered.partTitles, ['第1段', '第2段']);
        assert.doesNotThrow(() => core.publicState());
    } finally {
        await cleanup(core, dir);
    }
});

test('清空 / 移除：按模板操作，正在上传的模板保留', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-clear-'));
    const base = path.join(dir, '录播');
    for (const name of ['主播甲', '主播乙']) fs.mkdirSync(path.join(base, name), { recursive: true });
    touchVideo(path.join(base, '主播甲'), '2023-11-15 20-00-00.flv');
    touchVideo(path.join(base, '主播乙'), '2023-11-15 20-30-00.flv');
    const core = makeCore(dir);
    try {
        await core.handle('import', { paths: [base] });
        const jia = tplOf(core, '2023-11-15', '主播甲');
        const yi = tplOf(core, '2023-11-15', '主播乙');
        await core.handle('template:remove', { key: tplKey('2023-11-15', jia.profileId) });
        assert.deepEqual(profileNames(core, '2023-11-15'), ['主播乙']);
        assert.equal(Object.keys(core.state.videos).length, 1);
        core.state.templates[tplKey('2023-11-15', yi.profileId)].upload = { id: 'x', state: 'queued', error: null, startedAt: 0, finishedAt: null, results: [], bvc: [], current: null, onlyIds: null };
        await assert.rejects(core.handle('template:remove', { key: tplKey('2023-11-15', yi.profileId) }), /正在上传/);
        const r = await core.handle('templates:removeAll');
        assert.equal(r.removed, 0);
        assert.deepEqual(r.skipped, ['2023-11-15（主播乙）']);
        assert.equal(Object.keys(core.state.templates).length, 1);
        core.state.templates[tplKey('2023-11-15', yi.profileId)].upload = null;
        const r2 = await core.handle('templates:removeAll');
        assert.equal(r2.removed, 1);
        assert.equal(Object.keys(core.state.templates).length, 0);
        assert.equal(Object.keys(core.state.videos).length, 0);
    } finally {
        await cleanup(core, dir);
    }
});

test('移除：删完某主播的所有条目后自动删掉该档案，但至少留一个档案', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-streamers-prune-'));
    const base = path.join(dir, '录播');
    for (const name of ['主播甲', '主播乙']) fs.mkdirSync(path.join(base, name), { recursive: true });
    touchVideo(path.join(base, '主播甲'), '2023-11-15 20-00-00.flv');
    touchVideo(path.join(base, '主播甲'), '2023-11-16 20-00-00.flv');
    touchVideo(path.join(base, '主播乙'), '2023-11-15 21-00-00.flv');
    const core = makeCore(dir);
    try {
        await core.handle('import', { paths: [base] });
        const jia = tplOf(core, '2023-11-15', '主播甲');
        const jiaId = jia.profileId;
        assert.equal(Object.keys(core.state.profiles).length, 2);

        // 还有别的日期在用「主播甲」，档案要保留
        await core.handle('template:remove', { key: tplKey('2023-11-15', jiaId) });
        assert.ok(core.state.profiles[jiaId], '还有条目时档案保留');

        // 删掉「主播甲」最后一个条目：档案跟着删掉
        await core.handle('template:remove', { key: tplKey('2023-11-16', jiaId) });
        assert.equal(core.state.profiles[jiaId], undefined, '没有条目后档案自动删除');
        assert.equal(Object.values(core.state.profiles).filter((p) => p.name === '主播乙').length, 1, '其它主播的档案不受影响');

        // 清空全部后至少保留一个档案
        const yi = tplOf(core, '2023-11-15', '主播乙');
        await core.handle('videos:remove', { ids: yi.videos.slice() });
        assert.equal(Object.keys(core.state.profiles).length, 1, '至少保留一个档案');
    } finally {
        await cleanup(core, dir);
    }
});
