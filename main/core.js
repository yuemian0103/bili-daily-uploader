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
    proxy: '',
};

const RATE_LIMIT_WAITS = [60, 180, 600];

function uid() {
    return crypto.randomBytes(6).toString('hex');
}

function hashId(s) {
    return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
}

function naturalCompare(a, b) {
    return String(a).localeCompare(String(b), 'zh-Hans-CN-u-kn', { numeric: true, sensitivity: 'base' });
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

function defaultProfile(name) {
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
        isOnlySelf: 0,
        openElec: 0,
        upCloseReply: 0,
        upCloseDanmu: 0,
        scheduleHours: 0,
    };
}

function defaultState() {
    return { version: 1, settings: { ...DEFAULT_SETTINGS }, profiles: {}, profileOrder: [], currentProfileId: null, account: null, videos: {}, templates: {}, history: {} };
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
        this.stateFile = path.join(opts.dataDir, 'state.json');
        this.state = this.loadState() || defaultState();
        this.state.settings = Object.assign({}, DEFAULT_SETTINGS, this.state.settings || {});
        this.login = this.credentials.load();
        // 多账号仓库：{ accounts: { uid: { account, uid } }, activeUid }（内存缓存，凭证本体在 credentials 里）
        this.accountsMeta = this.loadAccountsMeta();
        this.logs = [];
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
            // 推给界面的是 publicState（带 dates / runtime / summary），和 state:get 保持一致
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

    /** 对外的状态：在原始状态上补充每个日期的统计与渲染好的投稿信息，界面直接使用。 */
    publicState() {
        const view = structuredClone(this.state);
        view.dates = this.viewDates();
        for (const date of view.dates) {
            const t = view.templates[date];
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
            t.rendered = this.renderDate(date);
            if (t.upload) t.upload.active = !!(this.uploadActive && this.uploadActive.date === date && t.upload.state === 'running');
        }
        view.runtime = {
            checkActive: this.checkActive ? this.checkActive.id : null,
            checkQueued: this.checkQueue.length,
            uploadQueue: this.uploadQueue.slice(),
            uploadActive: this.uploadActive ? this.uploadActive.date : null,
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
        p = defaultProfile(name);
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

    addToDate(video, date, profileId) {
        const t = this.state.templates[date];
        if (t) {
            if (!t.videos.includes(video.id)) t.videos.push(video.id);
        } else {
            this.state.templates[date] = { date, profileId: profileId || this.state.currentProfileId, overrides: null, videos: [video.id], upload: null, createdAt: Date.now() };
        }
    }

    sortDay(date) {
        const t = this.state.templates[date];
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

    /** 把一组文件加入状态：解析日期、归入对应日期模板。返回 { added: [id], dates, skipped }。
     * 主播档案自动识别：录播软件通常按「主播名/录像文件」建目录。每个文件按其直接父文件夹名
     * 去匹配已有档案（名字相同就复用，包括最初被文件夹命名的那个默认档案）；
     * 匹配不到就自动新建一个同名档案——一次拖入多个主播的文件夹时各自归档，不用手动改。 */
    addFiles(entries, options = {}) {
        const settings = this.state.settings;
        const profileCache = new Map(); // 文件夹名 → 档案
        const profileFor = (folderName) => {
            if (!folderName) return options.profileId && this.state.profiles[options.profileId] ? this.state.profiles[options.profileId] : this.ensureProfile(options.hint);
            if (profileCache.has(folderName)) return profileCache.get(folderName);
            let p = Object.values(this.state.profiles).find((x) => x.name === folderName);
            if (!p) {
                p = defaultProfile(folderName);
                this.state.profiles[p.id] = p;
                this.state.profileOrder.push(p.id);
                if (!this.state.currentProfileId) this.state.currentProfileId = p.id;
            }
            profileCache.set(folderName, p);
            return p;
        };
        const added = [];
        let skipped = 0;
        const dates = new Set();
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
            const key = st.size + ':' + path.basename(file);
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
                history: this.state.history[key] || null,
                watched: !!options.watched,
            };
            this.state.videos[id] = video;
            // 主播档案：优先从文件名识别（录播软件常把主播名写在日期前，如
            // 「斗鱼-七哥张琪格-2023-04-05 ...」）；文件名里没有主播名（日期打头）
            // 时回退到直接父文件夹名，保持原来按文件夹识别的行为。
            const folderName = parents && parents.length ? parents[0] : options.hint;
            const streamer = dateparse.guessStreamerFromFileName(path.basename(file));
            this.addToDate(video, resolved.date, profileFor(streamer || folderName).id);
            dates.add(resolved.date);
            added.push(id);
        }
        for (const d of dates) this.sortDay(d);
        return { added, dates: [...dates].sort().reverse(), skipped };
    }

    import_(params) {
        const { paths } = params;
        if (!Array.isArray(paths) || !paths.length) return { added: 0, dates: [] };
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
        this.log('info', '导入了 ' + r.added.length + ' 个视频，分成 ' + r.dates.length + ' 个日期' + (r.skipped ? '，' + r.skipped + ' 个已存在' : ''));
        for (const d of r.dates) this.maybeAutoFlow(d);
        return { added: r.added.length, dates: r.dates, skipped: r.skipped };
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

    /** 这一天还有视频在检测/修复队列里时，不能提前上传。 */
    dateAutomationBusy(date) {
        const t = this.state.templates[date];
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

    /** 检测/修复完成后调用：该修的自动修，修好且整日就绪的自动上传。 */
    maybeAutoFlow(date) {
        const s = this.state.settings || {};
        if (!s.autoAll && !s.autoFixOnAdd && !s.autoUploadOnDone) return;
        const dates = date ? [date] : this.viewDates();
        for (const d of dates) {
            const t = this.state.templates[d];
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
            if (this.dateAutomationBusy(d)) continue;
            if (t.upload && ['running', 'queued', 'done'].includes(t.upload.state)) continue;
            // 文件夹监控会按自己的批次投稿，避免两边重复提交同一天
            const mt = this.monitor && this.monitor.status ? this.monitor.status() : null;
            if (mt && (mt.running || mt.waiting) && t.videos.some((id) => this.state.videos[id] && this.state.videos[id].watched)) continue;
            const problem = this.validateForUpload(d, null);
            if (problem) continue;
            if (!this.login) {
                this._autoNoLoginNoticed = this._autoNoLoginNoticed || new Set();
                if (!this._autoNoLoginNoticed.has(d)) {
                    this._autoNoLoginNoticed.add(d);
                    this.log('warn', `${d}：已自动检测到可投稿，但还没有登录 B 站，暂不自动上传`);
                }
                continue;
            }
            if (this._autoNoLoginNoticed) this._autoNoLoginNoticed.delete(d);
            this.log('info', `全自动：${d} 检测/修复通过，正在自动上传`);
            try {
                this.startUpload({ dates: [d] });
            } catch (e) {
                this.log('error', `全自动：${d} 自动上传失败：${e.message}`);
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

    /** 计算某个日期模板的投稿信息（标题、简介、标签、分P 等）。 */
    renderDate(date, profileOverride) {
        const t = this.state.templates[date] || { date, profileId: this.state.currentProfileId, overrides: null, videos: [] };
        const profile = profileOverride || this.getProfile(t.profileId) || this.ensureProfile();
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
            partTitles: videos.map((v) => (profile.partTitleTemplate ? r(profile.partTitleTemplate, { n: all.indexOf(v) + 1 }) : v.name.replace(/\.[^.]+$/, ''))),
            separateTitles: videos.map((v, i) => r(profile.separateTitleTemplate, { n: i + 1 })),
            overridden: Object.keys(o),
            unknownPlaceholders: [...unknown],
            profileName: profile.name,
            profileId: profile.id,
        };
        return out;
    }

    // ------------------------------------------------------------ 检测 ------------------------------------------------------------
    enqueueCheck({ ids, date, all } = {}) {
        let list = [];
        if (Array.isArray(ids)) list = ids;
        else if (date) list = (this.state.templates[date] || { videos: [] }).videos.slice();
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
            this.maybeAutoFlow(video.date);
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
            this.maybeAutoFlow(video.date);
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
    validateForUpload(date, onlyIds) {
        const t = this.state.templates[date];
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

    /** 把一个日期加入上传队列。onlyIds 指定只传其中几个视频，mode 强制投稿方式（文件夹监控用）。 */
    enqueueUpload(job) {
        const t = this.state.templates[job.date];
        if (!t || !Array.isArray(job.onlyIds) || !job.onlyIds.length) return false;
        job.id = uid();
        job.state = 'queued';
        job.startedAt = Date.now();
        this.uploadQueue.push(job);
        // 同一日期已有任务在上传时，界面上继续显示正在传的那个
        if (!(this.uploadActive && this.uploadActive.date === job.date)) {
            t.upload = { id: job.id, state: 'queued', error: null, startedAt: Date.now(), finishedAt: null, results: [], bvc: [], current: null, onlyIds: job.onlyIds };
        }
        this.runUpload();
        return true;
    }

    startUpload(params) {
        const dates = (params.dates || []).filter((d) => this.state.templates[d]);
        if (!this.login) throw new Error('请先登录 B 站');
        const accepted = [];
        for (const date of dates) {
            const existing = this.state.templates[date].upload;
            if (existing && ['running', 'queued'].includes(existing.state)) continue;
            const problem = this.validateForUpload(date, null);
            if (problem) {
                this.state.templates[date].upload = { state: 'failed', error: problem, startedAt: Date.now(), finishedAt: Date.now(), results: [], bvc: [] };
                this.log('warn', date + '：' + problem + '，未加入上传队列');
                continue;
            }
            const job = { id: uid(), date, onlyIds: null, mode: null, state: 'queued', startedAt: Date.now() };
            this.uploadQueue.push(job);
            this.state.templates[date].upload = { id: job.id, state: 'queued', error: null, startedAt: Date.now(), finishedAt: null, results: [], bvc: [], current: null, onlyIds: null };
            accepted.push(date);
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
            const t = this.state.templates[job.date];
            if (!t || job.state !== 'queued') continue;
            this.uploadActive = { date: job.date, abort: new AbortController(), onlyIds: job.onlyIds, mode: job.mode };
            const record = { id: job.id, state: 'running', error: null, startedAt: Date.now(), finishedAt: null, results: [], bvc: [], current: null, onlyIds: job.onlyIds || null };
            t.upload = record;
            this.emitState();
            try {
                await this.uploadDate(job.date, this.uploadActive.abort.signal, job);
            } catch (e) {
                if (pipeline.isAborted(e)) {
                    record.state = 'cancelled';
                    record.error = '已取消';
                } else {
                    record.state = 'failed';
                    record.error = e.message;
                    this.log('error', job.date + ' 上传失败：' + e.message);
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

    async uploadOneVideo(video, signal, date) {
        const filePath = video.fixedPath || video.path;
        const started = Date.now();
        let lastTick = { at: Date.now(), bytes: 0 };
        let speed = null;
        const onProgress = ({ uploaded, total }) => {
            const now = Date.now();
            if (now - lastTick.at > 800) {
                speed = ((uploaded - lastTick.bytes) / Math.max(1, now - lastTick.at)) * 1000;
                lastTick = { at: now, bytes: uploaded };
            }
            this.emitProgress({ kind: 'upload', videoId: video.id, date, ratio: total ? uploaded / total : 0, uploaded, total, speed });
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
                    this.emitProgress({ kind: 'upload-wait', date, videoId: video.id, seconds: wait, attempt });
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

    async uploadDate(date, signal, jobInfo = {}) {
        const t = this.state.templates[date];
        const info = this.renderDate(date);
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
                const r = await this.uploadOneVideo(v, signal, date);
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
            this.log('info', `${date} 投稿成功：${res.bvid}`);
        } else {
            for (let i = 0; i < candidates.length; i++) {
                const v = candidates[i];
                job.current = v.id;
                this.emitState();
                const r = await this.uploadOneVideo(v, signal, date);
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
        const { date } = params;
        const idx = this.uploadQueue.map((j) => j.date).indexOf(date);
        if (idx >= 0) {
            const [job] = this.uploadQueue.splice(idx, 1);
            const t = this.state.templates[date];
            if (t && t.upload && t.upload.id === job.id) {
                t.upload.state = 'cancelled';
                t.upload.error = '已取消';
                t.upload.finishedAt = Date.now();
            }
            this.emitState();
            return { ok: true };
        }
        if (this.uploadActive && this.uploadActive.date === date) {
            this.uploadActive.abort.abort();
            return { ok: true };
        }
        return { ok: false };
    }

    clearUploadState(params) {
        const t = this.state.templates[params.date];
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
            profile = defaultProfile(patch.name);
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
        delete this.state.profiles[p.id];
        this.state.profileOrder = this.state.profileOrder.filter((x) => x !== p.id);
        if (this.state.currentProfileId === p.id) this.state.currentProfileId = this.state.profileOrder[0] || null;
        const fallback = this.state.profileOrder[0] || null;
        for (const date of Object.keys(this.state.templates)) {
            if (this.state.templates[date].profileId === p.id) this.state.templates[date].profileId = fallback;
        }
        this.emitState();
        return { ok: true };
    },
    'profiles:select': function (p) {
        this.state.currentProfileId = p.id;
        this.emitState();
        return { ok: true };
    },
    /** 按视频文件名重新识别各日期的主播档案（修复旧数据里档案名是文件夹名的情况）。
     * 每个日期取该日期下出现最多的文件名主播名，建/复用同名档案并重新绑定。
     * 文件名里识别不出主播名（日期打头等）的日期保持原样。 */
    'profiles:reidentify': function () {
        const cache = new Map();
        const profileFor = (name) => {
            if (cache.has(name)) return cache.get(name);
            let p = Object.values(this.state.profiles).find((x) => x.name === name);
            if (!p) {
                p = defaultProfile(name);
                this.state.profiles[p.id] = p;
                this.state.profileOrder.push(p.id);
                if (!this.state.currentProfileId) this.state.currentProfileId = p.id;
            }
            cache.set(name, p);
            return p;
        };
        let changed = 0;
        const details = [];
        const abandoned = new Set(); // 被改绑前指向的旧档案，识别完若没任何日期再用就清掉
        for (const [date, t] of Object.entries(this.state.templates)) {
            const counts = new Map();
            for (const id of t.videos) {
                const v = this.state.videos[id];
                if (!v) continue;
                const name = dateparse.guessStreamerFromFileName(v.name);
                if (name) counts.set(name, (counts.get(name) || 0) + 1);
            }
            if (!counts.size) continue; // 这天识别不出主播名，保持原样
            let best = null;
            let bestN = -1;
            for (const [name, n] of counts) {
                if (n > bestN) { best = name; bestN = n; }
            }
            const profile = profileFor(best);
            const before = t.profileId;
            t.profileId = profile.id;
            if (before !== profile.id) {
                changed++;
                details.push({ date, name: best });
                if (before) abandoned.add(before);
            }
        }
        // 清理被腾空的旧档案（如「视频下载」这种文件夹名档案）。
        // 只清理确实因本次改绑而不再被任何日期引用的档案，不会动用户手动建的空档案。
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
        for (const id of p.ids || []) {
            const v = this.state.videos[id];
            if (!v) continue;
            if (this.fixJobs.has(id)) this.fixJobs.get(id).abort.abort();
            this.checkQueue = this.checkQueue.filter((x) => x !== id);
            const t = this.state.templates[v.date];
            if (t) {
                t.videos = t.videos.filter((x) => x !== id);
                if (!t.videos.length && (!t.upload || ['failed', 'cancelled'].includes(t.upload.state))) delete this.state.templates[v.date];
            }
            delete this.state.videos[id];
            removed++;
        }
        this.emitState();
        return { removed };
    },
    'videos:move': function (p) {
        const date = p.date;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw new Error('日期格式应为 YYYY-MM-DD');
        let moved = 0;
        for (const id of p.ids || []) {
            const v = this.state.videos[id];
            if (!v || v.date === date) continue;
            const old = this.state.templates[v.date];
            if (old) {
                old.videos = old.videos.filter((x) => x !== id);
                if (!old.videos.length && (!old.upload || ['failed', 'cancelled'].includes(old.upload.state))) delete this.state.templates[v.date];
            }
            v.date = date;
            this.addToDate(v, date, this.state.currentProfileId);
            moved++;
        }
        this.sortDay(date);
        this.emitState();
        return { moved };
    },
    'videos:reorder': function (p) {
        const t = this.state.templates[p.date];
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
            const t = this.state.templates[v.date];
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
        // 文件名变化不影响日期分组：日期来自文件名里的日期字段，前缀里没有日期的话原样保留；
        // 前缀带 {date} 时也和原文件名日期一致，无需重新分组。但排序键里的文件顺序可能变化，重新排一遍。
        const dates = new Set();
        for (const r of results) {
            const v = this.state.videos[r.id];
            if (v) dates.add(v.date);
        }
        for (const d of dates) this.sortDay(d);
        this.emitState();
        if (errors.length) this.log('warn', `批量重命名：${renamed} 个成功${errors.length ? `，${errors.length} 个失败：${errors[0]}` : ''}`);
        else this.log('info', `批量重命名：${replaceOld ? `把旧前缀「${oldTpl}」换成` : '给'} ${renamed} 个视频的文件名${replaceOld ? '' : `加了前缀「${tpl}」`}`);
        return { ok: errors.length === 0, renamed, results, errors };
    },
    'template:remove': function (p) {
        const t = this.state.templates[p.date];
        if (!t) return { ok: false };
        if (t.upload && (t.upload.state === 'running' || t.upload.state === 'queued')) throw new Error('这个日期正在上传，请先取消');
        for (const id of t.videos) delete this.state.videos[id];
        delete this.state.templates[p.date];
        this.emitState();
        return { ok: true };
    },
    // 一键清空：把所有日期从列表里移除（不动硬盘上的文件）。正在上传/排队的日期保留，返回跳过的日期。
    'templates:removeAll': function () {
        const skipped = [];
        let removedDates = 0;
        let removedVideos = 0;
        for (const date of Object.keys(this.state.templates)) {
            const t = this.state.templates[date];
            if (t.upload && (t.upload.state === 'running' || t.upload.state === 'queued')) {
                skipped.push(date);
                continue;
            }
            removedVideos += t.videos.length;
            for (const id of t.videos) delete this.state.videos[id];
            delete this.state.templates[date];
            removedDates++;
        }
        this.emitState();
        this.log('info', `已清空列表：移除 ${removedDates} 个日期、${removedVideos} 个视频${skipped.length ? `（${skipped.join('、')} 正在上传，已保留）` : ''}`);
        return { ok: true, removedDates, removedVideos, skipped };
    },
    'template:update': function (p) {
        const t = this.state.templates[p.date];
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
        const t = this.state.templates[p.date];
        if (!t) return { ok: false };
        t.overrides = null;
        this.emitState();
        return { ok: true };
    },
    'template:setProfile': function (p) {
        const t = this.state.templates[p.date];
        if (!t || !this.state.profiles[p.profileId]) return { ok: false };
        t.profileId = p.profileId;
        this.emitState();
        return { ok: true };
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
    // 用尚未保存的档案草稿预览某个日期的投稿信息
    'render:preview': function (p) {
        const date = p.date || this.viewDates()[0] || new Date().toLocaleDateString('sv-SE');
        return this.renderDate(date, p.profile || null);
    },
};

Core.prototype.viewDates = function () {
    return Object.keys(this.state.templates).sort().reverse();
};

module.exports = { Core, defaultState, defaultProfile, DEFAULT_SETTINGS, validateFields, formatSubmitError, hashId };
