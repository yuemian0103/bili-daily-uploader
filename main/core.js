'use strict';

// 应用核心：状态管理、按日期分组、检测/修复/上传队列。不依赖 Electron，可被 IPC 或本地 WebSocket 调用。

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const dateparse = require('../shared/dateparse');
const template = require('../shared/template');
const ffutil = require('./media/ffmpeg');
const { isVideoFile } = require('./media/probe');
const pipeline = require('./media/check');
const { fmtDuration } = require('./media/analyze');
const auth = require('./bilibili/auth');
const uploadLib = require('./bilibili/upload');
const submitLib = require('./bilibili/submit');
const { FolderMonitor } = require('./monitor');

const DEFAULT_SETTINGS = {
    jumpMs: 500,
    dayBoundaryHour: 0,
    concurrency: 3,
    encoder: 'auto',
    quality: 'balanced',
    line: 'auto',
    ffmpegDir: '',
    outputDir: '',
    autoCheckOnAdd: true,
    autoAll: false,
    autoFixOnAdd: false,
    autoUploadOnDone: false,
    // 新建主播档案时默认“仅自己可见”（只影响以后新建的档案，已有档案不受影响）
    newProfileOnlySelf: 0,
    proxy: '',
};

const RATE_LIMIT_WAITS = [60, 180, 600];
/** 上传进度多久告诉界面一次（毫秒）。界面每收到一次都要重绘整个视频列表，所以不用每 1 MB 都报。 */
const UPLOAD_PROGRESS_INTERVAL_MS = 250;

function uid() {
    return crypto.randomBytes(6).toString('hex');
}

function hashId(s) {
    return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
}

function naturalCompare(a, b) {
    return String(a).localeCompare(String(b), 'zh-Hans-CN-u-kn', { numeric: true, sensitivity: 'base' });
}

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 状态文件的格式版本：1 = 模板只按日期分组；2 = 一个主播一天一个模板。 */
const STATE_VERSION = 2;

/** 模板的键：一个主播的一天就是一个模板（“日期@主播档案 id”）。同一天有多个主播时各自一个模板、各自投稿。 */
function tplKey(date, profileId) {
    return `${date}@${profileId || ''}`;
}

/** 模板正在上传或排着队（这时不能改动它的视频和主播档案）。 */
function isUploading(t) {
    return !!(t && t.upload && ['running', 'queued'].includes(t.upload.state));
}

/** 视频所在文件夹的名字（导入时主播档案就是按它识别的）。 */
function folderNameOf(file) {
    try {
        return file ? path.basename(path.dirname(file)) : '';
    } catch {
        return '';
    }
}

function todayYmd() {
    return new Date().toLocaleDateString('sv-SE');
}

/** 文件名里不允许出现的字符换成下划线（前缀渲染后、拼进文件名前调用）。 */
function sanitizeFileName(s) {
    return String(s).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
}

/** 在 dir 下找一个不冲突的目标路径：被占用时追加 (2)、(3)… */
function nextFreePath(dir, name) {
    let target = path.join(dir, name);
    if (!fs.existsSync(target)) return target;
    const ext = path.extname(name);
    const base = name.slice(0, name.length - ext.length);
    for (let i = 2; i < 1000; i++) {
        target = path.join(dir, `${base}(${i})${ext}`);
        if (!fs.existsSync(target)) return target;
    }
    throw new Error('目标位置已经有太多同名文件');
}

function defaultProfile(name, settings) {
    return {
        id: uid(),
        name: name || '新主播',
        room: '',
        titleTemplate: '【{streamer}】{date} 直播录像',
        separateTitleTemplate: '【{streamer}】{date} 直播录像 {n}/{total}',
        descTemplate: '{streamer} {date_cn}（{weekday}）直播录像\n\n{parts}',
        tagsTemplate: '{streamer},直播录像',
        dynamicTemplate: '',
        partTitleTemplate: '',
        topicTitle: '',
        tid: 21,
        copyright: 1,
        source: '',
        cover: '',
        mode: 'multi',
        noReprint: 0,
        isOnlySelf: settings && settings.newProfileOnlySelf ? 1 : 0,
        openElec: 0,
        upCloseReply: 0,
        upCloseDanmu: 0,
        scheduleHours: 0,
    };
}

function defaultState() {
    return { version: STATE_VERSION, settings: { ...DEFAULT_SETTINGS }, profiles: {}, profileOrder: [], currentProfileId: null, account: null, videos: {}, templates: {}, history: {} };
}

class Core extends EventEmitter {
    /**
     * @param {object} opts
     * @param {string} opts.dataDir 状态文件目录
     * @param {{load:Function,save:Function,clear:Function}} opts.credentials 登录信息存取
     * @param {Function} [opts.qrToDataUrl] (url) => Promise<string> 二维码图片
     */
    constructor(opts) {
        super();
        this.opts = opts;
        this.dataDir = opts.dataDir;
        this.credentials = opts.credentials;
        this.qrToDataUrl = opts.qrToDataUrl;
        this.logs = [];
        this.stateFile = path.join(opts.dataDir, 'state.json');
        this.state = this.loadState() || defaultState();
        this.state.settings = Object.assign({}, DEFAULT_SETTINGS, this.state.settings || {});
        // 上次退出时被打断的检测 / 修复 / 上传先恢复成待处理，再把旧版本的数据升级成当前格式（升级会立刻保存一次）
        this.resume = this.recoverInterrupted();
        this.upgradeState();
        this.login = this.credentials.load();
        // 多账号仓库：{ accounts: { uid: { account, uid } }, activeUid }（内存缓存，凭证本体在 credentials 里）
        this.accountsMeta = this.loadAccountsMeta();
        this.checkQueue = [];
        this.checkAbort = null;
        this.checkActive = null;
        this.fixJobs = new Map();
        this.uploadQueue = [];
        this.uploadAbort = null;
        this.uploadActive = null;
        this.qrSession = null;
        this._stateTimer = null;
        this._zones = null;
        this.monitor = new FolderMonitor(this);
    }

    // ------------------------------------------------------------ 基础设施 ------------------------------------------------------------
    log(level, msg) {
        const line = { at: Date.now(), level, msg };
        this.logs.push(line);
        if (this.logs.length > 600) this.logs.splice(0, this.logs.length - 600);
        this.emit('event', { type: 'log', entry: line });
        this.appendLogFile(line);
    }

    /** 日志同时写到数据目录的“日志.log”（超过 5 MB 换成 日志.old.log），方便出问题时回看。 */
    appendLogFile(line) {
        try {
            if (!this.logFile) this.logFile = path.join(this.dataDir, '日志.log');
            try {
                if (fs.statSync(this.logFile).size > 5 * 1024 * 1024) fs.renameSync(this.logFile, this.logFile.replace(/\.log$/, '.old.log'));
            } catch {
                /* 日志文件还没创建 */
            }
            // 数据目录可能还没建（第一条日志早于第一次保存状态时）
            if (!fs.existsSync(this.dataDir)) fs.mkdirSync(this.dataDir, { recursive: true });
            const t = new Date(line.at);
            fs.appendFileSync(this.logFile, `[${t.toLocaleString('zh-CN', { hour12: false })}] [${line.level}] ${line.msg}\n`);
        } catch {
            /* 写不了日志文件不影响正常功能 */
        }
    }

    emitState() {
        if (this._stateTimer) return;
        this._stateTimer = setTimeout(() => {
            this._stateTimer = null;
            this.save();
            // 推给界面的是 publicState（带 keys / runtime / summary），和 state:get 保持一致
            this.emit('event', { type: 'state', state: this.publicState() });
        }, 60);
    }

