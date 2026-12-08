'use strict';

// 提交稿件（网页接口 add/v3），并把 B 站的返回翻译成人话——尤其是 21588 的 bvc_check。

const fs = require('fs');
const path = require('path');
const { request } = require('./http');
const { cookieHeader, cookieValue, UA_WEB } = require('./auth');

const BVC_CODE = 21588;
const API_BASE = () => process.env.BILI_DAILY_API_BASE || 'https://member.bilibili.com';

const FRIENDLY = {
    [BVC_CODE]: 'B 站转码预检没有通过',
    '-412': '请求被 B 站拦截（账号触发风控）。请先在浏览器打开 member.bilibili.com 的投稿页完成验证，稍后再试。',
    21009: '与已有稿件重复，B 站拒绝了投稿',
    21024: '标题或简介里有 B 站不允许的内容',
};

/** 组装 add/v3 的请求体，字段与 biliup 的 Studio + biliup-app-new 的扩展字段保持一致。 */
function buildStudio(f) {
    const copyright = Number(f.copyright) === 2 ? 2 : 1;
    const studio = {
        copyright,
        source: copyright === 2 ? String(f.source || '') : '',
        tid: Number(f.tid),
        cover: String(f.cover || '').replace(/^https:/, ''),
        title: String(f.title || ''),
        desc_format_id: 0,
        desc: String(f.desc || ''),
        desc_v2: null,
        dynamic: String(f.dynamic || ''),
        subtitle: { open: 0, lan: '' },
        tag: String(f.tag || ''),
        videos: (f.videos || []).map((v) => ({ title: v.title === undefined || v.title === null ? null : String(v.title), filename: v.filename, desc: '' })),
        dtime: f.dtime ? Math.floor(Number(f.dtime)) : null,
        open_subtitle: false,
        interactive: 0,
        mission_id: null,
        dolby: 0,
        lossless_music: 0,
        no_reprint: f.noReprint ? 1 : 0,
        is_only_self: f.isOnlySelf ? 1 : 0,
        charging_pay: f.openElec ? 1 : 0,
        aid: null,
        up_selection_reply: false,
        up_close_reply: !!f.upCloseReply,
        up_close_danmu: !!f.upCloseDanmu,
        watermark: { state: 0 },
        is_360: 0,
        staffs: [],
    };
    if (f.tidV2) studio.human_type2 = Number(f.tidV2);
    return studio;
}

/** 把 bvc_check（{"0": "原因"}，key 是分P序号）整理成数组。 */
function parseBvcCheck(data) {
    if (!data) return [];
    const raw = typeof data === 'string' ? safeJson(data) : data;
    const check = raw && raw.bvc_check;
    if (!check || typeof check !== 'object') return [];
    return Object.keys(check)
        .map((k) => ({ index: Number(k), reason: String(check[k]) }))
        .filter((c) => Number.isInteger(c.index))
        .sort((a, b) => a.index - b.index);
}

function safeJson(s) {
    try {
        return JSON.parse(s);
    } catch {
        return null;
    }
}

/**
 * 提交稿件。
 * @returns {Promise<{ok:boolean, aid?:number, bvid?:string, code:number, message:string, bvcCheck:Array}>}
 */
async function submit({ login, proxy, studio, fetchImpl }) {
    const csrf = cookieValue(login, 'bili_jct');
    if (!csrf) throw new Error('登录信息里没有 bili_jct，无法提交稿件，请重新登录');
    const doRequest = fetchImpl || request;
    const res = await doRequest(`${API_BASE()}/x/vu/web/add/v3?t=${Date.now()}&csrf=${encodeURIComponent(csrf)}`, {
        method: 'POST',
        headers: {
            'User-Agent': UA_WEB,
            Referer: 'https://member.bilibili.com/platform/upload/video/frame',
            Origin: 'https://member.bilibili.com',
            Accept: 'application/json, text/plain, */*',
            'Content-Type': 'application/json',
            Cookie: cookieHeader(login),
        },
        body: JSON.stringify(studio),
        proxy,
        timeout: 90000,
    });
    let j;
    try {
        j = res.json();
    } catch {
        return { ok: false, code: res.status, message: `B 站返回了无法解析的内容（HTTP ${res.status}）`, bvcCheck: [] };
    }
    const code = Number(j.code);
    if (code === 0 && j.data) {
        return { ok: true, code: 0, message: '投稿成功', aid: j.data.aid, bvid: j.data.bvid, bvcCheck: [] };
    }
    const bvcCheck = code === BVC_CODE ? parseBvcCheck(j.data) : [];
    return { ok: false, code, message: j.message || FRIENDLY[code] || `投稿失败（${code}）`, bvcCheck };
}

