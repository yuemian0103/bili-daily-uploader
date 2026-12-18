'use strict';

// 文件夹监控：按设定间隔轮询文件夹，把“大小已稳定”的新视频自动加入日期模板、检测，
// 并按配置自动投稿。功能与 biliup-app-new 的 FloderWatch 对应，另外接上了日期分组、
// 上传前检测与自动修复。

const fs = require('fs');
const path = require('path');
const { isVideoFile } = require('./media/probe');

const DEFAULTS = {
    folders: [],
    intervalSec: 60,
    stableCount: 3,
    maxEmptyChecks: 5,
    recursive: false,
    onlyNew: true,
    minFileSizeMb: 0,
    ignoreRegex: '',
    autoUpload: true,
    uploadMode: 'single',
    autoFix: true,
    profileId: null,
};

function clamp(n, min, max, fallback) {
    const v = Number(n);
    if (!Number.isFinite(v)) return fallback;
    return Math.max(min, Math.min(max, Math.round(v)));
}

function normalizeConfig(input) {
    const c = Object.assign({}, DEFAULTS, input || {});
    c.folders = Array.isArray(c.folders) ? c.folders.map((s) => String(s).trim()).filter(Boolean) : [];
    c.intervalSec = clamp(c.intervalSec, 5, 3600, 60);
    c.stableCount = clamp(c.stableCount, 0, 5, 3);
    c.maxEmptyChecks = clamp(c.maxEmptyChecks, 1, 20, 5);
    c.minFileSizeMb = Math.max(0, Number(c.minFileSizeMb) || 0);
    c.ignoreRegex = String(c.ignoreRegex || '');
    c.uploadMode = c.uploadMode === 'multi' ? 'multi' : 'single';
    for (const k of ['recursive', 'onlyNew', 'autoUpload', 'autoFix']) c[k] = !!c[k];
    return c;
}

/** 列出文件夹里的视频文件（不递归时只有一层，递归时最深 20 层）。 */
function listVideoFiles(folder, recursive, depthLimit = 20) {
    const out = [];
    const walk = (dir, depth) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            if (e.name.startsWith('.') || e.name.startsWith('$')) continue;
            const full = path.join(dir, e.name);
            if (e.isDirectory()) {
                if (recursive && depth < depthLimit) walk(full, depth + 1);
            } else if (e.isFile() && isVideoFile(e.name)) {
                out.push(full);
            }
        }
    };
    walk(folder, 0);
    return out;
}

