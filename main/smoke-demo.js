'use strict';

// 仅供文档截图使用：往内存中的 core.state 注入一组演示数据，并通知界面刷新。
// 绝不写真实 state.json —— 只在 --smoke-test --smoke-demo 时加载。

const { defaultProfile, tplKey } = require('./core');

function injectDemoState(core) {
    const state = core.state;
    const profile = defaultProfile('斗鱼-七哥张琪格');
    profile.id = 'demo-profile';
    profile.tid = 21; // 生活 / 日常（当前全量分区表里的真实 tid）
    // 同一天（12-07）的另一个主播：各自的模板、分开列表
    const profile2 = defaultProfile('虎牙-伊娃月evayue');
    profile2.id = 'demo-profile-2';
    state.profiles = { [profile.id]: profile, [profile2.id]: profile2 };
    state.profileOrder = [profile.id, profile2.id];
    state.currentProfileId = profile.id;
    // 演示账号（仅截图用，假 UID、无任何真实凭证）
    state.account = { uid: 10000001, uname: '演示账号·大号', face: '', level: 6, vip: true };

    const mk = (owner, name, date, mmss, dateSource, check) => {
        const id = `demo-${date}-${mmss}`;
        const [m, s] = mmss.split(':').map(Number);
        const sec = (m * 60 + s) * 60; // 当天第几秒
        return {
            id,
            path: `E:\\录播软件\\${owner.name}\\${name}`,
            profileId: owner.id,
            name,
            size: 268435456,
            mtimeMs: Date.now() - 86400000,
            date,
            timeOfDay: sec,
            dateSource,
            sortKey: sec,
            addedAt: Date.now(),
            check,
            checkState: check ? 'done' : 'none',
            originalCheck: null,
            fixedPath: null,
            fix: null,
            fixing: null,
            upload: null,
            bvcIssue: null,
            history: null,
            watched: false,
        };
    };

    const okCheck = (durMs) => ({
        ok: true,
        level: 'ok',
        summary: '时间戳正常，可以上传',
        stats: { durationMs: durMs, video: { width: 1920, height: 1080, codec: 'h264' }, audio: { codec: 'aac' } },
        issues: [],
    });
    const badCheck = (durMs) => ({
        ok: false,
        level: 'error',
        summary: '检测到 1 处时间戳跳变',
        stats: { durationMs: durMs, video: { width: 1920, height: 1080, codec: 'h264' }, audio: { codec: 'aac' } },
        issues: [{
            code: 'TS_BACKWARD',
            severity: 'error',
            fixable: true,
            message: '视频时间戳有 1 处回退（越往后时间反而变小），B 站会判定为“时间戳跳变”。',
            detail: '文件内部 DTS 非单调递增',
            samples: [{ timeMs: 92300, timeText: '01:32 · 回退 1.2 秒', amountMs: 1200 }],
        }],
    });

    const v1 = mk(profile, '斗鱼-七哥张琪格-2026-12-07 [19-30-00] 直播录像.flv', '2026-12-07', '19:30', 'filename', okCheck(7200000));
    const v2 = mk(profile, '斗鱼-七哥张琪格-2026-12-07 [21-00-00] 直播录像.flv', '2026-12-07', '21:00', 'filename', badCheck(5400000));
    const v3 = mk(profile, '斗鱼-七哥张琪格-2026-12-06 [20-00-00] 直播录像.flv', '2026-12-06', '20:00', 'filename', okCheck(8100000));
    const v4 = mk(profile2, '虎牙-伊娃月evayue-2026-12-07 [20-00-00] 直播录像.flv', '2026-12-07', '20:00', 'filename', okCheck(5400000));

    state.videos = { [v1.id]: v1, [v2.id]: v2, [v3.id]: v3, [v4.id]: v4 };
    // 一个主播一天一个模板：键 = 日期@档案
    const tpl = (owner, date, videos) => ({ date, profileId: owner.id, overrides: null, videos, upload: null, createdAt: Date.now() });
    state.templates = {
        [tplKey('2026-12-07', profile.id)]: tpl(profile, '2026-12-07', [v1.id, v2.id]),
        [tplKey('2026-12-07', profile2.id)]: tpl(profile2, '2026-12-07', [v4.id]),
        [tplKey('2026-12-06', profile.id)]: tpl(profile, '2026-12-06', [v3.id]),
    };
    state.history = {};
    // 账号管理弹窗演示：纯展示用，不含任何真实凭证
    if (core.accountsMeta) {
        core.accountsMeta = {
            accounts: {
                '10000001': { uid: 10000001, uname: '演示账号·大号', face: '', level: 6, vip: true },
                '10000002': { uid: 10000002, uname: '演示账号·小号', face: '', level: 4, vip: false },
            },
            activeUid: '10000001',
        };
    }
    if (core.emitState) core.emitState();
    return { profiles: 2, videos: 4, templates: 3 };
}

module.exports = { injectDemoState };