const FALLBACK_ZONES = [
    // 动画
    { id: 1, name: '动画', path: '动画' },
    { id: 24, name: 'MAD·AMV', path: '动画 / MAD·AMV' },
    { id: 47, name: '短片·手书', path: '动画 / 短片·手书' },
    { id: 257, name: '配音', path: '动画 / 配音' },
    { id: 210, name: '手办·模玩', path: '动画 / 手办·模玩' },
    { id: 86, name: '特摄', path: '动画 / 特摄' },
    { id: 253, name: '动漫杂谈', path: '动画 / 动漫杂谈' },
    { id: 27, name: '综合', path: '动画 / 综合' },
    // 番剧
    { id: 13, name: '番剧', path: '番剧' },
    { id: 51, name: '资讯', path: '番剧 / 资讯' },
    { id: 152, name: '官方延伸', path: '番剧 / 官方延伸' },
    { id: 32, name: '完结动画', path: '番剧 / 完结动画' },
    { id: 33, name: '连载动画', path: '番剧 / 连载动画' },
    // 国创
    { id: 167, name: '国创', path: '国创' },
    { id: 153, name: '国产动画', path: '国创 / 国产动画' },
    { id: 168, name: '国产原创相关', path: '国创 / 国产原创相关' },
    { id: 169, name: '布袋戏', path: '国创 / 布袋戏' },
    { id: 170, name: '资讯', path: '国创 / 资讯' },
    { id: 195, name: '动态漫·广播剧', path: '国创 / 动态漫·广播剧' },
    // 音乐
    { id: 3, name: '音乐', path: '音乐' },
    { id: 28, name: '原创音乐', path: '音乐 / 原创音乐' },
    { id: 31, name: '翻唱', path: '音乐 / 翻唱' },
    { id: 30, name: 'VOCALOID·UTAU', path: '音乐 / VOCALOID·UTAU' },
    { id: 59, name: '演奏', path: '音乐 / 演奏' },
    { id: 193, name: 'MV', path: '音乐 / MV' },
    { id: 29, name: '音乐现场', path: '音乐 / 音乐现场' },
    { id: 130, name: '音乐综合', path: '音乐 / 音乐综合' },
    { id: 243, name: '乐评盘点', path: '音乐 / 乐评盘点' },
    { id: 244, name: '音乐教学', path: '音乐 / 音乐教学' },
    { id: 194, name: '电音', path: '音乐 / 电音' },
    // 舞蹈
    { id: 129, name: '舞蹈', path: '舞蹈' },
    { id: 20, name: '宅舞', path: '舞蹈 / 宅舞' },
    { id: 154, name: '舞蹈综合', path: '舞蹈 / 舞蹈综合' },
    { id: 156, name: '舞蹈教程', path: '舞蹈 / 舞蹈教程' },
    { id: 198, name: '街舞', path: '舞蹈 / 街舞' },
    { id: 199, name: '明星舞蹈', path: '舞蹈 / 明星舞蹈' },
    { id: 200, name: '国风舞蹈', path: '舞蹈 / 国风舞蹈' },
    { id: 255, name: '手势·网红舞', path: '舞蹈 / 手势·网红舞' },
    // 游戏
    { id: 4, name: '游戏', path: '游戏' },
    { id: 17, name: '单机游戏', path: '游戏 / 单机游戏' },
    { id: 171, name: '电子竞技', path: '游戏 / 电子竞技' },
    { id: 172, name: '手机游戏', path: '游戏 / 手机游戏' },
    { id: 65, name: '网络游戏', path: '游戏 / 网络游戏' },
    { id: 173, name: '桌游棋牌', path: '游戏 / 桌游棋牌' },
    { id: 121, name: 'GMV', path: '游戏 / GMV' },
    { id: 136, name: '音游', path: '游戏 / 音游' },
    { id: 19, name: 'Mugen', path: '游戏 / Mugen' },
    // 知识
    { id: 36, name: '知识', path: '知识' },
    { id: 201, name: '科学科普', path: '知识 / 科学科普' },
    { id: 228, name: '人文历史', path: '知识 / 人文历史' },
    { id: 207, name: '财经商业', path: '知识 / 财经商业' },
    { id: 208, name: '校园学习', path: '知识 / 校园学习' },
    { id: 209, name: '职业职场', path: '知识 / 职业职场' },
    { id: 229, name: '设计·创意', path: '知识 / 设计·创意' },
    { id: 122, name: '野生技术协会', path: '知识 / 野生技术协会' },
    { id: 124, name: '社科·法律·心理', path: '知识 / 社科·法律·心理' },
    // 科技
    { id: 188, name: '科技', path: '科技' },
    { id: 230, name: '软件应用', path: '科技 / 软件应用' },
    { id: 231, name: '计算机技术', path: '科技 / 计算机技术' },
    { id: 95, name: '数码', path: '科技 / 数码' },
    { id: 233, name: '极客DIY', path: '科技 / 极客DIY' },
    // 运动
    { id: 234, name: '运动', path: '运动' },
    { id: 235, name: '篮球', path: '运动 / 篮球' },
    { id: 249, name: '足球', path: '运动 / 足球' },
    { id: 164, name: '健身', path: '运动 / 健身' },
    { id: 236, name: '竞技体育', path: '运动 / 竞技体育' },
    { id: 238, name: '运动综合', path: '运动 / 运动综合' },
    // 汽车
    { id: 223, name: '汽车', path: '汽车' },
    { id: 258, name: '汽车知识科普', path: '汽车 / 汽车知识科普' },
    { id: 245, name: '赛车', path: '汽车 / 赛车' },
    { id: 246, name: '改装玩车', path: '汽车 / 改装玩车' },
    { id: 247, name: '新能源车', path: '汽车 / 新能源车' },
    { id: 248, name: '房车', path: '汽车 / 房车' },
    { id: 240, name: '摩托车', path: '汽车 / 摩托车' },
    { id: 227, name: '购车攻略', path: '汽车 / 购车攻略' },
    { id: 176, name: '汽车生活', path: '汽车 / 汽车生活' },
    // 生活
    { id: 160, name: '生活', path: '生活' },
    { id: 138, name: '搞笑', path: '生活 / 搞笑' },
    { id: 250, name: '出行', path: '生活 / 出行' },
    { id: 251, name: '三农', path: '生活 / 三农' },
    { id: 239, name: '家居房产', path: '生活 / 家居房产' },
    { id: 161, name: '手工', path: '生活 / 手工' },
    { id: 162, name: '绘画', path: '生活 / 绘画' },
    { id: 21, name: '日常', path: '生活 / 日常' },
    { id: 254, name: '亲子', path: '生活 / 亲子' },
    // 美食
    { id: 211, name: '美食', path: '美食' },
    { id: 76, name: '美食制作', path: '美食 / 美食制作' },
    { id: 212, name: '美食侦探', path: '美食 / 美食侦探' },
    { id: 213, name: '美食测评', path: '美食 / 美食测评' },
    { id: 214, name: '田园美食', path: '美食 / 田园美食' },
    { id: 215, name: '美食记录', path: '美食 / 美食记录' },
    // 动物圈
    { id: 217, name: '动物圈', path: '动物圈' },
    { id: 218, name: '喵星人', path: '动物圈 / 喵星人' },
    { id: 219, name: '汪星人', path: '动物圈 / 汪星人' },
    { id: 220, name: '动物二创', path: '动物圈 / 动物二创' },
    { id: 221, name: '野生动物', path: '动物圈 / 野生动物' },
    { id: 222, name: '小宠异宠', path: '动物圈 / 小宠异宠' },
    { id: 75, name: '动物综合', path: '动物圈 / 动物综合' },
    // 鬼畜
    { id: 119, name: '鬼畜', path: '鬼畜' },
    { id: 22, name: '鬼畜调教', path: '鬼畜 / 鬼畜调教' },
    { id: 26, name: '音MAD', path: '鬼畜 / 音MAD' },
    { id: 126, name: '人力VOCALOID', path: '鬼畜 / 人力VOCALOID' },
    { id: 216, name: '鬼畜剧场', path: '鬼畜 / 鬼畜剧场' },
    { id: 127, name: '教程演示', path: '鬼畜 / 教程演示' },
    // 时尚
    { id: 155, name: '时尚', path: '时尚' },
    { id: 157, name: '美妆护肤', path: '时尚 / 美妆护肤' },
    { id: 252, name: '仿妆cos', path: '时尚 / 仿妆cos' },
    { id: 158, name: '穿搭', path: '时尚 / 穿搭' },
    { id: 159, name: '时尚潮流', path: '时尚 / 时尚潮流' },
    // 资讯
    { id: 202, name: '资讯', path: '资讯' },
    { id: 203, name: '热点', path: '资讯 / 热点' },
    { id: 204, name: '环球', path: '资讯 / 环球' },
    { id: 205, name: '社会', path: '资讯 / 社会' },
    { id: 206, name: '综合', path: '资讯 / 综合' },
    // 娱乐
    { id: 5, name: '娱乐', path: '娱乐' },
    { id: 71, name: '综艺', path: '娱乐 / 综艺' },
    { id: 241, name: '娱乐杂谈', path: '娱乐 / 娱乐杂谈' },
    { id: 242, name: '粉丝创作', path: '娱乐 / 粉丝创作' },
    { id: 137, name: '明星综合', path: '娱乐 / 明星综合' },
    // 影视
    { id: 181, name: '影视', path: '影视' },
    { id: 182, name: '影视杂谈', path: '影视 / 影视杂谈' },
    { id: 183, name: '影视剪辑', path: '影视 / 影视剪辑' },
    { id: 85, name: '小剧场', path: '影视 / 小剧场' },
    { id: 184, name: '预告·资讯', path: '影视 / 预告·资讯' },
    { id: 256, name: '短片', path: '影视 / 短片' },
    // 纪录片
    { id: 177, name: '纪录片', path: '纪录片' },
    { id: 37, name: '人文·历史', path: '纪录片 / 人文·历史' },
    { id: 178, name: '科学·探索·自然', path: '纪录片 / 科学·探索·自然' },
    { id: 179, name: '军事', path: '纪录片 / 军事' },
    { id: 180, name: '社会·美食·旅行', path: '纪录片 / 社会·美食·旅行' },
    // 电影
    { id: 23, name: '电影', path: '电影' },
    { id: 147, name: '华语电影', path: '电影 / 华语电影' },
    { id: 145, name: '欧美电影', path: '电影 / 欧美电影' },
    { id: 146, name: '日本电影', path: '电影 / 日本电影' },
    { id: 83, name: '其他国家', path: '电影 / 其他国家' },
    // 电视剧
    { id: 11, name: '电视剧', path: '电视剧' },
    { id: 185, name: '国产剧', path: '电视剧 / 国产剧' },
    { id: 187, name: '海外剧', path: '电视剧 / 海外剧' },
];