    save() {
        try {
            fs.mkdirSync(this.dataDir, { recursive: true });
            const tmp = `${this.stateFile}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(this.state));
            fs.renameSync(tmp, this.stateFile);
        } catch (e) {
            this.log('error', `保存状态失败：${e.message}`);
        }
    }

    loadState() {
        try {
            const s = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
            if (!s || typeof s !== 'object' || !s.settings) return null;
            return s;
        } catch {
            return null;
        }
    }

    /** 把旧版本的状态升级到当前格式（改完立刻保存，旧文件留一份备份）。 */
    upgradeState() {
        const s = this.state;
        const from = Number.isFinite(s.version) ? s.version : 1;
        if (from >= STATE_VERSION) return false;
        if (from === 1) {
            // 升级前先留一份旧数据，万一想退回旧版本还能用
            const backup = `${this.stateFile}.v1.bak`;
            try {
                if (fs.existsSync(this.stateFile) && !fs.existsSync(backup)) fs.copyFileSync(this.stateFile, backup);
            } catch {
                /* 备份失败不影响升级 */
            }
            const split = this.migrateV1();
            // 旧版界面保存监控设置时，会把“新视频归到哪个主播档案”默认成当时选中的档案，可旧版导入时并不使用它
            // （一律按文件夹名 / 文件名识别主播）。这一项现在会真正生效，不复位的话监控加进来的录像会全部归到那一个主播。
            const monitorReset = !!(s.monitorSettings && s.monitorSettings.profileId);
            if (monitorReset) s.monitorSettings.profileId = null;
            s.version = STATE_VERSION;
            this.save();
            this.log('info', `旧版本的数据已升级：现在一个主播一天一个模板${split ? `，并把 ${split} 个日期里不同主播的录像拆开了（按文件名里的主播名或所在文件夹名）` : ''}${monitorReset ? '；文件夹监控里的“新视频归到哪个主播档案”已改回“自动识别”（旧版本里这一项本来就不起作用）' : ''}。旧数据备份在 state.json.v1.bak`);
            return true;
        }
        return false;
    }

    /** v1 → v2：v1 的模板只按日期分组，多个主播同一天的录像会并在同一个模板里、投稿时合成一个稿件。
     * 这里按每个视频自己的主播把并在一起的录像拆开，规则和导入时一样：文件名里的主播名 → 所在文件夹名。
     * 某一天的档案不是从它自己的任何一个视频得来的，说明是用户手动选的：这一天整体保留，不替用户改主意。 */
    migrateV1() {
        const s = this.state;
        const profiles = s.profiles || {};
        const order = (Array.isArray(s.profileOrder) && s.profileOrder.length ? s.profileOrder : Object.keys(profiles)).filter((id) => profiles[id]);
        const byName = (name) => Object.values(profiles).find((p) => p && p.name === name) || null;
        const out = {};
        let split = 0;
        for (const [oldKey, t] of Object.entries(s.templates || {})) {
            if (!t) continue;
            const date = YMD_RE.test(String(t.date || '')) ? t.date : YMD_RE.test(oldKey) ? oldKey : '';
            if (!date) continue;
            const ownId = t.profileId && profiles[t.profileId] ? t.profileId : order[0] || null;
            const videos = (Array.isArray(t.videos) ? t.videos : []).map((id) => s.videos && s.videos[id]).filter(Boolean);
            const picked = videos.map((v) => {
                if (v.profileId && profiles[v.profileId]) return v.profileId;
                const name = dateparse.guessStreamerFromFileName(v.name) || folderNameOf(v.path);
                const p = name ? byName(name) : null;
                return p ? p.id : ownId;
            });
            // 这一天的档案得是从它自己的录像得来的（文件名或所在文件夹对得上）才拆；都对不上说明是用户手动选的。
            // 文件夹名不会因为后来批量重命名而变，所以它也要算作“对得上”。
            const fromOwn = videos.some((v) => [dateparse.guessStreamerFromFileName(v.name), folderNameOf(v.path)].some((name) => name && byName(name) && byName(name).id === ownId));
            const forced = !fromOwn;
            const groups = new Map(); // 档案 → 这个档案的视频，保持原来的先后顺序
            videos.forEach((v, i) => {
                const pid = forced ? ownId : picked[i];
                v.profileId = pid;
                if (!groups.has(pid)) groups.set(pid, []);
                groups.get(pid).push(v.id);
            });
            for (const [pid, ids] of groups) {
                const key = tplKey(date, pid);
                const dest = out[key] || { date, profileId: pid, overrides: null, videos: [], upload: null, createdAt: t.createdAt };
                dest.videos.push(...ids);
                // 单日修改的投稿信息和上传记录属于原本那个档案的那一部分
                if (pid === ownId) {
                    dest.overrides = t.overrides || null;
                    dest.upload = t.upload || null;
                }
                out[key] = dest;
            }
            if (groups.size > 1) split++;
        }
        s.templates = out;
        return split;
    }

    /** 上次退出（或被强制结束）时还没做完的检测 / 修复 / 上传。“进行中”的状态靠内存里的队列推进，
     *  重启后没有东西会推进它们，不处理就会一直卡在“检测中 / 上传中”，也没法重新开始。
     *  这里统一改回待处理，并记下被打断的检测和修复，启动后由 resumeInterrupted() 按设置接着做。
     *  上传不自动续传：被中断的那一刻稿件可能已经提交成功，再传一遍会重复投稿，交给用户确认。 */
    recoverInterrupted() {
        const resume = { checks: [], fixes: [], uploads: 0 };
        for (const v of Object.values(this.state.videos || {})) {
            if (!v) continue;
            if (v.checkState === 'checking') {
                v.checkState = 'none';
                resume.checks.push(v.id);
            }
            if (v.fixing) {
                v.fixing = null;
                v.autoFixTried = false;
                resume.fixes.push(v.id);
            }
            if (v.upload) v.upload = null;
        }
        for (const t of Object.values(this.state.templates || {})) {
            if (isUploading(t)) {
                t.upload = { ...t.upload, state: 'failed', error: '软件上次退出时这一天的上传被中断了。请先到 B 站创作中心确认稿件有没有发出去，没有的话再重新上传', current: null, finishedAt: Date.now() };
                resume.uploads++;
            }
        }
        return resume;
    }

    /** 启动后接着做上次被打断的检测和修复（对应的开关打开时才自动继续；上传见 recoverInterrupted）。 */
    resumeInterrupted() {
        const r = this.resume;
        this.resume = null;
        if (!r) return;
        const parts = [];
        if (r.checks.length) parts.push(`${r.checks.length} 个视频没检测完`);
        if (r.fixes.length) parts.push(`${r.fixes.length} 个视频没修复完`);
        if (r.uploads) parts.push(`${r.uploads} 个模板没上传完`);
        if (!parts.length) return;
        this.log('warn', `上次退出时有${parts.join('、')}，已恢复为待处理`);
        if (r.checks.length && this.autoEnabled('autoCheckOnAdd')) this.enqueueCheck({ ids: r.checks });
        if (r.fixes.length && this.autoEnabled('autoFixOnAdd')) {
            for (const id of r.fixes) {
                const t = this.templateOf(this.state.videos[id]);
                if (t) this.maybeAutoFlow(tplKey(t.date, t.profileId));
            }
        }
    }

    /** 对外的状态：在原始状态上补充每个模板的统计与渲染好的投稿信息，界面直接使用。
     *  keys 是模板的排列顺序（日期新的在前，同一天按主播档案的先后），每个模板上带 key。 */
    publicState() {
        const view = structuredClone(this.state);
        view.keys = this.viewKeys();
        for (const key of view.keys) {
            const t = view.templates[key];
            t.key = key;
            let pass = 0;
            let warn = 0;
            let fail = 0;
            let unchecked = 0;
            let fixing = 0;
            let size = 0;
            for (const id of t.videos) {
                const v = view.videos[id];
                if (!v) continue;
                size += v.size;
                if (v.fixing) fixing++;
                if (v.checkState !== 'done' || !v.check) {
                    unchecked++;
                    continue;
                }
                if (!v.check.ok) fail++;
                else if (v.check.level === 'warn') warn++;
                else pass++;
            }
            t.summary = { total: t.videos.length, pass, warn, fail, unchecked, fixing, size };
            t.rendered = this.renderDate(key);
            if (t.upload) t.upload.active = !!(this.uploadActive && this.uploadActive.key === key && t.upload.state === 'running');
        }
        view.runtime = {
            checkActive: this.checkActive ? this.checkActive.id : null,
            checkQueued: this.checkQueue.length,
            uploadQueue: this.uploadQueue.slice(),
            uploadActive: this.uploadActive ? this.uploadActive.key : null,
            hasLogin: !!this.login,
            accounts: Object.values(this.accountsMeta.accounts),
            activeUid: this.accountsMeta.activeUid,
            monitor: this.monitor ? this.monitor.status() : null,
        };
        return view;
    }

    emitProgress(p) {
        this.emit('event', { type: 'progress', ...p });
    }

    touchVideo(id, patch) {
        const v = this.state.videos[id];
        if (!v) return;
        Object.assign(v, patch);
        this.emitState();
    }

    tools() {
        const located = ffutil.locate(this.state.settings.ffmpegDir);
        return { ffmpeg: located.ffmpeg, ffprobe: located.ffprobe, ...located };
    }

    // ------------------------------------------------------------ 入口 ------------------------------------------------------------
    async handle(method, params = {}) {
        const fn = this.methods[method];
        if (!fn) throw new Error(`未知的方法：${method}`);
        return fn.call(this, params);
    }

    // ------------------------------------------------------------ 主播档案 ------------------------------------------------------------
    getProfile(id) {
        const pid = id || this.state.currentProfileId;
        return (pid && this.state.profiles[pid]) || null;
    }

    ensureProfile(name) {
        let p = this.getProfile();
        if (p) {
            // 第一个档案还是默认名时，用导入的文件夹名给它命名
            if (name && p.name === '新主播') {
                p.name = name;
                this.emitState();
            }
            return p;
        }
        p = defaultProfile(name, this.state.settings);
        this.state.profiles[p.id] = p;
        this.state.profileOrder.push(p.id);
        this.state.currentProfileId = p.id;
        this.emitState();
        return p;
    }

    // ------------------------------------------------------------ 导入与分组 ------------------------------------------------------------
    collectFiles(paths) {
        const out = [];
        const walk = (p, trail, depth) => {
            let st;
            try {
                st = fs.statSync(p);
            } catch {
                return;
            }
            if (st.isDirectory()) {
                if (depth > 8) return;
                let entries;
                try {
                    entries = fs.readdirSync(p, { withFileTypes: true });
                } catch {
                    return;
                }
                const name = path.basename(p);
                const nextTrail = [name, ...trail].slice(0, 3);
                for (const e of entries) {
                    if (e.name.startsWith('.') || e.name.startsWith('$')) continue;
                    const full = path.join(p, e.name);
                    if (e.isDirectory()) walk(full, nextTrail, depth + 1);
                    else if (e.isFile() && isVideoFile(e.name)) out.push({ file: full, parents: nextTrail });
                }
            } else if (st.isFile() && isVideoFile(p)) {
                const dir = path.dirname(p);
                const parents = [];
                let cur = dir;
                for (let i = 0; i < 3; i++) {
                    const base = path.basename(cur);
                    if (!base) break;
                    parents.push(base);
                    const parent = path.dirname(cur);
                    if (parent === cur) break;
                    cur = parent;
                }
                out.push({ file: p, parents });
            }
        };
        for (const p of paths || []) walk(p, [], 0);
        return out;
    }

    // ------------------------------------------------------------ 模板（一个主播的一天） ------------------------------------------------------------
    profileName(id) {
        return (this.state.profiles[id] || {}).name || '';
    }

    /** 视频所在的模板（视频记着自己的日期和主播档案，两者合起来就是模板的键）。 */
    templateOf(v) {
        return v ? this.state.templates[tplKey(v.date, v.profileId)] || null : null;
    }

    keyOfVideo(v) {
        return tplKey(v.date, v.profileId);
    }

    /** 日志和提示里用的名字：“2023-11-15（邻家白兔Q）”，同一天有多个主播时也分得清。 */
    dayLabel(x) {
        const t = typeof x === 'string' ? this.state.templates[x] : x;
        if (!t) return String(x);
        const name = this.profileName(t.profileId);
        return name ? `${t.date}（${name}）` : t.date;
    }

    /** 模板的排列顺序：日期新的在前；同一天有多个主播时按主播档案的先后。 */
    viewKeys() {
        const order = this.state.profileOrder || [];
        const rank = (t) => {
            const i = order.indexOf(t.profileId);
            return i < 0 ? order.length : i;
        };
        return Object.keys(this.state.templates)
            .filter((k) => this.state.templates[k])
            .sort((a, b) => {
                const ta = this.state.templates[a];
                const tb = this.state.templates[b];
                if (ta.date !== tb.date) return ta.date < tb.date ? 1 : -1;
                const ra = rank(ta);
                const rb = rank(tb);
                if (ra !== rb) return ra - rb;
                return naturalCompare(this.profileName(ta.profileId), this.profileName(tb.profileId));
            });
    }

    /** 把视频放进“date 这天的 profileId 主播”的模板里（没有就新建）。 */
    attachVideo(v, date, profileId) {
        const key = tplKey(date, profileId || this.state.currentProfileId);
        let t = this.state.templates[key];
        if (!t) {
            t = this.state.templates[key] = { date, profileId: profileId || this.state.currentProfileId || null, overrides: null, videos: [], upload: null, createdAt: Date.now() };
        }
        v.date = date;
        v.profileId = t.profileId;
        if (!t.videos.includes(v.id)) t.videos.push(v.id);
        return t;
    }

    /** 把视频从它所在的模板里拿出来；模板空了（而且没在上传）就删掉。 */
    detachVideo(v) {
        const t = this.templateOf(v);
        if (!t) return null;
        t.videos = t.videos.filter((id) => id !== v.id);
        if (!t.videos.length && !isUploading(t)) delete this.state.templates[tplKey(t.date, t.profileId)];
        return t;
    }

    /** 把整个模板改到另一个主播档案下面（键跟着变）。目标主播这一天已经有模板时就并进去：
     *  视频合在一起按时间重排，单日修改的投稿信息以目标那边的为准。 */
    reassignTemplate(t, profileId) {
        profileId = this.state.profiles[profileId] ? profileId : null;
        if (t.profileId === profileId) return false;
        if (isUploading(t)) throw new Error(`${this.dayLabel(t)} 正在上传，请先取消再更换主播档案`);
        const dest = this.state.templates[tplKey(t.date, profileId)] || null;
        if (dest && isUploading(dest)) throw new Error(`${this.dayLabel(dest)} 正在上传，请先取消再并进去`);
        const oldKey = tplKey(t.date, t.profileId);
        delete this.state.templates[oldKey];
        if (dest) {
            for (const id of t.videos) {
                if (!dest.videos.includes(id)) dest.videos.push(id);
            }
            if (!dest.overrides && t.overrides) dest.overrides = t.overrides;
            this.sortDay(tplKey(t.date, profileId));
        } else {
            t.profileId = profileId;
            this.state.templates[tplKey(t.date, profileId)] = t;
        }
        for (const id of t.videos) {
            const v = this.state.videos[id];
            if (v) v.profileId = profileId;
        }
        return true;
    }

    sortDay(key) {
        const t = this.state.templates[key];
        if (!t) return;
        t.videos.sort((a, b) => {
            const va = this.state.videos[a];
            const vb = this.state.videos[b];
            const ka = va.sortKey;
            const kb = vb.sortKey;
            if (ka !== kb) return ka - kb;
            return naturalCompare(va.name, vb.name);
        });
    }

    /** 把一组文件加入状态：解析日期、识别主播、归入对应的模板（一个主播一天一个模板）。返回 { added: [id], keys, days, skipped }。
     * 主播档案的识别：录播软件通常按「主播名/录像文件」建目录，也常把主播名写在文件名里日期的前面。
     * 每个文件按「文件名里的主播名 → 直接父文件夹名」去匹配已有档案（名字相同就复用），匹配不到就自动
     * 新建一个同名档案——一次拖入多个主播的文件夹时各自归档，同一天的录像也各自一个模板，不用手动改。
     * 传入 profileId（文件夹监控里选了“新视频归到哪个主播档案”）时以它为准，不再按名字猜。 */
    addFiles(entries, options = {}) {
        const settings = this.state.settings;
        const fixed = options.profileId && this.state.profiles[options.profileId] ? this.state.profiles[options.profileId] : null;
        const profileCache = new Map(); // 名字 → 档案
        const profileFor = (name) => {
            if (fixed) return fixed;
            if (!name) return this.ensureProfile(options.hint);
            if (profileCache.has(name)) return profileCache.get(name);
            let p = Object.values(this.state.profiles).find((x) => x.name === name);
            if (!p) {
                p = defaultProfile(name, this.state.settings);
                this.state.profiles[p.id] = p;
                this.state.profileOrder.push(p.id);
                if (!this.state.currentProfileId) this.state.currentProfileId = p.id;
            }
            profileCache.set(name, p);
            return p;
        };
        const added = [];
        let skipped = 0;
        const dates = new Set();
        const keys = new Set();
        for (const { file, parents } of entries) {
            let st;
            try {
                st = fs.statSync(file);
            } catch {
                continue;
            }
            if (!(st.size > 0)) continue;
            const id = hashId(path.resolve(file));
            if (this.state.videos[id]) {
                skipped++;
                continue;
            }
            const resolved = dateparse.resolveFileDate({
                fileName: path.basename(file),
                parents,
                stat: st,
                dayBoundaryHour: settings.dayBoundaryHour,
            });
            if (!resolved) continue;
            const birthTod = st.birthtime && st.birthtime instanceof Date && !Number.isNaN(st.birthtime.getTime()) ? dateparse.resolveFileDate({ fileName: 'x', stat: { birthtime: st.birthtime } }) : null;
            const birthSameDay = birthTod && birthTod.date === resolved.date;
            const timeOfDay = dateparse.timeOfSeconds(resolved.time);
            const order = timeOfDay !== null ? timeOfDay : birthSameDay ? dateparse.timeOfSeconds(birthTod.time) : 90000;
            const historyKey = `${st.size}:${path.basename(file)}`;
            const video = {
                id,
                path: file,
                name: path.basename(file),
                size: st.size,
                mtimeMs: Math.round(st.mtimeMs),
                date: resolved.date,
                timeOfDay,
                dateSource: resolved.source,
                sortKey: order,
                addedAt: Date.now(),
                check: null,
                checkState: 'none',
                originalCheck: null,
                fixedPath: null,
                fix: null,
                fixing: null,
                upload: null,
                bvcIssue: null,
                history: this.state.history[historyKey] || null,
                watched: !!options.watched,
            };
            this.state.videos[id] = video;
            // 主播档案：优先从文件名识别（录播软件常把主播名写在日期前，如
            // 「斗鱼-七哥张琪格-2023-04-05 ...」）；文件名里没有主播名（日期打头）
            // 时回退到直接父文件夹名，保持原来按文件夹识别的行为。
            const folderName = parents && parents.length ? parents[0] : options.hint;
            const streamer = dateparse.guessStreamerFromFileName(path.basename(file));
            const t = this.attachVideo(video, resolved.date, profileFor(streamer || folderName).id);
            dates.add(resolved.date);
            keys.add(tplKey(t.date, t.profileId));
            added.push(id);
        }
        const list = this.viewKeys().filter((k) => keys.has(k));
        for (const k of list) this.sortDay(k);
        return { added, keys: list, days: dates.size, skipped };
    }

    import_(params) {
        const { paths } = params;
        if (!Array.isArray(paths) || !paths.length) return { added: 0, keys: [], days: 0, skipped: 0 };
        // 只拖入一个文件夹/文件时，用它的名字作为主播档案名
        let hint;
        if (paths.length === 1) {
            try {
                const st = fs.statSync(paths[0]);
                hint = path.basename(st.isDirectory() ? paths[0] : path.dirname(paths[0]));
            } catch {
                hint = undefined;
            }
        }
        const found = this.collectFiles(paths);
        const r = this.addFiles(found, { hint });
        this.emitState();
        if (this.autoEnabled('autoCheckOnAdd') && r.added.length) this.enqueueCheck({ ids: r.added });
        this.log('info', `导入了 ${r.added.length} 个视频，分成 ${r.days} 天、${r.keys.length} 个模板` + (r.keys.length > r.days ? '（同一天有多个主播）' : '') + (r.skipped ? `，${r.skipped} 个已存在` : ''));
        for (const k of r.keys) this.maybeAutoFlow(k);
        return { added: r.added.length, keys: r.keys, days: r.days, skipped: r.skipped };
    }

    // ------------------------------------------------------------ 全自动流程 ------------------------------------------------------------
    /** 总开关打开时，下面这些单项都视为开启；单项开关用于自定义组合。 */
    autoEnabled(key) {
        const s = this.state.settings || {};
        return !!(s.autoAll || s[key]);
    }

    isAutoFixable(v) {
        if (!v || !v.check || v.check.ok || v.fixing || v.autoFixTried) return false;
        return !(v.check.issues || []).some((i) => i.severity === 'error' && i.fixable === false);
    }

    /** 这个模板里还有视频在检测/修复队列里时，不能提前上传。 */
    templateBusy(key) {
        const t = this.state.templates[key];
        if (!t) return true;
        const ids = new Set(t.videos);
        if (this.checkActive && ids.has(this.checkActive.id)) return true;
        if (this.checkQueue.some((id) => ids.has(id))) return true;
        for (const id of t.videos) {
            const v = this.state.videos[id];
            if (!v || v.fixing || this.fixJobs.has(id) || v.checkState !== 'done' || !v.check) return true;
        }
        return false;
    }

    /** 检测/修复完成后调用：该修的自动修，修好且整个模板就绪的自动上传。key 省略时检查所有模板。 */
    maybeAutoFlow(key) {
        const s = this.state.settings || {};
        if (!s.autoAll && !s.autoFixOnAdd && !s.autoUploadOnDone) return;
        const keys = key ? [key] : this.viewKeys();
        for (const k of keys) {
            const t = this.state.templates[k];
            if (!t || !t.videos.length) continue;

            if (this.autoEnabled('autoFixOnAdd')) {
                let started = false;
                for (const id of t.videos) {
                    const v = this.state.videos[id];
                    if (!this.isAutoFixable(v)) continue;
                    if (this.checkActive && this.checkActive.id === id) continue;
                    if (this.checkQueue.includes(id)) continue;
                    v.autoFixTried = true;
                    this.log('info', `全自动：${v.name} 检测不通过，正在自动修复`);
                    Promise.resolve(this.startFix({ id, method: 'auto' }))
                        .then((r) => {
                            if (r && r.started === false) {
                                v.autoFixTried = false;
                                this.log('warn', `全自动：${v.name} 暂不能自动修复（${r.reason}）`);
                            }
                        })
                        .catch((e) => {
                            v.autoFixTried = false;
                            this.log('error', `全自动：${v.name} 自动修复启动失败：${e.message}`);
                        });
                    started = true;
                    break;
                }
                if (started) continue;
            }

            if (!this.autoEnabled('autoUploadOnDone')) continue;
            if (this.templateBusy(k)) continue;
            if (t.upload && ['running', 'queued', 'done'].includes(t.upload.state)) continue;
            // 文件夹监控会按自己的批次投稿，避免两边重复提交同一个模板
            const mt = this.monitor && this.monitor.status ? this.monitor.status() : null;
            if (mt && (mt.running || mt.waiting) && t.videos.some((id) => this.state.videos[id] && this.state.videos[id].watched)) continue;
            const problem = this.validateForUpload(k, null);
            if (problem) continue;
            if (!this.login) {
                this._autoNoLoginNoticed = this._autoNoLoginNoticed || new Set();
                if (!this._autoNoLoginNoticed.has(k)) {
                    this._autoNoLoginNoticed.add(k);
                    this.log('warn', `${this.dayLabel(t)}：已自动检测到可投稿，但还没有登录 B 站，暂不自动上传`);
                }
                continue;
            }
            if (this._autoNoLoginNoticed) this._autoNoLoginNoticed.delete(k);
            this.log('info', `全自动：${this.dayLabel(t)} 检测/修复通过，正在自动上传`);
            try {
                this.startUpload({ keys: [k] });
            } catch (e) {
                this.log('error', `全自动：${this.dayLabel(t)} 自动上传失败：${e.message}`);
            }
        }
    }

    // ------------------------------------------------------------ 渲染 ------------------------------------------------------------
    videoDuration(v) {
        return v && v.check && v.check.stats && Number.isFinite(v.check.stats.durationMs) ? v.check.stats.durationMs : null;
    }

    fmtHm(sec) {
        if (sec === null || sec === undefined) return null;
        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }

    /** 计算某个模板（一个主播的一天）的投稿信息（标题、简介、标签、分P 等）。
     *  key 是模板的键；传一个没有对应模板的日期时，按“这一天的空模板”渲染（预览档案效果用）。 */
    renderDate(key, profileOverride) {
        const t = this.state.templates[key] || { date: YMD_RE.test(String(key)) ? key : todayYmd(), profileId: this.state.currentProfileId, overrides: null, videos: [] };
        const profile = profileOverride || this.getProfile(t.profileId) || this.ensureProfile();
        const date = t.date;
        const o = t.overrides || {};
        const videos = t.videos.map((id) => this.state.videos[id]).filter(Boolean);
        const durations = videos.map((v) => this.videoDuration(v));
        const totalMs = durations.every((d) => d !== null) ? durations.reduce((a, b) => a + b, 0) : null;
        const first = videos.find((v) => v.timeOfDay !== null);
        const lastStart = [...videos].reverse().find((v) => v.timeOfDay !== null);
        let endSec = null;
        if (lastStart && durations.length && durations[durations.length - 1] !== null) endSec = lastStart.timeOfDay + Math.round(durations[durations.length - 1] / 1000);
        const partLines = videos.map((v, i) => {
            const start = this.fmtHm(v.timeOfDay);
            const dur = durations[i];
            return `P${i + 1}${start ? ` ${start} 开始` : ''}${dur !== null ? `（${template.cnDuration(dur)}）` : ''}`;
        });
        const base = {
            streamer: profile.name,
            room: profile.room,
            title: profile.topicTitle || '',
            date,
            count: videos.length,
            total: videos.length,
            n: 1,
            duration: totalMs !== null ? template.cnDuration(totalMs) : '待检测',
            duration_hms: totalMs !== null ? template.hms(totalMs) : '',
            start_time: this.fmtHm(first ? first.timeOfDay : null) || '',
            end_time: this.fmtHm(endSec) || '',
            parts: partLines.join('\n'),
        };
        const unknown = new Set();
        const r = (tpl, extra) => {
            const res = template.render(tpl, { ...base, ...extra });
            res.unknown.forEach((u) => unknown.add(u));
            return res.text;
        };
        const out = {
            title: o.title !== undefined ? o.title : r(profile.titleTemplate),
            desc: o.desc !== undefined ? o.desc : r(profile.descTemplate),
            tag: o.tag !== undefined ? o.tag : r(profile.tagsTemplate),
            dynamic: o.dynamic !== undefined ? o.dynamic : r(profile.dynamicTemplate),
            tid: o.tid !== undefined ? o.tid : profile.tid,
            copyright: o.copyright !== undefined ? o.copyright : profile.copyright,
            source: o.source !== undefined ? o.source : profile.source,
            cover: o.cover !== undefined ? o.cover : profile.cover,
            mode: o.mode !== undefined ? o.mode : profile.mode,
            noReprint: o.noReprint !== undefined ? o.noReprint : profile.noReprint,
            isOnlySelf: o.isOnlySelf !== undefined ? o.isOnlySelf : profile.isOnlySelf,
            openElec: profile.openElec,
            upCloseReply: o.upCloseReply !== undefined ? o.upCloseReply : profile.upCloseReply,
            upCloseDanmu: o.upCloseDanmu !== undefined ? o.upCloseDanmu : profile.upCloseDanmu,
            scheduleHours: o.scheduleHours !== undefined ? o.scheduleHours : profile.scheduleHours,
            partTitles: videos.map((v) => (profile.partTitleTemplate ? r(profile.partTitleTemplate, { n: videos.indexOf(v) + 1 }) : v.name.replace(/\.[^.]+$/, ''))),
            separateTitles: videos.map((v, i) => r(profile.separateTitleTemplate, { n: i + 1 })),
            overridden: Object.keys(o),
            unknownPlaceholders: [...unknown],
            profileName: profile.name,
            profileId: profile.id,
        };
        return out;
    }

    // ------------------------------------------------------------ 检测 ------------------------------------------------------------
    enqueueCheck({ ids, key, all } = {}) {
        let list = [];
        if (Array.isArray(ids)) list = ids;
        else if (key) list = (this.state.templates[key] || { videos: [] }).videos.slice();
        else if (all) list = Object.keys(this.state.videos);
        list = list.filter((id) => this.state.videos[id] && !this.state.videos[id].fixing);
        for (const id of list) if (!this.checkQueue.includes(id) && (!this.checkActive || this.checkActive.id !== id)) this.checkQueue.push(id);
        this.runCheck();
        return { queued: this.checkQueue.length + (this.checkActive ? 1 : 0) };
    }

    async runCheck() {
        if (this.checkActive) return;
        for (;;) {
            const id = this.checkQueue.shift();
            if (!id) return;
            const video = this.state.videos[id];
            if (!video || video.fixing) continue;
            const tools = this.tools();
            if (!tools.ffmpeg || !tools.ffprobe) {
                this.log('error', '找不到 ffmpeg / ffprobe，无法检测。请在设置里指定目录。');
                return;
            }
            this.checkActive = { id, abort: new AbortController() };
            video.checkState = 'checking';
            video.autoFixTried = false; // 重新检测后，允许再试一次自动修复
            video.fixError = null;
            this.emitState();
            try {
                const target = video.fixedPath || video.path;
                const result = await pipeline.checkFile(tools, target, {
                    jumpMs: this.state.settings.jumpMs,
                    signal: this.checkActive.abort.signal,
                    onProgress: (ratio) => this.emitProgress({ kind: 'check', videoId: id, ratio }),
                });
                if (video.fixedPath) video.check = result;
                else {
                    video.check = result;
                    video.originalCheck = null;
                }
                video.checkState = 'done';
                this.log(result.ok ? 'info' : 'warn', `${video.name}：${result.summary}`);
            } catch (e) {
                if (pipeline.isAborted(e)) {
                    video.checkState = 'none';
                } else {
                    video.checkState = 'error';
                    video.check = { ok: false, level: 'fail', summary: `检测出错：${e.message}`, issues: [{ severity: 'error', code: 'CHECK_ERROR', message: e.message }], stats: null, jumpCount: 0, jumps: [], checkedAt: Date.now() };
                    this.log('error', `${video.name} 检测出错：${e.message}`);
                }
            }
            this.checkActive = null;
            this.emitState();
            this.maybeAutoFlow(this.keyOfVideo(video));
        }
    }

    cancelCheck() {
        this.checkQueue = [];
        if (this.checkActive) this.checkActive.abort.abort();
        return { ok: true };
    }

    // ------------------------------------------------------------ 修复 ------------------------------------------------------------
    async startFix(params) {
        const { id, method = 'auto', outputDir } = params;
        const video = this.state.videos[id];
        if (!video) throw new Error('视频不存在');
        if (video.fixing) return { started: false, reason: '正在修复中' };
        if (this.checkActive && this.checkActive.id === id) throw new Error('这个视频还在检测，请稍候再修复');
        // 读不出来的文件（没写完 / 损坏 / 被占用）重新压制也没用
        if (video.check && !video.check.ok && video.check.issues && video.check.issues.some((i) => i.severity === 'error' && i.fixable === false)) {
            return { started: false, reason: '这个文件无法读取，修复不了：请等录制结束后重新检测，或重新获取这个文件' };
        }
        const tools = this.tools();
        if (!tools.ffmpeg || !tools.ffprobe) throw new Error('找不到 ffmpeg / ffprobe，请在设置里指定目录。');
        const job = { abort: new AbortController(), startedAt: Date.now() };
        video.autoFixTried = true; // 这次检测结果已经试过修复，修不好就不再反复自动修
        this.fixJobs.set(id, job);
        video.fixing = { method, stage: 'prepare', ratio: 0, startedAt: Date.now() };
        this.emitState();
        // 不等待结果，调用方通过事件跟进
        (async () => {
            try {
                const result = await pipeline.fixFile(tools, video, {
                    method,
                    jumpMs: this.state.settings.jumpMs,
                    encoder: this.state.settings.encoder,
                    quality: this.state.settings.quality,
                    outputDir: outputDir || this.state.settings.outputDir || '',
                    signal: job.abort.signal,
                    onProgress: (p) => this.emitProgress({ kind: 'fix', videoId: id, ...p }),
                });
                const oldCheck = video.originalCheck || video.check;
                video.originalCheck = oldCheck && oldCheck.stats ? oldCheck : video.originalCheck;
                video.fixedPath = result.path;
                video.fix = { method: result.method, at: Date.now(), path: result.path, encoder: result.encoder || null, notes: result.notes, lossless: result.lossless || null };
                video.check = result.check;
                video.checkState = 'done';
                video.fixing = null;
                this.log(
                    result.check.ok ? 'info' : 'warn',
                    `${video.name} ${result.method === 'lossless' ? '无损修复' : '重新压制'}完成：${result.check.summary}${result.notes.length ? `（${result.notes.join(' ')}）` : ''}`
                );
            } catch (e) {
                video.fixing = null;
                if (pipeline.isAborted(e)) this.log('info', `${video.name} 的修复已取消`);
                else this.log('error', `${video.name} 修复失败：${e.message}`);
                video.fixError = pipeline.isAborted(e) ? null : e.message;
            }
            this.fixJobs.delete(id);
            this.emitState();
            this.maybeAutoFlow(this.keyOfVideo(video));
        })();
        return { started: true };
    }

    cancelFix(params) {
        const job = this.fixJobs.get(params.id);
        if (job) job.abort.abort();
        return { ok: !!job };
    }

    /** 退出前收尾（容器收到 docker stop 时用）：停掉监控、中止进行中的检测 / 修复 / 上传，并立刻保存状态。 */
    shutdown() {
        try {
            this.monitor.stop('manual', true);
        } catch {
            /* ignore */
        }
        try {
            this.cancelCheck();
        } catch {
            /* ignore */
        }
        for (const job of this.fixJobs.values()) {
            try {
                job.abort.abort();
            } catch {
                /* ignore */
            }
        }
        this.uploadQueue.length = 0;
        if (this.uploadActive && this.uploadActive.abort) {
            try {
                this.uploadActive.abort.abort();
            } catch {
                /* ignore */
            }
        }
        // 中止是异步才生效的，而进程可能紧接着就退出：这里先把“进行中”的状态改回待处理再保存，
        // 否则下次启动时会一直卡在“检测中 / 上传中”（recoverInterrupted 也做同样的处理，这里是双保险）
        try {
            this.recoverInterrupted();
        } catch {
            /* ignore */
        }
        if (this._stateTimer) {
            clearTimeout(this._stateTimer);
            this._stateTimer = null;
        }
        this.save();
    }

    restoreVideo(params) {
        const video = this.state.videos[params.id];
        if (!video || !video.fixedPath) return { ok: false };
        video.fixedPath = null;
        video.fix = null;
        if (video.originalCheck) video.check = video.originalCheck;
        video.fixError = null;
        video.checkState = video.check ? 'done' : 'none';
        this.emitState();
        return { ok: true };
    }

    // ------------------------------------------------------------ 上传 ------------------------------------------------------------
    validateForUpload(key, onlyIds) {
        const t = this.state.templates[key];
        if (!t) return '模板不存在';
        const ids = onlyIds ? t.videos.filter((id) => onlyIds.includes(id)) : t.videos;
        const pending = ids.filter((id) => {
            const v = this.state.videos[id];
            return v && (v.checkState !== 'done' || !v.check || v.fixing);
        });
        if (pending.length) return `还有 ${pending.length} 个视频没有完成检测${pending.some((id) => this.state.videos[id].fixing) ? '或修复' : ''}`;
        const bad = ids.filter((id) => this.state.videos[id] && this.state.videos[id].check && !this.state.videos[id].check.ok);
        if (bad.length) {
            const names = bad.map((id) => `第 ${t.videos.indexOf(id) + 1} 个「${this.state.videos[id].name}」`).join('、');
            return `${bad.length} 个视频检测不通过（${names}），请先修复；修不了的请等录制结束后重新检测，或移除`;
        }
        return null;
    }

    /** 把一个模板（一个主播的一天）加入上传队列。onlyIds 指定只传其中几个视频，mode 强制投稿方式（文件夹监控用）。 */
    enqueueUpload(job) {
        const t = this.state.templates[job.key];
        if (!t || !Array.isArray(job.onlyIds) || !job.onlyIds.length) return false;
        job.id = uid();
        job.state = 'queued';
        job.startedAt = Date.now();
        this.uploadQueue.push(job);
        // 同一个模板已有任务在上传时，界面上继续显示正在传的那个
        if (!(this.uploadActive && this.uploadActive.key === job.key)) {
            t.upload = { id: job.id, state: 'queued', error: null, startedAt: Date.now(), finishedAt: null, results: [], bvc: [], current: null, onlyIds: job.onlyIds };
        }
        this.runUpload();
        return true;
    }

    /** keys 是要上传的模板（一个主播一天），每个模板投稿成一个（或一组）稿件。 */
    startUpload(params) {
        const keys = (params.keys || []).filter((k) => this.state.templates[k]);
        if (!this.login) throw new Error('请先登录 B 站');
        const accepted = [];
        for (const key of keys) {
            const t = this.state.templates[key];
            if (isUploading(t)) continue;
            const problem = this.validateForUpload(key, null);
            if (problem) {
                t.upload = { state: 'failed', error: problem, startedAt: Date.now(), finishedAt: Date.now(), results: [], bvc: [] };
                this.log('warn', `${this.dayLabel(t)}：${problem}，未加入上传队列`);
                continue;
            }
            const job = { id: uid(), key, onlyIds: null, mode: null, state: 'queued', startedAt: Date.now() };
            this.uploadQueue.push(job);
            t.upload = { id: job.id, state: 'queued', error: null, startedAt: Date.now(), finishedAt: null, results: [], bvc: [], current: null, onlyIds: null };
            accepted.push(key);
        }
        this.emitState();
        if (accepted.length) this.runUpload();
        return { queued: accepted };
    }

    async runUpload() {
        if (this.uploadActive) return;
        for (;;) {
            const job = this.uploadQueue.shift();
            if (!job) return;
            const t = this.state.templates[job.key];
            if (!t || job.state !== 'queued') continue;
            this.uploadActive = { key: job.key, abort: new AbortController(), onlyIds: job.onlyIds, mode: job.mode };
            const record = { id: job.id, state: 'running', error: null, startedAt: Date.now(), finishedAt: null, results: [], bvc: [], current: null, onlyIds: job.onlyIds || null };
            t.upload = record;
            this.emitState();
            try {
                await this.uploadDate(job.key, this.uploadActive.abort.signal, job);
            } catch (e) {
                if (pipeline.isAborted(e)) {
                    record.state = 'cancelled';
                    record.error = '已取消';
                } else {
                    record.state = 'failed';
                    record.error = e.message;
                    this.log('error', `${this.dayLabel(t)}上传失败：${e.message}`);
                }
                record.finishedAt = Date.now();
            } finally {
                for (const id of t.videos) {
                    const v = this.state.videos[id];
                    if (v && v.upload) v.upload = null;
                }
                record.current = null;
                this.uploadActive = null;
                this.emitState();
            }
        }
    }

    async uploadOneVideo(video, signal, key) {
        const filePath = video.fixedPath || video.path;
        const started = Date.now();
        let lastTick = { at: Date.now(), bytes: 0 };
        let speed = null;
        let lastEmit = 0;
        const onProgress = ({ uploaded, total }) => {
            // 每 250 毫秒最多告诉界面一次（传完时一定告诉）：上传每写出 1 MB 就会回调一次，
            // 界面每收到一次都要把整个列表重绘一遍，视频多的时候会把界面拖卡。
            const now = Date.now();
            if (uploaded < total && now - lastEmit < UPLOAD_PROGRESS_INTERVAL_MS) return;
            lastEmit = now;
            if (now - lastTick.at > 800) {
                speed = ((uploaded - lastTick.bytes) / Math.max(1, now - lastTick.at)) * 1000;
                lastTick = { at: now, bytes: uploaded };
            }
            this.emitProgress({ kind: 'upload', videoId: video.id, key, ratio: total ? uploaded / total : 0, uploaded, total, speed });
        };
        let lastErr;
        for (let attempt = 0; attempt < RATE_LIMIT_WAITS.length + 1; attempt++) {
            try {
                if (signal.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' });
                video.upload = { state: 'uploading', startedAt: started };
                const r = await uploadLib.uploadVideo({
                    login: this.login,
                    proxy: this.state.settings.proxy || null,
                    line: this.state.settings.line,
                    path: filePath,
                    concurrency: this.state.settings.concurrency,
                    onProgress,
                    signal,
                });
                video.upload = { state: 'uploaded', startedAt: started };
                return r;
            } catch (e) {
                if (pipeline.isAborted(e)) throw e;
                if (e instanceof uploadLib.RateLimitError && attempt < RATE_LIMIT_WAITS.length) {
                    const wait = RATE_LIMIT_WAITS[attempt];
                    this.log('warn', `B 站提示上传过快，${Math.round(wait / 60)} 分钟后自动重试`);
                    this.emitProgress({ kind: 'upload-wait', key, videoId: video.id, seconds: wait, attempt });
                    await sleep(wait * 1000, signal);
                    continue;
                }
                if (isNetworkError(e) && attempt < 2) {
                    await sleep(5000, signal);
                    continue;
                }
                throw e;
            }
        }
        throw lastErr || new Error('上传失败');
    }

    /** 上传一个模板（一个主播的一天）：多 P 时合成一个稿件，单独投稿时每个视频一个稿件。 */
    async uploadDate(key, signal, jobInfo = {}) {
        const t = this.state.templates[key];
        const date = t.date;
        const info = this.renderDate(key);
        const label = this.dayLabel(t);
        const all = t.videos.map((id) => this.state.videos[id]).filter(Boolean);
        // 文件夹监控可能只投其中几个视频
        const scope = jobInfo.onlyIds ? all.filter((v) => jobInfo.onlyIds.includes(v.id)) : all;
        const candidates = scope.filter((v) => !(v.history && v.history.bvid));
        const skipped = scope.filter((v) => v.history && v.history.bvid);
        if (!candidates.length) throw new Error('这个日期的视频以前都投稿过了（如需重投请先在历史记录里清除）');
        const job = t.upload;
        const mode = jobInfo.mode || (info.mode === 'separate' ? 'separate' : 'multi');
        const common = {
            tid: info.tid,
            copyright: info.copyright,
            source: info.source,
            cover: info.cover,
            dynamic: info.dynamic,
            noReprint: info.noReprint,
            isOnlySelf: info.isOnlySelf,
            openElec: info.openElec,
            upCloseReply: info.upCloseReply,
            upCloseDanmu: info.upCloseDanmu,
            dtime: info.scheduleHours > 0 ? Math.floor(Date.now() / 1000) + Math.round(info.scheduleHours * 3600) : null,
        };
        const validation = validateFields(info.title, info.tag, info.desc, mode);
        if (validation) throw new Error(validation);

        if (mode === 'multi') {
            const parts = [];
            for (let i = 0; i < candidates.length; i++) {
                const v = candidates[i];
                job.current = v.id;
                this.emitState();
                const r = await this.uploadOneVideo(v, signal, key);
                parts.push({ video: v, filename: r.filename, title: info.partTitles[all.indexOf(v)] || '' });
            }
            job.current = null;
            const studio = submitLib.buildStudio({ ...common, title: info.title, desc: info.desc, tag: info.tag, videos: parts.map((p) => ({ filename: p.filename, title: p.title || null })) });
            const res = await submitLib.submit({ login: this.login, proxy: this.state.settings.proxy || null, studio });
            if (!res.ok) {
                const bvc = res.bvcCheck.map((c) => {
                    const part = parts[c.index];
                    const v = part ? part.video : null;
                    if (v) v.bvcIssue = { reason: c.reason, at: Date.now(), bvid: null };
                    return { index: c.index, videoId: v ? v.id : null, name: v ? v.name : `第 ${c.index + 1} 个`, reason: c.reason };
                });
                job.bvc = bvc;
                throw new Error(formatSubmitError(res, bvc));
            }
            job.bvid = res.bvid;
            job.aid = res.aid;
            job.state = 'done';
            job.results = parts.map((p) => ({ videoId: p.video.id, bvid: res.bvid, aid: res.aid, title: info.title }));
            for (const p of parts) this.recordHistory(p.video, { bvid: res.bvid, aid: res.aid, title: info.title, date });
            this.log('info', `${label}投稿成功：${res.bvid}`);
        } else {
            for (let i = 0; i < candidates.length; i++) {
                const v = candidates[i];
                job.current = v.id;
                this.emitState();
                const r = await this.uploadOneVideo(v, signal, key);
                const title = info.separateTitles[all.indexOf(v)] || info.title;
                const res = await submitLib.submit({ login: this.login, proxy: this.state.settings.proxy || null, studio: submitLib.buildStudio({ ...common, title, desc: info.desc, tag: info.tag, videos: [{ filename: r.filename }] }) });
                if (!res.ok) {
                    const bvc = res.bvcCheck.map((c) => ({ index: c.index, videoId: v.id, name: v.name, reason: c.reason }));
                    if (res.bvcCheck.length) v.bvcIssue = { reason: res.bvcCheck[0].reason, at: Date.now() };
                    job.bvc = [...(job.bvc || []), ...bvc];
                    job.results = job.results || [];
                    throw new Error(formatSubmitError(res, bvc));
                }
                job.results = job.results || [];
                job.results.push({ videoId: v.id, bvid: res.bvid, aid: res.aid, title });
                this.recordHistory(v, { bvid: res.bvid, aid: res.aid, title, date });
                this.log('info', `${v.name} 投稿成功：${res.bvid}`);
            }
            job.state = 'done';
            job.bvid = job.results.length === 1 ? job.results[0].bvid : null;
            job.aid = job.results.length === 1 ? job.results[0].aid : null;
        }
        job.finishedAt = Date.now();
        job.skipped = skipped.map((v) => v.name);
    }

    recordHistory(video, rec) {
        const key = `${video.size}:${video.name}`;
        this.state.history[key] = { bvid: rec.bvid, aid: rec.aid, title: rec.title, date: rec.date, at: Date.now() };
        video.history = this.state.history[key];
    }

    cancelUpload(params) {
        const { key } = params;
        const idx = this.uploadQueue.map((j) => j.key).indexOf(key);
        if (idx >= 0) {
            const [job] = this.uploadQueue.splice(idx, 1);
            const t = this.state.templates[key];
            if (t && t.upload && t.upload.id === job.id) {
                t.upload.state = 'cancelled';
                t.upload.error = '已取消';
                t.upload.finishedAt = Date.now();
            }
            this.emitState();
            return { ok: true };
        }
        if (this.uploadActive && this.uploadActive.key === key) {
            this.uploadActive.abort.abort();
            return { ok: true };
        }
        return { ok: false };
    }

    clearUploadState(params) {
        const t = this.state.templates[params.key];
        if (t) {
            t.upload = null;
            t.videos.forEach((id) => {
                const v = this.state.videos[id];
                if (v) v.bvcIssue = null;
            });
            this.emitState();
        }
        return { ok: true };
    }

    forgetHistory(params) {
        const v = this.state.videos[params.id];
        if (v && v.history) {
            delete this.state.history[`${v.size}:${v.name}`];
            v.history = null;
            this.emitState();
        }
        return { ok: true };
    }

    // ------------------------------------------------------------ 登录 ------------------------------------------------------------
    async qrStart() {
        if (!this.qrToDataUrl) throw new Error('当前环境不支持生成二维码');
        this.qrStop();
        const { authCode, url } = await auth.qrAuth({ proxy: this.state.settings.proxy });
        const image = await this.qrToDataUrl(url);
        const session = { authCode, stopped: false };
        this.qrSession = session;
        this.emit('event', { type: 'qr', status: 'pending', message: '请用 B 站 App 扫码' });
        (async () => {
            for (let i = 0; i < 110; i++) {
                await sleep(2000);
                if (session.stopped || this.qrSession !== session) return;
                let r;
                try {
                    r = await auth.qrPoll(authCode, { proxy: this.state.settings.proxy });
                } catch {
                    continue;
                }
                if (r.status === 'pending') {
                    this.emit('event', { type: 'qr', status: 'pending', message: r.message });
                    continue;
                }
                if (r.status === 'expired' || r.status === 'error') {
                    this.emit('event', { type: 'qr', status: r.status, message: r.message });
                    if (this.qrSession === session) this.qrSession = null;
                    return;
                }
                if (r.status === 'success') {
                    this.qrSession = null;
                    try {
                        await this.finishLogin(r.login);
                        this.emit('event', { type: 'qr', status: 'success' });
                    } catch (e) {
                        this.emit('event', { type: 'qr', status: 'error', message: e.message });
                    }
                    return;
                }
            }
            if (this.qrSession === session) this.qrSession = null;
            this.emit('event', { type: 'qr', status: 'expired', message: '二维码已过期，请重新获取' });
        })();
        return { image };
    }

    qrStop() {
        if (this.qrSession) this.qrSession.stopped = true;
        this.qrSession = null;
    }

    async finishLogin(login) {
        this.login = login;
        const account = await auth.nav(login, { proxy: this.state.settings.proxy });
        if (!account) throw new Error('登录已失效，请重新登录');
        login.account = account; // account 里带 uid，凭证仓库按它分键
        this.credentials.save(login);
        this.state.account = account;
        this.accountsMeta = this.loadAccountsMeta();
        this.log('info', `已登录：${account.uname}`);
        this.emitState();
    }

    // ---------------------------- 多账号管理 ----------------------------

    /** 从凭证仓库读所有账号的元信息（不含敏感凭证本体）。 */
    loadAccountsMeta() {
        const store = this.credentials.loadAll && this.credentials.loadAll();
        if (!store) return { accounts: {}, activeUid: null };
        const accounts = {};
        for (const [uid, login] of Object.entries(store.accounts || {})) {
            // account 信息优先用仓库里缓存的；没有就只记 uid（老数据）
            const acc = (login && login.account) || (uid !== 'unknown' ? { uid: Number(uid), uname: 'UID ' + uid, face: '', level: 0, vip: false } : null);
            if (acc) accounts[uid] = { uid, account: acc };
        }
        return { accounts, activeUid: store.activeUid || null };
    }

    /** 切换激活账号：换登录态、重新拉取账号信息。 */
    async switchAccount(uid) {
        const store = this.credentials.loadAll && this.credentials.loadAll();
        if (!store || !store.accounts || !store.accounts[uid]) throw new Error('没有这个账号的登录信息');
        const login = store.accounts[uid];
        const account = await auth.nav(login, { proxy: this.state.settings.proxy });
        if (!account) {
            this.log('warn', `账号 ${uid} 的登录已失效，需要重新登录`);
            throw new Error(`账号 ${account || ''}登录已失效，请重新扫码登录该账号`);
        }
        this.login = login;
        this.credentials.setActive(uid);
        this.accountsMeta.activeUid = String(uid);
        this.state.account = account;
        this.log('info', `已切换到账号：${account.uname}`);
        this.emitState();
        return { ok: true, account };
    }

    /** 从账号列表里移除一个账号（不一定是当前登录的）；删的是当前账号时同 logout。 */
    removeAccount(uid) {
        const wasActive = this.accountsMeta.activeUid === String(uid);
        this.credentials.remove(uid);
        delete this.accountsMeta.accounts[uid];
        if (wasActive) {
            this.login = null;
            this.state.account = null;
            this.accountsMeta.activeUid = null;
            const rest = Object.keys(this.accountsMeta.accounts);
            if (rest.length) {
                // 自动切到剩下的第一个账号
                const store = this.credentials.loadAll();
                const nextUid = rest[0];
                this.login = store.accounts[nextUid] || null;
                this.accountsMeta.activeUid = nextUid;
                this.credentials.setActive(nextUid);
                auth.nav(this.login, { proxy: this.state.settings.proxy }).then((account) => {
                    this.state.account = account;
                    this.emitState();
                }).catch(() => {});
            }
        }
        this.emitState();
        return { ok: true };
    }

    async initAccount() {
        // 上次退出时被打断的检测 / 修复：登录状态确认之前就可以接着做（全自动开着时才会自动继续）
        this.resumeInterrupted();
        if (!this.login) return;
        try {
            if (await auth.needsRefresh(this.login, { proxy: this.state.settings.proxy })) {
                this.login = await auth.refresh(this.login, { proxy: this.state.settings.proxy });
                this.credentials.save(this.login);
            }
            const account = await auth.nav(this.login, { proxy: this.state.settings.proxy });
            if (account) {
                this.state.account = account;
            } else {
                this.state.account = null;
                this.log('warn', '登录已失效，请重新登录');
            }
        } catch (e) {
            this.state.account = null;
            this.log('warn', `检查登录状态失败：${e.message}`);
        }
        if (this.state.monitorAutoStart && this.state.monitorSettings && Array.isArray(this.state.monitorSettings.folders) && this.state.monitorSettings.folders.length) {
            try {
                this.monitor.start(this.state.monitorSettings);
                this.log('info', '已按上次的设置自动开始文件夹监控');
            } catch (e) {
                this.log('warn', '自动开始文件夹监控失败：' + e.message);
            }
        }
        this.emitState();
    }

    logout() {
        this.login = null;
        this.credentials.clear();
        this.state.account = null;
        this.qrStop();
        this.emitState();
        return { ok: true };
    }

    async importCookie(params) {
        const login = auth.loginFromCookieText(params.text);
        await this.finishLogin(login);
        return { ok: true };
    }

    async importLoginInfo(params) {
        const obj = typeof params.json === 'string' ? JSON.parse(params.json) : params.json;
        if (!obj || !obj.cookie_info || !Array.isArray(obj.cookie_info.cookies)) throw new Error('不是 biliup 的 cookie.json 格式');
        await this.finishLogin(obj);
        return { ok: true };
    }

    // ------------------------------------------------------------ 其它 ------------------------------------------------------------
    async getZones() {
        if (this._zones) return this._zones;
        const r = this.login ? await submitLib.fetchZones({ login: this.login, proxy: this.state.settings.proxy }) : { zones: submitLib.FALLBACK_ZONES, source: 'fallback' };
        this._zones = r;
        return r;
    }

    async uploadCover(params) {
        if (!this.login) throw new Error('请先登录 B 站');
        return { url: await submitLib.uploadCover({ login: this.login, proxy: this.state.settings.proxy, filePath: params.path }) };
    }

    /** 删掉已经没有任何模板在用的主播档案（至少保留一个）。返回被删掉的档案名。 */
    pruneUnusedProfiles(ids) {
        const used = new Set(Object.values(this.state.templates).map((t) => t.profileId));
        const removed = [];
        for (const id of new Set(ids || [])) {
            if (!id || used.has(id) || !this.state.profiles[id]) continue;
            if (Object.keys(this.state.profiles).length <= 1) break;
            const name = this.state.profiles[id].name || '未命名';
            delete this.state.profiles[id];
            this.state.profileOrder = this.state.profileOrder.filter((x) => x !== id);
            if (this.state.currentProfileId === id) this.state.currentProfileId = this.state.profileOrder[0] || Object.keys(this.state.profiles)[0] || null;
            removed.push(name);
        }
        if (removed.length) this.log('info', `已自动删除不再使用的主播档案：${removed.join('、')}`);
        return removed;
    }
}

function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => {
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(t);
            reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }));
        };
        if (signal) {
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
        }
    });
}

function isNetworkError(e) {
    return !!(e && (e.code === 'ECONNRESET' || e.code === 'ETIMEDOUT' || e.code === 'ECONNREFUSED' || e.code === 'EAI_AGAIN' || e.transient));
}

function validateFields(title, tag, desc, mode) {
    if (!title || !String(title).trim()) return '标题不能为空';
    if (Array.from(String(title)).length > 80) return '标题超过 80 个字';
    const tags = String(tag || '')
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    if (!tags.length) return '至少需要一个标签';
    if (tags.length > 10) return '标签最多 10 个';
    if (tags.some((x) => Array.from(x).length > 20)) return '有标签超过 20 个字';
    if (desc && Array.from(String(desc)).length > 2000) return '简介超过 2000 个字';
    if (/\{[^}]+\}/.test(String(title))) return '标题里有没有被识别的占位符';
    if (/\{[^}]+\}/.test(String(tag))) return '标签里有没有被识别的占位符';
    return null;
}

/** 把 B 站提交稿件的返回翻译成一句话，并把 bvc_check 对应到具体文件。 */
function formatSubmitError(res, bvc) {
    if (res.code === submitLib.BVC_CODE && bvc && bvc.length) {
        const parts = bvc.map((b) => `第 ${b.index + 1} 个视频「${b.name}」：${b.reason}`);
        return `B 站转码预检未通过 —— ${parts.join('；')}`;
    }
    return `${submitLib.FRIENDLY[res.code] || ''}${res.message ? `（${res.message}）` : ''}`.replace(/^\s*（/, '（');
}

Core.prototype.methods = {
    'state:get': function () {
        return this.publicState();
    },
    'tools:info': function () {
        const t = this.tools();
        const enc = t.ffmpeg ? ffutil.detectEncoders(t.ffmpeg) : { nvenc: false, qsv: false, amf: false, libx264: false };
        return { ffmpeg: t.ffmpeg, ffprobe: t.ffprobe, encoders: enc, ffmpegVersion: ffutil.runVersion(t.ffmpeg), ffprobeVersion: ffutil.runVersion(t.ffprobe) };
    },
    'tools:log': function () {
        return this.logs;
    },
    'settings:set': function (p) {
        Object.assign(this.state.settings, p.patch || {});
        this._zones = null;
        this.emitState();
        this.maybeAutoFlow();
        return this.state.settings;
    },
    'profiles:save': function (p) {
        const patch = p.profile || p.patch || {};
        let profile = patch.id && this.state.profiles[patch.id];
        if (!profile) {
            profile = defaultProfile(patch.name, this.state.settings);
            this.state.profiles[profile.id] = profile;
            this.state.profileOrder.push(profile.id);
            if (!this.state.currentProfileId) this.state.currentProfileId = profile.id;
        }
        delete patch.id;
        Object.assign(profile, patch);
        if (p.select) this.state.currentProfileId = profile.id;
        this.emitState();
        return profile;
    },
    'profiles:delete': function (p) {
        if (!this.state.profiles[p.id]) return { ok: false };
        // 列表里的每一天都必须属于一个档案（标题、简介、分区都来自档案）。它是最后一个档案、而且还有日期在用时，
        // 删了这些日期就没有档案可归，所以不让删；列表里已经没有日期时可以删，下次导入录像会自动新建档案
        const used = this.viewKeys().filter((key) => this.state.templates[key].profileId === p.id).length;
        if (Object.keys(this.state.profiles).length <= 1 && used) throw new Error(`列表里还有 ${used} 个日期在用这个主播档案，先把它们从列表里移除`);
        delete this.state.profiles[p.id];
        this.state.profileOrder = this.state.profileOrder.filter((x) => x !== p.id);
        if (this.state.currentProfileId === p.id) this.state.currentProfileId = this.state.profileOrder[0] || null;
        // 用了这个档案的模板整体改到第一个档案下面（同一天已经有那个档案的模板时就并过去）
        const fallback = this.state.profileOrder[0] || null;
        for (const key of this.viewKeys()) {
            const t = this.state.templates[key];
            if (t.profileId === p.id && fallback) this.reassignTemplate(t, fallback);
        }
        this.emitState();
        return { ok: true };
    },
    'profiles:select': function (p) {
        this.state.currentProfileId = p.id;
        this.emitState();
        return { ok: true };
    },
    /** 按视频文件名重新识别主播档案（修复旧数据里档案名是文件夹名的情况）。
     * 逐个视频看文件名里（日期前面）的主播名：识别得出的，建/复用同名档案并归过去；识别不出的留在原来的档案下。
     * 同一个模板里因此出现多个主播时会拆成各自的模板（“日期@档案”），同一天互不混在一起。 */
    'profiles:reidentify': function () {
        const cache = new Map();
        const profileFor = (name) => {
            if (cache.has(name)) return cache.get(name);
            let p = Object.values(this.state.profiles).find((x) => x.name === name);
            if (!p) {
                p = defaultProfile(name, this.state.settings);
                this.state.profiles[p.id] = p;
                this.state.profileOrder.push(p.id);
                if (!this.state.currentProfileId) this.state.currentProfileId = p.id;
            }
            cache.set(name, p);
            return p;
        };
        let changed = 0;
        const details = [];
        const abandoned = new Set(); // 被改绑前指向的旧档案，识别完若没任何模板再用就清掉
        for (const key of this.viewKeys()) {
            const t = this.state.templates[key];
            if (isUploading(t)) continue; // 正在上传的模板不动
            // 档案 → 归到它下面的视频，保持原来的先后顺序
            const groups = new Map();
            for (const id of t.videos) {
                const v = this.state.videos[id];
                if (!v) continue;
                const name = dateparse.guessStreamerFromFileName(v.name);
                const pid = name ? profileFor(name).id : t.profileId;
                if (!groups.has(pid)) groups.set(pid, []);
                groups.get(pid).push(id);
            }
            // 需要挪走的视频：识别出的档案和这个模板现在的档案不一样的
            const moves = [...groups.entries()].filter(([pid]) => pid !== t.profileId);
            if (!moves.length) continue; // 没识别出主播名，或者本来就都在识别出的档案下
            for (const [pid, ids] of moves) {
                for (const id of ids) {
                    const v = this.state.videos[id];
                    this.detachVideo(v);
                    this.attachVideo(v, t.date, pid);
                }
                // 并进去的模板按时间重排
                this.sortDay(tplKey(t.date, pid));
            }
            changed++;
            details.push({ key, date: t.date, name: moves.map(([pid]) => this.profileName(pid)).join('、') });
            abandoned.add(t.profileId);
        }
        // 清理被腾空的旧档案（如「视频下载」这种文件夹名档案）。
        // 只清理确实因本次改绑而不再被任何模板引用的档案，不会动用户手动建的空档案。
        let removed = 0;
        if (abandoned.size) {
            const stillUsed = new Set(Object.values(this.state.templates).map((t) => t.profileId));
            for (const id of abandoned) {
                if (stillUsed.has(id) || !this.state.profiles[id]) continue;
                delete this.state.profiles[id];
                this.state.profileOrder = this.state.profileOrder.filter((x) => x !== id);
                if (this.state.currentProfileId === id) this.state.currentProfileId = this.state.profileOrder[0] || null;
                removed++;
            }
        }
        this.emitState();
        return { ok: true, changed, removed, details };
    },
    'import': function (p) {
        return this.import_(p);
    },
    'videos:remove': function (p) {
        let removed = 0;
        const affected = new Set();
        for (const id of p.ids || []) {
            const v = this.state.videos[id];
            if (!v) continue;
            const t = this.templateOf(v);
            if (t) affected.add(t.profileId);
            if (this.fixJobs.has(id)) this.fixJobs.get(id).abort.abort();
            this.checkQueue = this.checkQueue.filter((x) => x !== id);
            this.detachVideo(v);
            delete this.state.videos[id];
            removed++;
        }
        this.pruneUnusedProfiles([...affected]);
        this.emitState();
        return { removed };
    },
    /** 把视频移到别的模板：key 指定一个已有的模板（日期和主播都跟着它）；或者只给 date（新日期，主播不变）。 */
    'videos:move': function (p) {
        const ids = (p.ids || []).filter((id) => this.state.videos[id]);
        const target = p.key ? this.state.templates[p.key] : null;
        if (p.key && !target) throw new Error('要移过去的那个模板已经不存在了，请刷新后重试');
        const date = target ? target.date : p.date;
        if (!YMD_RE.test(String(date || ''))) throw new Error('日期格式应为 YYYY-MM-DD');
        const touched = new Set();
        let moved = 0;
        for (const id of ids) {
            const v = this.state.videos[id];
            const from = this.templateOf(v);
            // 已经在目标里了：什么都不做（哪怕它正在上传）
            if (target ? from === target : v.date === date) continue;
            if (isUploading(from)) throw new Error(`${this.dayLabel(from)} 正在上传，请先取消再移动`);
            if (target && isUploading(target)) throw new Error(`${this.dayLabel(target)} 正在上传，请先取消再移进去`);
            this.detachVideo(v);
            const dest = this.attachVideo(v, date, target ? target.profileId : v.profileId);
            touched.add(tplKey(dest.date, dest.profileId));
            moved++;
        }
        for (const k of touched) this.sortDay(k);
        this.emitState();
        return { moved };
    },
    'videos:reorder': function (p) {
        const t = this.state.templates[p.key];
        if (!t || !Array.isArray(p.ids)) return { ok: false };
        t.videos = p.ids.filter((id) => this.state.videos[id]);
        t.videos.forEach((id, i) => {
            this.state.videos[id].sortKey = 200000 + i;
        });
        this.emitState();
        return { ok: true };
    },
    // 批量重命名：给文件名加前缀（主播名等）。只改磁盘文件名，不改日期分组（日期来自原文件名里的日期部分）。
    'videos:rename': function (p) {
        const ids = Array.isArray(p.ids) ? p.ids.filter((id) => this.state.videos[id]) : [];
        if (!ids.length) throw new Error('没有要重命名的视频');
        const tpl = String(p.prefix === undefined || p.prefix === null ? '' : p.prefix).trim();
        if (!tpl) throw new Error('请填写前缀');
        // 非法字符提前拦住（按模板原样提示，渲染后的值后面还会再消毒一次）
        if (/[\\/:*?"<>|]/.test(tpl.replace(/\{[\w| -]*\}/g, ''))) throw new Error('前缀里不能包含 \\/ : * ? " < > | 这些字符');
        // replaceOld：把文件名开头已有的旧前缀整体换掉，而不是在前面再叠一层
        const replaceOld = !!p.replaceOld;
        const oldTpl = replaceOld ? String(p.oldPrefix === undefined || p.oldPrefix === null ? '' : p.oldPrefix).trim() : '';
        if (replaceOld && !oldTpl) throw new Error('请填写要替换掉的旧前缀');
        if (replaceOld && /[\\/:*?"<>|]/.test(oldTpl.replace(/\{[\w| -]*\}/g, ''))) throw new Error('旧前缀里不能包含 \\/ : * ? " < > | 这些字符');

        const results = [];
        const errors = [];
        let renamed = 0;
        for (const id of ids) {
            const v = this.state.videos[id];
            if (!v) continue;
            if (v.fixing) {
                errors.push(`「${v.name}」正在修复，等修复完再重命名`);
                continue;
            }
            const t = this.templateOf(v);
            const profile = this.getProfile(t ? t.profileId : undefined) || this.ensureProfile();
            const tplVars = {
                streamer: profile.name,
                room: profile.room,
                title: profile.topicTitle || '',
                date: v.date,
                ...template.dateFields(v.date),
            };
            const prefix = sanitizeFileName(template.render(tpl, tplVars).text);
            if (!prefix) {
                errors.push(`「${v.name}」的前缀渲染后是空的，已跳过`);
                continue;
            }
            // 旧前缀同样支持占位符，按每个文件自己的日期/主播渲染
            const oldPrefix = replaceOld ? sanitizeFileName(template.render(oldTpl, tplVars).text) : '';
            const dir = path.dirname(v.path);
            const ext = path.extname(v.name);
            const stem = v.name.slice(0, v.name.length - ext.length);
            // 计算新的主体：replaceOld 时先剥掉开头的旧前缀（连同后面的空格），否则主体就是原文件名
            let body = stem;
            let hadOld = false;
            if (replaceOld && oldPrefix) {
                if (stem === oldPrefix) {
                    // 文件名除前缀外没有别的部分：改成“新前缀 + 日期”？不行，没有日期信息了，直接换前缀保留剩余为空的情况跳过
                    body = '';
                    hadOld = true;
                } else if (stem.startsWith(oldPrefix + ' ')) {
                    body = stem.slice(oldPrefix.length + 1);
                    hadOld = true;
                } else if (stem.startsWith(oldPrefix)) {
                    body = stem.slice(oldPrefix.length);
                    hadOld = true;
                }
            }
            if (!body) {
                errors.push(`「${v.name}」除前缀外没有其它文件名内容，已跳过`);
                continue;
            }
            if (body.startsWith(prefix + ' ') || body === prefix) {
                // 主体已经带新前缀了：跳过，不重复添加
                results.push({ id, from: v.name, to: v.name, skipped: 'already' });
                continue;
            }
            const newName = sanitizeFileName(`${prefix} ${body}`) + ext;
            // 修复生成的文件（xxx.修复.ext）跟着一起改名，保持上传时用修复后的文件
            const fixedOld = v.fixedPath && fs.existsSync(v.fixedPath) ? v.fixedPath : null;
            try {
                const newPath = nextFreePath(dir, newName);
                fs.renameSync(v.path, newPath);
                let fixedNew = null;
                if (fixedOld && path.dirname(fixedOld) === dir) {
                    const fixedExt = path.extname(fixedOld);
                    const fixedStem = path.basename(fixedOld, fixedExt);
                    // 修复文件名 = 原文件名 + ".修复" 之类后缀，保留后缀整体替换前半段
                    const suffix = fixedStem.startsWith(stem) ? fixedStem.slice(stem.length) : '.修复';
                    const fixedTarget = nextFreePath(dir, sanitizeFileName(`${prefix} ${body}${suffix}`) + fixedExt);
                    fs.renameSync(fixedOld, fixedTarget);
                    fixedNew = fixedTarget;
                } else if (fixedOld) {
                    // 修复文件在别的目录（自定义输出目录）：目录不同没法跟着改名，保持原样，去掉关联以免上传时找不到文件
                    v.fixedPath = null;
                    v.fix = null;
                }
                // 历史记录键 = 大小:文件名，文件名变了要迁移，否则“投稿过自动跳过”会失效
                const oldKey = `${v.size}:${v.name}`;
                const newKey = `${v.size}:${newName}`;
                if (this.state.history[oldKey]) {
                    this.state.history[newKey] = this.state.history[oldKey];
                    delete this.state.history[oldKey];
                }
                v.path = newPath;
                v.name = newName;
                if (fixedNew) v.fixedPath = fixedNew;
                renamed++;
                results.push({ id, from: stem + ext, to: newName });
            } catch (e) {
                errors.push(`「${v.name}」重命名失败：${e.message}`);
            }
        }
        // 文件名变化不影响分组：日期来自文件名里的日期字段，前缀里没有日期的话原样保留；
        // 前缀带 {date} 时也和原文件名日期一致，无需重新分组。但排序键里的文件顺序可能变化，重新排一遍。
        const touched = new Set();
        for (const r of results) {
            const v = this.state.videos[r.id];
            const t = v && this.templateOf(v);
            if (t) touched.add(tplKey(t.date, t.profileId));
        }
        for (const k of touched) this.sortDay(k);
        this.emitState();
        if (errors.length) this.log('warn', `批量重命名：${renamed} 个成功${errors.length ? `，${errors.length} 个失败：${errors[0]}` : ''}`);
        else this.log('info', `批量重命名：${replaceOld ? `把旧前缀「${oldTpl}」换成` : '给'} ${renamed} 个视频的文件名${replaceOld ? '' : `加了前缀「${tpl}」`}`);
        return { ok: errors.length === 0, renamed, results, errors };
    },
    'template:remove': function (p) {
        const t = this.state.templates[p.key];
        if (!t) return { ok: false };
        if (isUploading(t)) throw new Error(`${this.dayLabel(t)} 正在上传，请先取消`);
        const profileId = t.profileId;
        for (const id of t.videos) delete this.state.videos[id];
        delete this.state.templates[p.key];
        this.pruneUnusedProfiles([profileId]);
        this.emitState();
        return { ok: true };
    },
    // 一键清空：把所有模板从列表里移除（不动硬盘上的文件）。正在上传/排队的模板保留，返回跳过的模板。
    'templates:removeAll': function () {
        const skipped = [];
        const affected = new Set();
        let removed = 0;
        let removedVideos = 0;
        for (const key of Object.keys(this.state.templates)) {
            const t = this.state.templates[key];
            if (isUploading(t)) {
                skipped.push(this.dayLabel(t));
                continue;
            }
            removedVideos += t.videos.length;
            affected.add(t.profileId);
            for (const id of t.videos) delete this.state.videos[id];
            delete this.state.templates[key];
            removed++;
        }
        this.pruneUnusedProfiles([...affected]);
        this.emitState();
        this.log('info', `已清空列表：移除 ${removed} 个模板、${removedVideos} 个视频${skipped.length ? `（${skipped.join('、')} 正在上传，已保留）` : ''}`);
        return { ok: true, removed, removedVideos, skipped };
    },
    'template:update': function (p) {
        const t = this.state.templates[p.key];
        if (!t) return { ok: false };
        const allowed = new Set(['title', 'desc', 'tag', 'tid', 'copyright', 'source', 'cover', 'dynamic', 'mode', 'noReprint', 'isOnlySelf', 'upCloseReply', 'upCloseDanmu', 'scheduleHours']);
        t.overrides = t.overrides || {};
        for (const [k, val] of Object.entries(p.fields || {})) {
            if (!allowed.has(k)) continue;
            if (val === null || val === undefined) delete t.overrides[k];
            else t.overrides[k] = val;
        }
        if (!Object.keys(t.overrides).length) t.overrides = null;
        this.emitState();
        return { ok: true };
    },
    'template:resetFields': function (p) {
        const t = this.state.templates[p.key];
        if (!t) return { ok: false };
        t.overrides = null;
        this.emitState();
        return { ok: true };
    },
    /** 把这个模板（一个主播的一天）整个改到另一个主播档案下面。目标主播这一天已经有模板时就并过去。 */
    'template:setProfile': function (p) {
        const t = this.state.templates[p.key];
        if (!t || !this.state.profiles[p.profileId]) return { ok: false };
        this.reassignTemplate(t, p.profileId);
        this.emitState();
        return { ok: true, key: tplKey(t.date, p.profileId) };
    },
    'check:start': function (p) {
        return this.enqueueCheck(p);
    },
    'check:cancel': function () {
        return this.cancelCheck();
    },
    'fix:start': function (p) {
        return this.startFix(p);
    },
    'fix:cancel': function (p) {
        return this.cancelFix(p);
    },
    'fix:restore': function (p) {
        return this.restoreVideo(p);
    },
    'upload:start': function (p) {
        return this.startUpload(p);
    },
    'upload:cancel': function (p) {
        return this.cancelUpload(p);
    },
    'upload:clear': function (p) {
        return this.clearUploadState(p);
    },
    'history:forget': function (p) {
        return this.forgetHistory(p);
    },
    'auth:qrStart': function () {
        return this.qrStart();
    },
    'auth:qrStop': function () {
        this.qrStop();
        return { ok: true };
    },
    'auth:logout': function () {
        return this.logout();
    },
    'auth:accounts': function () {
        return { accounts: Object.values(this.accountsMeta.accounts), activeUid: this.accountsMeta.activeUid };
    },
    'auth:switch': function (p) {
        return this.switchAccount(String(p.uid));
    },
    'auth:removeAccount': function (p) {
        return this.removeAccount(String(p.uid));
    },
    'auth:importCookie': function (p) {
        return this.importCookie(p);
    },
    'auth:importLoginInfo': function (p) {
        return this.importLoginInfo(p);
    },
    'zones:get': function () {
        return this.getZones();
    },
    'cover:upload': function (p) {
        return this.uploadCover(p);
    },
    'account:init': function () {
        return this.initAccount();
    },
    'monitor:start': function (p) {
        this.monitor.start(p.config);
        if (p.autoStart !== undefined) this.state.monitorAutoStart = !!p.autoStart;
        this.emitState();
        return this.monitor.status();
    },
    'monitor:schedule': function (p) {
        this.monitor.schedule(p.config, p.startTime);
        if (p.autoStart !== undefined) this.state.monitorAutoStart = !!p.autoStart;
        this.emitState();
        return this.monitor.status();
    },
    'monitor:startNow': function () {
        this.monitor.startNow();
        this.emitState();
        return this.monitor.status();
    },
    'monitor:stop': function () {
        this.monitor.stop('manual');
        this.emitState();
        return this.monitor.status();
    },
    'monitor:cancelSchedule': function () {
        this.monitor.cancelSchedule();
        this.emitState();
        return this.monitor.status();
    },
    'monitor:setAutoStart': function (p) {
        this.state.monitorAutoStart = !!p.enabled;
        this.emitState();
        return { ok: true };
    },
    // 用尚未保存的档案草稿预览某个模板的投稿信息（没有模板时预览今天）
    'render:preview': function (p) {
        const key = p.key || this.viewKeys()[0] || todayYmd();
        return this.renderDate(key, p.profile || null);
    },
};

module.exports = { Core, defaultState, defaultProfile, DEFAULT_SETTINGS, validateFields, formatSubmitError, hashId, tplKey, isUploading };