function parentsOf(file, levels = 3) {
    const out = [];
    let cur = path.dirname(file);
    for (let i = 0; i < levels; i++) {
        const base = path.basename(cur);
        if (!base) break;
        out.push(base);
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    return out;
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

function sizeOf(file) {
    try {
        return fs.statSync(file).size;
    } catch {
        return -1;
    }
}

class FolderMonitor {
    constructor(core) {
        this.core = core;
        this.session = 0;
        this.timer = null;
        this.config = normalizeConfig({});
        this.running = false;
        this.waiting = false;
        this.startAt = 0;
        this.round = 0;
        this.emptyRounds = 0;
        this.addedIds = [];
        this.addedFiles = [];
        this.lastResult = null;
        this.lastError = null;
        this.nextCheckAt = 0;
        this.startedAt = 0;
        this.finishedAt = 0;
        this.lastMessage = '';
        this.sizeHistory = new Map();
        this.baseline = new Map();
        this.tracked = new Set();
    }

    /** 开始监控（立即）。 */
    start(input) {
        const config = normalizeConfig(input);
        if (!config.folders.length) throw new Error('请先选择要监控的文件夹');
        for (const f of config.folders) {
            if (!fs.existsSync(f) || !fs.statSync(f).isDirectory()) throw new Error(`文件夹不存在：${f}`);
        }
        if (config.autoUpload && !this.core.login) throw new Error('启用了自动提交，请先登录 B 站');
        if (config.ignoreRegex) {
            try {
                new RegExp(config.ignoreRegex, 'i');
            } catch (e) {
                throw new Error('文件名过滤的正则表达式语法有误');
            }
        }
        this.config = config;
        this.core.state.monitorSettings = Object.assign({}, config);
        this.core.emitState();
        this.startNow();
    }

    /** 定时开始。 */
    schedule(input, startTime) {
        const config = normalizeConfig(input);
        if (!config.folders.length) throw new Error('请先选择要监控的文件夹');
        const at = new Date(startTime).getTime();
        if (!Number.isFinite(at) || at <= Date.now()) throw new Error('开始时间必须晚于当前时间');
        if (config.autoUpload && !this.core.login) throw new Error('启用了自动提交，请先登录 B 站');
        this.stop('rescheduled', true);
        this.config = config;
        this.core.state.monitorSettings = Object.assign({}, config);
        this.waiting = true;
        this.startAt = at;
        this.session++;
        this.timer = setTimeout(() => this.startNow(), at - Date.now());
        this.core.log('info', `文件夹监控：已设置定时开始，${new Date(at).toLocaleString('zh-CN', { hour12: false })} 开始`);
        this.core.emitState();
    }

    startNow() {
        if (this.running) return;
        clearTimeout(this.timer);
        this.timer = null;
        this.waiting = false;
        if (!this.config.folders.length) throw new Error('请先选择要监控的文件夹');
        this.running = true;
        this.session++;
        this.round = 0;
        this.emptyRounds = 0;
        this.addedIds = [];
        this.addedFiles = [];
        this.lastResult = null;
        this.lastError = null;
        this.startedAt = Date.now();
        this.finishedAt = 0;
        this.sizeHistory.clear();
        this.baseline.clear();
        this.tracked.clear();
        if (this.config.onlyNew) {
            // 记下开始前就已经存在的文件及其大小；之后大小没变的一律忽略
            for (const f of this.config.folders) {
                for (const file of listVideoFiles(f, this.config.recursive)) {
                    try {
                        this.baseline.set(file, fs.statSync(file).size);
                    } catch {
                        /* 读不到就当作新文件 */
                    }
                }
            }
        }
        const scope = this.config.recursive ? '，包含子文件夹' : '';
        this.core.log('info', `文件夹监控：开始监控 ${this.config.folders.length} 个文件夹${scope}，每 ${this.config.intervalSec} 秒检测一次`);
        this.core.emitState();
        this.cycle(this.session);
    }

    cancelSchedule() {
        if (!this.waiting) return false;
        clearTimeout(this.timer);
        this.timer = null;
        this.waiting = false;
        this.session++;
        this.core.log('info', '文件夹监控：已取消定时开始');
        this.core.emitState();
        return true;
    }

    stop(reason = 'manual', silent = false) {
        clearTimeout(this.timer);
        this.timer = null;
        const wasActive = this.running || this.waiting;
        this.running = false;
        this.waiting = false;
        this.session++;
        if (wasActive && !silent) {
            const text = reason === 'done' ? this.lastMessage || '监控结束' : reason === 'error' ? this.lastError || '监控失败' : '已停止文件夹监控';
            this.lastMessage = text;
            this.core.log(reason === 'error' ? 'error' : 'info', `文件夹监控：${text}${this.addedFiles.length ? `（共添加 ${this.addedFiles.length} 个视频）` : ''}`);
            this.core.emitState();
        }
    }

    ignored(name) {
        if (!this.config.ignoreRegex) return false;
        try {
            return new RegExp(this.config.ignoreRegex, 'i').test(name);
        } catch {
            return false;
        }
    }

    /** 扫描一次，返回 { stableFiles, pending, newFiles }。 */
    scan() {
        const cfg = this.config;
        const all = new Map();
        for (const folder of cfg.folders) {
            for (const file of listVideoFiles(folder, cfg.recursive)) all.set(file, true);
        }
        const videos = Object.values(this.core.state.videos);
        const known = new Set(videos.map((v) => path.resolve(v.path)));
        // 自动修复生成的文件（xxx.修复.flv）是软件自己产生的，不能再当成新视频
        const generated = new Set(videos.map((v) => v.fixedPath).filter(Boolean).map((p) => path.resolve(p)));
        const stableFiles = [];
        const newFiles = [];
        let pending = 0;
        const minBytes = cfg.minFileSizeMb * 1048576;
        const regex = cfg.ignoreRegex ? new RegExp(cfg.ignoreRegex, 'i') : null;
        const sorted = [...all.keys()].sort((a, b) => path.basename(a).localeCompare(path.basename(b), 'zh-Hans-CN-u-kn'));
        for (const file of sorted) {
            if (this.tracked.has(file)) continue;
            if (known.has(path.resolve(file)) || generated.has(path.resolve(file))) continue;
            let size;
            try {
                size = fs.statSync(file).size;
            } catch {
                continue;
            }
            const base = this.baseline.get(file);
            if (base !== undefined && base === size) continue; // 监控开始前就有、且没再变化
            if (base !== undefined) this.baseline.delete(file);
            newFiles.push(path.basename(file));
            if (size <= 1024) {
                pending++;
                continue;
            }
            if (size < minBytes) continue;
            if (regex && regex.test(path.basename(file))) continue; // 命中过滤规则：只监控、不添加
            // “连续 N 次检测大小不变”= 要连续 N+1 次看到同一个大小（第一次只是记录初始大小）
            const h = this.sizeHistory.get(file) || [];
            h.push(size);
            if (h.length > cfg.stableCount + 1) h.shift();
            this.sizeHistory.set(file, h);
            if (cfg.stableCount === 0 || (h.length >= cfg.stableCount + 1 && h.every((s) => s === h[0]))) {
                stableFiles.push(file);
                this.tracked.add(file);
                this.sizeHistory.delete(file);
            } else {
                pending++;
            }
        }
        return { stableFiles, pending, newFiles };
    }

    async cycle(session) {
        const isActive = () => this.running && session === this.session;
        if (!isActive()) return;
        let newIds = [];
        try {
            const result = this.scan();
            if (!isActive()) return;
            this.lastResult = result;
            this.round++;
            if (result.stableFiles.length) {
                // 没指定档案、而且还是默认的“新主播”档案时，用监控文件夹的名字给它命名（和手动导入文件夹时的行为一致）
                const onlyFolder = this.config.folders.length === 1 ? this.config.folders[0].replace(/[\\/]+$/, '') : '';
                const added = this.core.addFiles(
                    result.stableFiles.map((file) => ({ file, parents: parentsOf(file) })),
                    { profileId: this.config.profileId, hint: onlyFolder ? path.basename(onlyFolder) : undefined }
                );
                newIds = added.added;
                for (const id of newIds) {
                    this.addedIds.push(id);
                    this.addedFiles.push(this.core.state.videos[id].name);
                }
                this.core.emitState();
                if (newIds.length) {
                    this.core.log('info', `文件夹监控：添加了 ${newIds.length} 个新视频（${newIds.map((id) => this.core.state.videos[id].name).join('、')}）`);
                    this.core.enqueueCheck({ ids: newIds });
                }
            }
        } catch (e) {
            if (!isActive()) return;
            this.lastError = `检测文件夹失败：${e.message}`;
            this.core.log('error', `文件夹监控：${this.lastError}`);
            this.stop('error');
            return;
        }
        // 有新文件、或还有没写完的文件，就重新计数
        if (newIds.length || this.lastResult.pending > 0) this.emptyRounds = 0;
        else this.emptyRounds++;
        if (this.config.autoUpload && this.config.uploadMode === 'multi' && newIds.length) this.submitEach(newIds, session);
        this.core.emitState();

        if (this.emptyRounds >= this.config.maxEmptyChecks) {
            await this.finish(session);
            return;
        }
        this.nextCheckAt = Date.now() + this.config.intervalSec * 1000;
        this.core.emitState();
        this.timer = setTimeout(() => this.cycle(session), this.config.intervalSec * 1000);
    }

    async waitUntil(pred, session, timeoutMs = 24 * 3600 * 1000) {
        const end = Date.now() + timeoutMs;
        while (this.running && session === this.session && Date.now() < end) {
            if (pred()) return true;
            await sleep(600);
        }
        return false;
    }

    /** 等一个视频检测完（必要时自动修复），返回它最终是否可以上传。 */
    async makeReady(id, session, attempt = 0) {
        const core = this.core;
        await this.waitUntil(() => {
            const v = core.state.videos[id];
            return v && !v.fixing && v.checkState !== 'checking' && !core.checkQueue.includes(id) && (!core.checkActive || core.checkActive.id !== id);
        }, session);
        const v = core.state.videos[id];
        if (!v) return false;
        // 加入之后文件又变大了：说明当时还没录完（录制中途停顿超过稳定窗口）。等它真正稳定后重新检测，绝不把半截文件传上去
        if (attempt < 5 && sizeOf(v.path) !== v.size) {
            core.log('info', `文件夹监控：${v.name} 还在写入，等大小稳定后重新检测`);
            await this.waitUntilStable(v.path, session);
            if (!this.running || session !== this.session) return false;
            v.size = sizeOf(v.path);
            core.emitState();
            core.enqueueCheck({ ids: [id] });
            return this.makeReady(id, session, attempt + 1);
        }
        if (v.check && v.check.ok) return true;
        if (this.config.autoFix && v.check && !v.check.ok) {
            const r = await core.startFix({ id, method: 'auto' });
            if (r && r.started === false) {
                core.log('error', `文件夹监控：${v.name} ${r.reason}`);
                return false;
            }
            core.log('warn', `文件夹监控：${v.name} ${v.check.summary}，正在自动修复`);
            await this.waitUntil(() => {
                const x = core.state.videos[id];
                return x && !x.fixing;
            }, session);
            return !!(v.check && v.check.ok);
        }
        core.log('error', `文件夹监控：${v.name} ${v.check ? v.check.summary : '还没有检测结果'}，不能上传`);
        return false;
    }

    /** 等一个文件的大小连续 stableCount+1 次检测都不变。 */
    async waitUntilStable(file, session) {
        const need = Math.max(1, this.config.stableCount) + 1;
        let last = -1;
        let same = 0;
        while (this.running && session === this.session) {
            const size = sizeOf(file);
            if (size === last) same++;
            else same = 1;
            last = size;
            if (same >= need) return true;
            await sleep(this.config.intervalSec * 1000);
        }
        return false;
    }

    /** 多稿件模式：每个新视频检测（修复）通过后立刻单独投稿。 */
    async submitEach(ids, session) {
        for (const id of ids) {
            if (!(await this.makeReady(id, session))) {
                const v = this.core.state.videos[id];
                this.core.log('error', `文件夹监控：${v ? v.name : id} 检测不通过，没有自动投稿`);
                continue;
            }
            if (!this.running || session !== this.session) return;
            const v = this.core.state.videos[id];
            this.core.enqueueUpload({ key: this.core.keyOfVideo(v), onlyIds: [id], mode: 'separate' });
            this.core.log('info', `文件夹监控：${v.name} 已加入上传队列`);
        }
    }

    /** 连续几次没有新文件 → 结束；单稿件模式在这里把每个模板（一个主播的一天）的视频合并成一个稿件投稿。 */
    async finish(session) {
        const core = this.core;
        if (this.config.autoUpload && this.config.uploadMode === 'single' && this.addedIds.length) {
            const groups = new Map(); // 模板 → 这个模板里要投稿的视频
            for (const id of this.addedIds) {
                const ok = await this.makeReady(id, session);
                if (!ok) {
                    const v = core.state.videos[id];
                    core.log('error', `文件夹监控：${v ? v.name : id} 检测不通过，没有自动投稿`);
                    continue;
                }
                if (!this.running || session !== this.session) return;
                const key = core.keyOfVideo(core.state.videos[id]);
                if (!groups.has(key)) groups.set(key, []);
                groups.get(key).push(id);
            }
            for (const [key, ids] of groups) {
                core.enqueueUpload({ key, onlyIds: ids, mode: 'multi' });
                core.log('info', `文件夹监控：${core.dayLabel(key)} 的 ${ids.length} 个视频已加入上传队列（合并为一个稿件）`);
            }
        }
        this.lastMessage = this.config.autoUpload ? `连续 ${this.config.maxEmptyChecks} 次检测没有新文件，已自动投稿` : `连续 ${this.config.maxEmptyChecks} 次检测没有新文件，监控结束`;
        this.finishedAt = Date.now();
        this.stop('done');
    }

    status() {
        return {
            running: this.running,
            waiting: this.waiting,
            startAt: this.waiting ? this.startAt : 0,
            config: this.config,
            round: this.round,
            emptyRounds: this.emptyRounds,
            nextCheckAt: this.running ? this.nextCheckAt : 0,
            startedAt: this.startedAt,
            addedFiles: this.addedFiles.slice(),
            lastResult: this.lastResult ? { stableFiles: this.lastResult.stableFiles.map((f) => path.basename(f)), newFiles: this.lastResult.newFiles, pending: this.lastResult.pending } : null,
            lastError: this.lastError,
            lastMessage: this.lastMessage,
        };
    }
}

module.exports = { FolderMonitor, normalizeConfig, listVideoFiles, MONITOR_DEFAULTS: DEFAULTS };