function flattenZones(nodes, prefix, out) {
    for (const n of nodes || []) {
        const p = prefix ? `${prefix} / ${n.name}` : n.name;
        if (Array.isArray(n.children) && n.children.length) flattenZones(n.children, p, out);
        else if (n.id) out.push({ id: n.id, name: n.name, path: p });
    }
}

/** 投稿分区列表：登录后从 B 站拉取，失败时用内置的常用分区。 */
async function fetchZones({ login, proxy }) {
    try {
        const res = await request(`${API_BASE()}/x/vupre/web/archive/pre`, {
            headers: { 'User-Agent': UA_WEB, Referer: 'https://member.bilibili.com/', Accept: 'application/json', Cookie: cookieHeader(login) },
            proxy,
        });
        const j = res.json();
        const out = [];
        const list = j && j.data && (j.data.type_list || j.data.typing_list);
        if (Array.isArray(list)) flattenZones(list, '', out);
        if (!out.length && Array.isArray(j && j.data && j.data.typing)) {
            for (const t of j.data.typing) if (t.id) out.push({ id: t.id, name: t.name, path: t.name });
        }
        if (out.length) return { zones: out, source: 'bilibili' };
    } catch {
        /* 用内置列表 */
    }
    return { zones: FALLBACK_ZONES, source: 'fallback' };
}

/** 上传封面图，返回封面 URL。 */
async function uploadCover({ login, proxy, filePath }) {
    const csrf = cookieValue(login, 'bili_jct');
    const ext = path.extname(filePath).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    const data = `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`;
    const res = await request(`${API_BASE()}/x/vu/web/cover/up`, {
        method: 'POST',
        headers: {
            'User-Agent': UA_WEB,
            Referer: 'https://member.bilibili.com/platform/upload/video/frame',
            Origin: 'https://member.bilibili.com',
            'Content-Type': 'application/x-www-form-urlencoded',
            Cookie: cookieHeader(login),
        },
        body: `cover=${encodeURIComponent(data)}&csrf=${encodeURIComponent(csrf || '')}`,
        proxy,
        timeout: 60000,
    });
    const j = res.json();
    if (j.code !== 0 || !j.data || !j.data.url) throw new Error(j.message || '封面上传失败');
    return j.data.url;
}

module.exports = { buildStudio, submit, parseBvcCheck, fetchZones, uploadCover, FALLBACK_ZONES, FRIENDLY, BVC_CODE };
