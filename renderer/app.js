/* 分日投稿助手 — 界面逻辑（Vue 3 全局构建，无需打包）。
 * 图标路径来自 Feather Icons（MIT）。 */
(function () {
    'use strict';

    const { createApp, nextTick } = Vue;
    const bridge = window.biliDaily;

    const FIELD_KEYS = [
        'title', 'desc', 'tag', 'tid', 'copyright', 'source', 'cover', 'dynamic', 'mode',
        'noReprint', 'isOnlySelf', 'upCloseReply', 'upCloseDanmu', 'scheduleHours',
    ];
    const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const JUMP_OPTIONS = [
        { value: 300, label: '严格 · 300 毫秒' },
        { value: 500, label: '推荐 · 500 毫秒（与录播姬修复工具一致）' },
        { value: 1000, label: '宽松 · 1000 毫秒' },
        { value: 2000, label: '很宽松 · 2000 毫秒' },
    ];
    const LINE_OPTIONS = ['auto', 'bda2', 'bldsa', 'tx', 'txa', 'alia', 'cnbd', 'cnbldsa', 'andsa', 'antx', 'cntx', 'akbd', 'estx'];
    const PLACEHOLDERS = [
        { key: 'streamer', tip: '主播名' },
        { key: 'date', tip: '日期 2025-11-30' },
        { key: 'date_cn', tip: '2025年11月30日' },
        { key: 'date_short', tip: '11-30' },
        { key: 'month_day', tip: '11月30日' },
        { key: 'weekday', tip: '星期日' },
        { key: 'year', tip: '年份' },
        { key: 'month', tip: '月' },
        { key: 'day', tip: '日' },
        { key: 'count', tip: '视频个数' },
        { key: 'n', tip: '第几个（独立投稿用）' },
        { key: 'total', tip: '总数' },
        { key: 'duration', tip: '总时长' },
        { key: 'start_time', tip: '开始时间' },
        { key: 'end_time', tip: '结束时间' },
        { key: 'parts', tip: '分P列表' },
        { key: 'title', tip: '直播标题（在档案里填）' },
        { key: 'room', tip: '房间号' },
    ];

    const ICONS = {
        check: '<polyline points="20 6 9 17 4 12"/>',
        x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
        alert: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
        info: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
        settings: '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
        upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
        import: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
        folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
        refresh: '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
        trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
        external: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>',
        film: '<rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18"/><line x1="7" y1="2" x2="7" y2="22"/><line x1="17" y1="2" x2="17" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="2" y1="7" x2="7" y2="7"/><line x1="2" y1="17" x2="7" y2="17"/><line x1="17" y1="17" x2="22" y2="17"/><line x1="17" y1="7" x2="22" y2="7"/>',
        calendar: '<rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>',
        play: '<polygon points="5 3 19 12 5 21 5 3"/>',
        user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
        edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>',
        tool: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
        clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
        'chevron-down': '<polyline points="6 9 12 15 18 9"/>',
        'arrow-up': '<line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/>',
        'arrow-down': '<line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/>',
        'arrow-right': '<line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>',
        list: '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>',
        plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
        help: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
        shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
        scan: '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><line x1="7" y1="12" x2="17" y2="12"/>',
        logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
        restore: '<polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>',
        zap: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
        move: '<polyline points="15 14 20 9 15 4"/><path d="M4 20v-7a4 4 0 0 1 4-4h12"/>',
        copy: '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
        image: '<rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>',
    };

    async function api(method, params) {
        const r = await bridge.invoke(method, params);
        if (!r || !r.ok) throw new Error((r && r.error) || '调用失败');
        return r.data;
    }

    const pad = (n) => String(n).padStart(2, '0');
    // 能修的才给修复按钮：读不出来的文件（没写完 / 损坏）重新压制也没用
    const isFixable = (v) => {
        if (!v || !v.check || v.check.ok) return false;
        return !(v.check.issues || []).some((i) => i.severity === 'error' && i.fixable === false);
    };
    const fmtSize = (n) => {
        const v = Number(n) || 0;
        if (v >= 1073741824) return `${(v / 1073741824).toFixed(2)} GB`;
        if (v >= 1048576) return `${(v / 1048576).toFixed(1)} MB`;
        return `${Math.max(1, Math.round(v / 1024))} KB`;
    };
    const fmtSpeed = (bps) => {
        const v = Number(bps);
        if (!Number.isFinite(v) || v <= 0) return '';
        if (v >= 1048576) return `${(v / 1048576).toFixed(1)} MB/s`;
        return `${(v / 1024).toFixed(0)} KB/s`;
    };
    const fmtClock = (ms) => {
        if (ms === null || ms === undefined || !Number.isFinite(ms)) return '';
        const s = Math.max(0, Math.floor(Math.abs(ms) / 1000));
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const ss = s % 60;
        return h ? `${h}:${pad(m)}:${pad(ss)}` : `${pad(m)}:${pad(ss)}`;
    };
    const fmtDuration = (ms) => {
        if (ms === null || ms === undefined || !Number.isFinite(ms)) return '待检测';
        const total = Math.round(ms / 1000);
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        return h ? `${h} 小时 ${pad(m)} 分` : m ? `${m} 分 ${pad(s)} 秒` : `${s} 秒`;
    };
    const fmtAmount = (ms) => {
        const a = Math.abs(Number(ms) || 0);
        if (a < 1000) return `${a.toFixed(0)} 毫秒`;
        if (a < 60000) return `${(a / 1000).toFixed(1)} 秒`;
        return fmtClock(a);
    };
    const weekday = (date) => WEEKDAYS[new Date(`${date}T00:00:00`).getDay()] || '';
    const monthDay = (date) => {
        const [, m, d] = String(date).split('-');
        return `${Number(m)}月${Number(d)}日`;
    };
    const videoDuration = (v) => (v && v.check && v.check.stats && Number.isFinite(v.check.stats.durationMs) ? v.check.stats.durationMs : null);

    function blankForm() {
        return {
            title: '', desc: '', tag: '', tid: 21, copyright: 1, source: '', cover: '', dynamic: '', mode: 'multi',
            noReprint: 0, isOnlySelf: 0, upCloseReply: 0, upCloseDanmu: 0, scheduleHours: 0,
        };
    }

    function blankSettings() {
        return {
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
            newProfileOnlySelf: 0,
            proxy: '',
        };
    }

    const blankPicker = () => ({
        path: '',
        parent: '',
        dirs: [],
        files: [],
        roots: [],
        suggested: [],
        pathInput: '',
        title: '',
        mode: 'pick', // import：点文件导入 / 选整个文件夹导入；pick：把选中的路径交给 onPick
        fileKind: 'video', // 列表里显示哪类文件：video / image
        returnModal: null,
        onPick: null,
        loading: false,
        error: '',
    });

    /** 把文字复制到剪贴板。用 http 访问 NAS 时没有 navigator.clipboard，退回到老的 execCommand。 */
    async function copyText(text) {
        try {
            if (navigator.clipboard && window.isSecureContext) {
                await navigator.clipboard.writeText(text);
                return true;
            }
        } catch {
            /* 换下面的办法 */
        }
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;top:0';
        document.body.appendChild(ta);
        ta.select();
        let ok = false;
        try {
            ok = document.execCommand('copy');
        } catch {
            ok = false;
        }
        document.body.removeChild(ta);
        return ok;
    }

    function blankMonitor() {
        return {
            folders: [],
            intervalSec: 60,
            stableCount: 3,
            maxEmptyChecks: 5,
            recursive: false,
            onlyNew: true,
            minFileSizeMb: 0,
            enableIgnore: false,
            ignoreRegex: '',
            autoUpload: true,
            uploadMode: 'single',
            autoFix: true,
            profileId: null,
            delayedStart: false,
            startTime: '',
        };
    }

    function blankProfile() {
        return {
            name: '',
            room: '',
            topicTitle: '',
            titleTemplate: '【{streamer}】{date} 直播录像',
            separateTitleTemplate: '【{streamer}】{date} 直播录像 {n}/{total}',
            descTemplate: '{streamer} {date_cn}（{weekday}）直播录像\n\n{parts}',
            tagsTemplate: '{streamer},直播录像',
            partTitleTemplate: '',
            dynamicTemplate: '',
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

    const app = createApp({
        data() {
            return {
                view: null,
                ready: false,
                // 当前选中的模板（一个主播的一天）的键：日期 + 主播档案
                selectedKey: null,
                progress: {},
                zones: [],
                toolsInfo: null,
                appInfo: null,
                logs: [],
                logOpen: false,
                toasts: [],
                toastSeq: 0,
                modal: null,
                prevModal: null,
                confirmState: null,
                lastTemplateRef: 'tpl_titleTemplate',
                login: { image: null, status: 'idle', message: '', cookieText: '', busy: false, error: '' },
                profileDraft: null,
                profileEditingId: null,
                applyProfileToDate: true,
                profilePreview: null,
                // 顶部“主播档案”下拉列表是否展开
                profileMenuOpen: false,
                monitorDraft: blankMonitor(),
                monitorPathInput: '',
                monitorAutoStartFlag: false,
                regexTest: '',
                now: Date.now(),
                // 网页 / 容器模式
                needAccess: false,
                accessPassword: '',
                accessError: '',
                accessBusy: false,
                accessInfo: null,
                accessForm: { next: '', repeat: '', message: '', ok: false },
                picker: blankPicker(),
                settingsDraft: blankSettings(),
                // 改到其它日期 / 主播：target 是选中的已有模板的键，newDate 是填的新日期（主播不变）
                moveState: { ids: [], target: '', newDate: '' },
                importText: '',
                renameState: null,
                renamePreviewSeq: 0,
                renameBusy: false,
                form: blankForm(),
                dirty: {},
                tagInput: '',
                expanded: {},
                dragOver: false,
                dragDepth: 0, // 拖放进入/离开计数器，避免鼠标经过遮罩内部子元素时误关遮罩
                busy: false,
                moreOpen: false,
                jumpOptions: JUMP_OPTIONS,
                lineOptions: LINE_OPTIONS,
                encoderOptions: [
                    { value: 'auto', label: '自动（优先用显卡）' },
                    { value: 'libx264', label: 'CPU · libx264' },
                    { value: 'h264_nvenc', label: 'NVIDIA · NVENC' },
                    { value: 'h264_qsv', label: 'Intel · QSV' },
                    { value: 'h264_amf', label: 'AMD · AMF' },
                ],
                qualityOptions: [
                    { value: 'fast', label: '快速（文件稍大）' },
                    { value: 'balanced', label: '平衡' },
                    { value: 'quality', label: '高质量（更慢）' },
                ],
                placeholders: PLACEHOLDERS,
                icons: ICONS,
            };
        },

        computed: {
            account() {
                return this.view ? this.view.account : null;
            },
            hasLogin() {
                return !!(this.view && this.view.runtime && this.view.runtime.hasLogin);
            },
            runtimeAccounts() {
                return this.view && this.view.runtime && Array.isArray(this.view.runtime.accounts) ? this.view.runtime.accounts : [];
            },
            activeUid() {
                return this.view && this.view.runtime ? this.view.runtime.activeUid : null;
            },
            // 列表里的模板：一个主播一天一个（日期新的在前，同一天按主播档案的先后）
            templates() {
                if (!this.view || !Array.isArray(this.view.keys)) return [];
                return this.view.keys.map((k) => this.view.templates[k]).filter(Boolean);
            },
            // 每个视频所在的模板（批量重命名预览时要知道视频属于哪个主播）
            videoTemplate() {
                const map = {};
                for (const t of this.templates) for (const id of t.videos) map[id] = t;
                return map;
            },
            current() {
                if (!this.view || !this.selectedKey) return null;
                return this.view.templates[this.selectedKey] || null;
            },
            currentVideos() {
                if (!this.current || !this.view) return [];
                return this.current.videos.map((id) => this.view.videos[id]).filter(Boolean);
            },
            currentProfile() {
                if (!this.current || !this.view) return null;
                return this.view.profiles[this.current.profileId] || null;
            },
            profiles() {
                if (!this.view) return [];
                return this.view.profileOrder.map((id) => this.view.profiles[id]).filter(Boolean);
            },
            totalStats() {
                // days 是不同的日期个数；同一个日期有多个主播时会有多个模板
                const s = { days: 0, templates: 0, videos: 0, problems: 0, unchecked: 0, fixing: 0, uploaded: 0 };
                const dates = new Set();
                for (const t of this.templates) {
                    if (!t.summary || !t.summary.total) continue;
                    dates.add(t.date);
                    s.templates++;
                    s.videos += t.summary.total;
                    s.problems += t.summary.fail;
                    s.unchecked += t.summary.unchecked;
                    s.fixing += t.summary.fixing;
                    if (t.upload && t.upload.state === 'done') s.uploaded++;
                }
                s.days = dates.size;
                return s;
            },
            readyTemplates() {
                return this.templates.filter(
                    (t) =>
                        t.summary &&
                        t.summary.total &&
                        !t.summary.unchecked &&
                        !t.summary.fixing &&
                        !t.summary.fail &&
                        !(t.upload && ['running', 'queued', 'done'].includes(t.upload.state))
                );
            },
            // 列表里有几个主播（决定“批量重命名”要不要显示“所有主播”这一项）
            renameStreamerCount() {
                return new Set(this.templates.map((t) => t.profileId)).size;
            },
            currentProblems() {
                return this.currentVideos.filter((v) => isFixable(v) && !v.fixing);
            },
            // 上传按钮下面那行提示：区分“能修”和“修不了（没写完 / 损坏）”
            failHint() {
                const failing = this.currentVideos.filter((v) => v.check && !v.check.ok);
                if (!failing.length) return '';
                const unfixable = failing.filter((v) => !isFixable(v)).length;
                if (unfixable === failing.length) return `有 ${failing.length} 个视频无法读取（没写完或已损坏），修复不了：请等录制结束后点“重新检测”，或移除后再上传。`;
                if (unfixable) return `有 ${failing.length} 个视频检测不通过，其中 ${unfixable} 个修不了：修好其余的，再重新检测或移除这些文件后才能上传。`;
                return `有 ${failing.length} 个视频检测不通过，修复后才能上传。`;
            },
            tagChips() {
                return String(this.form.tag || '')
                    .split(/[,，\s]+/)
                    .map((s) => s.trim())
                    .filter(Boolean);
            },
            zoneOptions() {
                return this.zones.map((z) => ({ id: z.id, label: String(z.path || z.name).split(' / ').join(' › ') }));
            },
            currentUnknown() {
                return (this.current && this.current.rendered && this.current.rendered.unknownPlaceholders) || [];
            },
            titleCount() {
                return Array.from(String(this.form.title || '')).length;
            },
            descCount() {
                return Array.from(String(this.form.desc || '')).length;
            },
            runtime() {
                return (this.view && this.view.runtime) || {};
            },
            activeUpload() {
                if (!this.view || !this.runtime.uploadActive) return null;
                const t = this.view.templates[this.runtime.uploadActive];
                return t && t.upload ? t : null;
            },
            isElectron() {
                return bridge.platform === 'electron';
            },
            monitor() {
                return (this.view && this.view.runtime && this.view.runtime.monitor) || null;
            },
            regexTestResult() {
                const re = this.monitorDraft.ignoreRegex;
                if (!re) return { ok: false, text: '请输入正则表达式' };
                let rx;
                try {
                    rx = new RegExp(re, 'i');
                } catch {
                    return { ok: false, text: '正则表达式语法错误' };
                }
                const name = String(this.regexTest || '').trim();
                if (!name) return { ok: true, match: false, text: '输入文件名测试忽略结果' };
                return rx.test(name) ? { ok: true, match: true, text: '✓ 将被忽略' } : { ok: true, match: false, text: '✗ 将被监控' };
            },
            checkingCount() {
                return (this.runtime.checkActive ? 1 : 0) + (this.runtime.checkQueued || 0);
            },
            renameIds() {
                if (!this.view || !this.current) return [];
                const scope = (this.renameState && this.renameState.scope) || 'streamer';
                if (scope === 'current') return this.current.videos.slice();
                return this.renameTemplatesOf(scope).flatMap((t) => t.videos);
            },
            renameSamples() {
                // 依赖 renamePreviewSeq 让输入时立刻刷新
                void this.renamePreviewSeq;
                if (!this.renameState || !this.view) return [];
                const out = [];
                for (const id of this.renameIds.slice(0, 4)) {
                    const v = this.view.videos[id];
                    const to = v && this.renameTarget(id);
                    if (v && to) out.push({ id, from: v.name, to });
                }
                return out;
            },
            renamePreviewCount() {
                void this.renamePreviewSeq;
                if (!this.renameState || !this.view) return 0;
                let n = 0;
                for (const id of this.renameIds) if (this.renameTarget(id) && this.renameTarget(id) !== this.view.videos[id].name) n++;
                return n;
            },
        },

        methods: {
            // ------------------------------------------------------------------ 启动与事件
            async boot() {
                // 网页 / 容器模式：先确认访问权限（服务端可能要求访问密码）
                if (bridge.auth) {
                    try {
                        const info = await bridge.auth.info();
                        this.accessInfo = info;
                        if (info.authRequired && !info.dataDir) {
                            this.needAccess = true;
                            return;
                        }
                    } catch (e) {
                        this.toast('连不上服务：' + e.message, 'error');
                        return;
                    }
                }
                this.needAccess = false;
                if (this._offEvent) this._offEvent();
                this._offEvent = bridge.onEvent((e) => this.onEvent(e));
                try {
                    this.view = await api('state:get');
                    this.selectedKey = this.view.keys[0] || null;
                } catch (e) {
                    this.toast(`读取状态失败：${e.message}`, 'error');
                }
                api('zones:get')
                    .then((z) => (this.zones = z.zones || []))
                    .catch(() => {});
                api('tools:info')
                    .then((t) => (this.toolsInfo = t))
                    .catch(() => {});
                api('tools:log')
                    .then((l) => (this.logs = l || []))
                    .catch(() => {});
                this.loadAppInfo();
                this.ready = true;
                this.syncForm(true);
            },

            async loadAppInfo() {
                try {
                    this.appInfo = this.isElectron ? await api('app:info') : this.accessInfo || (await bridge.auth.info());
                } catch {
                    this.appInfo = { platform: bridge.platform };
                }
            },

            onEvent(e) {
                if (!e) return;
                if (e.type === 'state') {
                    // 记住各模板上一次的上传状态，用来检测「刚完成/刚失败」
                    const prev = {};
                    if (this.view && this.view.keys) {
                        for (const k of this.view.keys) {
                            const u = this.view.templates[k] && this.view.templates[k].upload;
                            prev[k] = u ? u.state : null;
                        }
                    }
                    // 选中的模板如果没了（被移除，或者换了主播档案 / 被拆开后换了键），优先跟着它的视频走
                    const selected = this.view && this.selectedKey ? this.view.templates[this.selectedKey] : null;
                    const follow = selected ? selected.videos.slice() : [];
                    this.view = e.state;
                    if (this.selectedKey && !this.view.templates[this.selectedKey]) {
                        const next = follow.length ? this.view.keys.find((k) => this.view.templates[k].videos.some((id) => follow.includes(id))) : null;
                        this.selectedKey = next || this.view.keys[0] || null;
                        this.syncForm(true);
                    } else if (!this.selectedKey && this.view.keys.length) {
                        this.selectedKey = this.view.keys[0];
                        this.syncForm(true);
                    }
                    this.syncForm(false);
                    // 不管当前在看哪个模板，任何模板刚投稿成功/失败都弹全局提醒
                    for (const k of this.view.keys) {
                        const u = this.view.templates[k] && this.view.templates[k].upload;
                        if (!u) continue;
                        const was = prev[k];
                        const label = this.labelOf(this.view.templates[k]);
                        if (u.state === 'done' && was && was !== 'done' && u.results && u.results.length) {
                            const links = u.results.map((r) => r.bvid).join('、');
                            this.toast(u.results.length === 1 ? `${label} 投稿成功：${links}` : `${label} 投稿成功，共 ${u.results.length} 个稿件：${links}`, 'ok', 8000);
                        } else if (u.state === 'failed' && was && was !== 'failed') {
                            this.toast(`${label} 上传/投稿失败：${u.error || '未知错误'}`, 'error', 7000);
                        }
                    }
                } else if (e.type === 'progress') {
                    this.progress = Object.assign({}, this.progress, { [e.videoId || e.key]: e });
                } else if (e.type === 'log') {
                    this.logs.push(e.entry);
                    if (this.logs.length > 600) this.logs.splice(0, this.logs.length - 600);
                } else if (e.type === 'qr') {
                    this.login.status = e.status;
                    this.login.message = e.message || '';
                    if (e.status === 'success') {
                        this.modal = null;
                        this.toast('登录成功', 'ok');
                    }
                }
            },

            toast(message, type = 'info', ms) {
                const id = ++this.toastSeq;
                this.toasts.push({ id, message, type });
                const keep = ms || (type === 'error' ? 7000 : 3200);
                setTimeout(() => {
                    this.toasts = this.toasts.filter((t) => t.id !== id);
                }, keep);
            },

            confirm(message, okText = '确定') {
                return new Promise((resolve) => {
                    this.prevModal = this.modal;
                    this.confirmState = { message, okText, resolve };
                    this.modal = 'confirm';
                });
            },
            resolveConfirm(result) {
                if (this.confirmState) this.confirmState.resolve(result);
                this.confirmState = null;
                this.modal = this.prevModal;
                this.prevModal = null;
            },

            // ------------------------------------------------------------------ 格式化
            fmtSize,
            fmtSpeed,
            fmtClock,
            fmtDuration,
            fmtAmount,
            weekday,
            monthDay,
            durationOf: videoDuration,
            fmtEncoder(name) {
                return { libx264: 'CPU (libx264)', h264_nvenc: 'NVIDIA 显卡', h264_qsv: 'Intel 显卡', h264_amf: 'AMD 显卡' }[name] || name || '';
            },

            // ------------------------------------------------------------------ 模板（一个主播的一天）
            /** 正在排队或上传。只传模板：看这个模板；再传视频：只看这个视频是不是正在传的那一个。
             *  模板里两种调用方式都有（按钮只传模板，视频行两个都传），所以这里只保留这一个定义。 */
            isUploading(t, v) {
                if (!t || !t.upload || !['running', 'queued'].includes(t.upload.state)) return false;
                return !v || (t.upload.state === 'running' && t.upload.current === v.id);
            },

            // 模板所属主播的名字
            streamerOf(t) {
                const p = t && this.view ? this.view.profiles[t.profileId] : null;
                return p ? p.name : '';
            },

            // 提示里用的名字：同一天有多个主播时带上主播名，免得分不清是哪一个
            labelOf(t) {
                if (!t) return '';
                const name = this.streamerOf(t);
                const sameDay = this.templates.filter((x) => x.date === t.date).length;
                return name && sameDay > 1 ? `${t.date}（${name}）` : t.date;
            },

            selectDate(key) {
                this.selectedKey = key;
                this.syncForm(true);
            },

            // ------------------------------------------------------------------ 导入
            async importPaths(paths) {
                const list = (paths || []).filter(Boolean);
                if (!list.length) return;
                this.busy = true;
                try {
                    const r = await api('import', { paths: list });
                    if (r.added) {
                        const days = `${r.days} 天`;
                        this.toast(`已导入 ${r.added} 个视频，分成 ${r.keys.length > r.days ? `${days}、${r.keys.length} 个模板` : days}`, 'ok');
                    } else {
                        this.toast('没有新增视频（可能都已经导入过了）', 'info');
                    }
                } catch (e) {
                    this.toast(`导入失败：${e.message}`, 'error');
                } finally {
                    this.busy = false;
                }
            },

            // 网页 / 容器模式下，在服务端（NAS / 运行软件的那台电脑）浏览文件夹来导入
            async pickFromServer() {
                await this.openServerPicker({ mode: 'import', title: '从服务器导入录像' });
            },

            async pickFiles() {
                if (!this.isElectron) return this.pickFromServer();
                try {
                    await this.importPaths(await api('dialog:pickFiles'));
                } catch (e) {
                    this.toast(e.message, 'error');
                }
            },

            async pickFolder() {
                if (!this.isElectron) return this.pickFromServer();
                try {
                    await this.importPaths(await api('dialog:pickFolder'));
                } catch (e) {
                    this.toast(e.message, 'error');
                }
            },

            openImportText() {
                this.importText = '';
                this.modal = 'import';
            },

            async confirmImportText() {
                const paths = String(this.importText || '')
                    .split(/\r?\n/)
                    .map((s) => s.trim().replace(/^"|"$/g, ''))
                    .filter(Boolean);
                this.modal = null;
                await this.importPaths(paths);
            },

            resetDrag() {
                this.dragDepth = 0;
                this.dragOver = false;
            },

            hasFiles(e) {
                return !!(e && e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'));
            },

            onDrop(e) {
                this.resetDrag();
                if (e.preventDefault) e.preventDefault();
                const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
                const paths = [];
                for (const f of files) {
                    const p = bridge.pathForFile(f);
                    if (p) paths.push(p);
                }
                if (!paths.length) {
                    if (!this.isElectron) {
                        // 浏览器出于安全考虑不提供本地文件路径；网页版处理的是服务器上的文件
                        this.toast('网页版不能直接拖入你电脑上的文件：请先把录像放到 NAS（服务器）上，再用“选择文件夹”或粘贴服务器上的路径导入', 'info', 9000);
                        return;
                    }
                    this.openImportText();
                    this.toast('这里拿不到拖入文件的路径，请把文件或文件夹路径粘贴进来', 'info');
                    return;
                }
                this.importPaths(paths);
            },

            // dragenter/dragleave 会在鼠标经过每个子元素（含遮罩里的图标、文字）时反复触发，
            // 用进入/离开计数器判断，只有真正离开窗口才关闭遮罩，避免遮罩一闪而过。
            onDragEnter(e) {
                if (!this.hasFiles(e)) return;
                this.dragDepth++;
                this.dragOver = true;
            },
            onDragLeave(e) {
                if (!this.hasFiles(e)) return;
                this.dragDepth = Math.max(0, this.dragDepth - 1);
                if (this.dragDepth === 0) this.dragOver = false;
            },

            // ------------------------------------------------------------------ 检测
            async run(method, params, okMessage) {
                try {
                    const r = await api(method, params);
                    if (okMessage) this.toast(okMessage, 'ok');
                    return r;
                } catch (e) {
                    this.toast(e.message, 'error');
                    return null;
                }
            },
            checkAll() {
                this.run('check:start', { all: true }, '已加入检测队列');
            },
            checkDate() {
                if (this.current) this.run('check:start', { key: this.current.key });
            },
            checkVideo(v) {
                this.run('check:start', { ids: [v.id] });
            },
            cancelCheck() {
                this.run('check:cancel');
            },

            statusOf(v) {
                if (v.fixing) return { type: 'fixing', label: v.fixing.method === 'reencode' ? '重新压制中' : '修复中' };
                if (v.checkState === 'checking') return { type: 'checking', label: '检测中' };
                if (v.checkState === 'error') return { type: 'error', label: '检测出错' };
                if (!v.check || v.checkState !== 'done') return { type: 'none', label: '未检测' };
                if (!v.check.ok) return { type: 'fail', label: '不能上传' };
                if (v.check.level === 'warn') return { type: 'warn', label: '可上传 · 有提示' };
                return { type: 'pass', label: '可以上传' };
            },

            dotClass(v) {
                const t = this.statusOf(v).type;
                return t === 'none' || t === 'error' ? 'dot-none' : `dot-${t}`;
            },

            badgeType(t) {
                return { pass: 'ok', warn: 'warn', fail: 'danger', none: 'muted', checking: 'info', fixing: 'info', error: 'danger' }[t] || 'muted';
            },

            timeText(ts) {
                const d = new Date(ts);
                return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
            },

            fixAll() {
                for (const v of this.currentProblems) this.fixVideo(v, 'auto');
            },

            checkPct(v) {
                const p = this.progress[v.id];
                return p && p.kind === 'check' && p.ratio != null ? Math.max(2, Math.round(p.ratio * 100)) : null;
            },

            fixProgress(v) {
                const p = this.progress[v.id];
                return p && p.kind === 'fix' ? p : null;
            },

            fixLabel(v) {
                const p = this.fixProgress(v);
                const base = v.fixing && v.fixing.method === 'reencode' ? '重新压制' : '无损修复';
                if (!p) return base;
                const pct = p.ratio != null ? ` ${Math.round(p.ratio * 100)}%` : '';
                const speed = p.speed ? ` · ${p.speed.toFixed(1)}×` : '';
                const enc = p.encoder ? ` · ${this.fmtEncoder(p.encoder)}` : '';
                return p.stage === 'reencode' ? `重新压制中${pct}${speed}${enc}` : `无损修复中${pct}`;
            },

            uploadProgress(v) {
                const p = this.progress[v.id];
                return p && p.kind === 'upload' ? p : null;
            },

            canLossless(v) {
                return /\.flv$/i.test(v.name);
            },
            isFixable(v) {
                return isFixable(v);
            },

            async fixVideo(v, method) {
                const r = await this.run('fix:start', { id: v.id, method });
                if (r && r.started === false) this.toast(r.reason || '无法开始修复', 'info');
                this.expanded[v.id] = true;
            },
            cancelFix(v) {
                this.run('fix:cancel', { id: v.id });
            },
            restoreVideo(v) {
                this.run('fix:restore', { id: v.id }, '已还原为原始文件');
            },

            // ------------------------------------------------------------------ 视频操作
            /** 这个模板是不是某个主播档案在列表里剩下的最后一个条目（删掉后档案会自动删除）。 */
            isLastTemplateOfProfile(key) {
                const t = this.view && this.view.templates[key];
                if (!t || !this.view) return false;
                return !this.view.keys.some((k) => k !== key && this.view.templates[k] && this.view.templates[k].profileId === t.profileId);
            },

            /** 视频所在模板的键（界面视图里找，不依赖主进程）。 */
            templateKeyOfVideo(v) {
                if (!v || !this.view) return null;
                return this.view.keys.find((k) => {
                    const t = this.view.templates[k];
                    return t && (t.videos || []).includes(v.id);
                }) || null;
            },

            async removeVideo(v) {
                const key = this.templateKeyOfVideo(v);
                const t = key ? this.view.templates[key] : null;
                const last = key && this.isLastTemplateOfProfile(key);
                const extra = last && t && t.videos.length === 1 ? '（这是这个主播最后一个条目，档案也会删除）' : '';
                if (!(await this.confirm(`从列表移除「${v.name}」？不会删除硬盘上的文件。${extra}`, '移除'))) return;
                this.run('videos:remove', { ids: [v.id] });
            },

            async removeTemplate(key) {
                const t = this.view.templates[key];
                if (!t) return;
                const extra = this.isLastTemplateOfProfile(key) ? '（这个主播的最后一个条目，档案也会删除）' : '';
                if (!(await this.confirm(`从列表移除 ${t.date} 这一天「${this.streamerOf(t)}」的 ${t.videos.length} 个视频？不会删除硬盘上的文件。${extra}`, '移除'))) return;
                this.run('template:remove', { key });
            },

            async removeAllDates() {
                const s = this.totalStats;
                const what = s.templates > s.days ? `${s.days} 天、${s.templates} 个模板` : `${s.days} 个日期`;
                if (!(await this.confirm(`把列表里的全部 ${what}（共 ${s.videos} 个视频）从软件里移除？不会删除硬盘上的文件。`, '全部移除'))) return;
                this.run('templates:removeAll', null, '已清空列表');
            },

            // ------------------------------------------------------------------ 批量重命名
            // 某个范围包含的模板：streamer = 当前主播的全部日期，all = 所有主播
            renameTemplatesOf(scope) {
                const only = scope === 'streamer' && this.current ? this.current.profileId : null;
                return this.templates.filter((t) => !only || t.profileId === only);
            },
            renameCount(scope) {
                if (scope === 'current') return this.current ? this.current.videos.length : 0;
                return this.renameTemplatesOf(scope).reduce((a, t) => a + t.videos.length, 0);
            },
            openRename() {
                if (!this.current) return;
                const profileName = this.currentProfile ? this.currentProfile.name : '';
                // 加主播名前缀通常是要给这个主播的全部日期统一归档，所以默认范围是“当前主播的全部日期”。
                // 列表里可能有别的主播（现在是按主播分开的），他们的文件不能也加上这个名字。
                this.renameState = { prefix: profileName && profileName !== '新主播' ? profileName : '', scope: 'streamer', replaceOld: false, oldPrefix: '' };
                this.renamePreviewSeq++;
                this.modal = 'rename';
            },

            renameUseProfile() {
                if (this.currentProfile) this.renameState.prefix = this.currentProfile.name;
                this.renamePreviewSeq++;
            },

            renameUseFolderName() {
                // 取当前日期第一个视频所在文件夹的名字（导入时主播名通常就来自它）
                const v = this.currentVideos[0];
                if (!v) return;
                const parts = String(v.path || '').split(/[\\/]/);
                const dir = parts.length >= 2 ? parts[parts.length - 2] : '';
                if (dir) this.renameState.prefix = dir;
                this.renamePreviewSeq++;
            },

            renameRender(prefix, v) {
                // {streamer} 等占位符按“这个视频自己所属的主播”渲染（范围是所有主播时各用各的档案）
                const own = this.videoTemplate[v.id];
                const profile = (own && this.view.profiles[own.profileId]) || this.currentProfile || { name: '', room: '', topicTitle: '' };
                // 与后端同样的占位符渲染；非法字符换成下划线
                const date = v.date;
                const [, m, d] = String(date).split('-');
                const text = String(prefix)
                    .replace(/\{streamer\}/g, profile.name || '')
                    .replace(/\{room\}/g, profile.room || '')
                    .replace(/\{title\}/g, profile.topicTitle || '')
                    .replace(/\{date_compact\}/g, date.replace(/-/g, ''))
                    .replace(/\{date\}/g, date)
                    .replace(/\{month_day\}/g, `${Number(m)}月${Number(d)}日`)
                    .replace(/\{month\}/g, String(Number(m)))
                    .replace(/\{day\}/g, String(Number(d)));
                return text.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
            },

            // 剥掉文件名开头指定的旧前缀（支持“前缀+空格”“前缀”两种形式），返回剩余主体；没剥掉返回原样
            stripOldPrefix(stem, oldPrefix) {
                if (!oldPrefix) return stem;
                if (stem === oldPrefix) return '';
                if (stem.startsWith(oldPrefix + ' ')) return stem.slice(oldPrefix.length + 1);
                if (stem.startsWith(oldPrefix)) return stem.slice(oldPrefix.length);
                return stem;
            },

            renameTarget(id) {
                const v = this.view.videos[id];
                if (!v) return null;
                const prefix = this.renameRender(this.renameState.prefix, v);
                if (!prefix) return null;
                const ext = String(v.name).replace(/^.*(\.[^.]+)$/, '$1');
                let stem = v.name.slice(0, v.name.length - ext.length);
                if (this.renameState.replaceOld) {
                    const oldPrefix = this.renameRender(this.renameState.oldPrefix, v);
                    stem = this.stripOldPrefix(stem, oldPrefix);
                }
                if (!stem) return null;
                if (stem.startsWith(prefix + ' ') || stem === prefix) return v.name; // 已是新前缀：跳过
                return `${prefix} ${stem}${ext}`;
            },

            detectOldPrefix() {
                // 用第一个预览文件猜旧前缀：找第一个空格前的部分；没有空格就取整个去掉扩展名的名字
                const v = this.currentVideos[0];
                if (!v) return;
                const ext = String(v.name).replace(/^.*(\.[^.]+)$/, '$1');
                const stem = v.name.slice(0, v.name.length - ext.length);
                const sp = stem.indexOf(' ');
                this.renameState.oldPrefix = sp > 0 ? stem.slice(0, sp) : stem;
                this.renamePreviewSeq++;
            },

            async confirmRename() {
                if (!this.renameState || this.renameBusy) return;
                const ids = this.renameIds;
                if (!ids.length) return;
                if (this.renameState.replaceOld && !this.renameState.oldPrefix.trim()) {
                    this.toast('请填写要替换掉的旧前缀', 'error');
                    return;
                }
                const n = ids.length;
                const who = this.currentProfile ? this.currentProfile.name : '这个主播';
                const scope =
                    this.renameState.scope === 'current' ? `当前这一天（${this.current.date}）` : this.renameState.scope === 'all' ? '所有主播的全部日期' : `「${who}」的全部日期`;
                const action = this.renameState.replaceOld
                    ? `把旧前缀「${this.renameState.oldPrefix.trim()}」换成「${this.renameState.prefix.trim()}」`
                    : `加前缀「${this.renameState.prefix.trim()}」`;
                if (!(await this.confirm(`把${scope}的 ${n} 个文件在硬盘上重命名（${action}）？日期分组不变。`, '重命名'))) return;
                this.renameBusy = true;
                try {
                    const r = await api('videos:rename', {
                        ids,
                        prefix: this.renameState.prefix.trim(),
                        replaceOld: this.renameState.replaceOld,
                        oldPrefix: this.renameState.replaceOld ? this.renameState.oldPrefix.trim() : '',
                    });
                    this.modal = null;
                    if (r.renamed) this.toast(`已给 ${r.renamed} 个文件重命名`, 'ok');
                    else if (!r.errors.length) this.toast('这些文件都已经带这个前缀了，没有需要改名的', 'info');
                    if (r.errors && r.errors.length) this.toast(r.errors[0], 'error', 7000);
                } catch (e) {
                    this.toast(e.message, 'error');
                } finally {
                    this.renameBusy = false;
                }
            },

            showInFolder(v) {
                this.run('shell:showItemInFolder', { path: v.path });
            },

            async copyServerPath(v) {
                const ok = await copyText(v.path);
                this.toast(ok ? '已复制服务器上的路径：' + v.path : '复制失败，服务器上的路径是：' + v.path, ok ? 'ok' : 'info', ok ? 4000 : 9000);
            },

            openMove(v) {
                const ids = v ? [v.id] : this.current ? this.current.videos.slice() : [];
                this.moveState = { ids, target: '', newDate: '' };
                this.modal = 'move';
            },

            // 可以移过去的已有模板（不含这些视频现在所在的模板）
            moveCandidates() {
                const from = new Set(this.moveState.ids.map((id) => this.videoTemplate[id]).filter(Boolean).map((t) => t.key));
                return this.templates.filter((t) => !from.has(t.key));
            },

            confirmMove() {
                const { ids, target, newDate } = this.moveState;
                this.modal = null;
                if (!ids.length || (!target && !newDate)) return;
                // 选了已有模板就按它（日期和主播都跟着它走）；填了新日期则主播不变
                this.run('videos:move', target ? { ids, key: target } : { ids, date: newDate }, '已移动');
            },

            reorder(v, dir) {
                if (!this.current) return;
                const ids = this.current.videos.slice();
                const i = ids.indexOf(v.id);
                const j = dir === 'up' ? i - 1 : i + 1;
                if (i < 0 || j < 0 || j >= ids.length) return;
                ids.splice(i, 1);
                ids.splice(j, 0, v.id);
                this.run('videos:reorder', { key: this.current.key, ids });
            },

            // ------------------------------------------------------------------ 投稿信息（右侧表单）
            sameValue(a, b) {
                return String(a) === String(b);
            },

            isOverridden(key) {
                return !!(this.current && Array.isArray(this.current.overridden) && this.current.overridden.includes(key));
            },

            resetField(key) {
                if (!this.current || !this.isOverridden(key)) return;
                this.dirty[key] = false;
                this.run('template:update', { key: this.current.key, fields: { [key]: null } }, '已恢复为跟随主播档案');
            },

            onScheduleHours(e) {
                const n = Number(e.target.value);
                this.onField('scheduleHours', Number.isFinite(n) ? Math.max(0, Math.min(720, Math.round(n))) : 0);
            },

            syncForm(force) {
                if (!this.current || !this.current.rendered) return;
                const r = this.current.rendered;
                const o = this.current.overrides || {};
                for (const k of FIELD_KEYS) {
                    if (force || !this.dirty[k]) this.form[k] = o[k] !== undefined ? o[k] : r[k];
                    else if (o[k] !== undefined && this.sameValue(o[k], this.form[k])) this.dirty[k] = false;
                }
                if (force) this.dirty = {};
            },

            onField(key, value) {
                this.form[key] = value;
                this.dirty[key] = true;
                clearTimeout(this._fieldTimer);
                const tplKey = this.selectedKey;
                this._fieldTimer = setTimeout(() => this.saveFields(tplKey), 350);
            },

            async saveFields(key) {
                if (!key) return;
                const fields = {};
                for (const k of FIELD_KEYS) if (this.dirty[k]) fields[k] = this.form[k];
                if (!Object.keys(fields).length) return;
                try {
                    await api('template:update', { key, fields });
                } catch (e) {
                    this.toast(`保存失败：${e.message}`, 'error');
                }
            },

            resetFields() {
                if (!this.current) return;
                this.run('template:resetFields', { key: this.current.key }, '已恢复为跟随主播档案').then((r) => r && this.syncForm(true));
            },

            onTagKey(e) {
                if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
                    e.preventDefault();
                    this.commitTag();
                } else if (e.key === 'Backspace' && !this.tagInput && this.tagChips.length) {
                    this.removeTag(this.tagChips.length - 1);
                }
            },
            commitTag() {
                const parts = String(this.tagInput)
                    .split(/[,，\s]+/)
                    .map((s) => s.trim())
                    .filter(Boolean);
                if (!parts.length) return;
                this.tagInput = '';
                this.onField('tag', this.tagChips.concat(parts).slice(0, 10).join(','));
            },
            removeTag(i) {
                const chips = this.tagChips.slice();
                chips.splice(i, 1);
                this.onField('tag', chips.join(','));
            },

            async pickCover() {
                try {
                    if (this.isElectron) {
                        const file = await api('dialog:pickImage');
                        if (!file) return;
                        const r = await api('cover:upload', { path: file });
                        this.onField('cover', r.url);
                        this.toast('封面上传成功', 'ok');
                    } else {
                        await this.openServerPicker({
                            mode: 'pick',
                            fileKind: 'image',
                            title: '从服务器选择封面图片',
                            onPick: async (file) => {
                                if (!file) return;
                                try {
                                    const r = await api('cover:upload', { path: file });
                                    this.onField('cover', r.url);
                                    this.toast('封面上传成功', 'ok');
                                } catch (e) {
                                    this.toast('封面上传失败：' + e.message, 'error');
                                }
                            },
                        });
                    }
                } catch (e) {
                    this.toast(`封面上传失败：${e.message}`, 'error');
                }
            },
            clearCover() {
                this.onField('cover', '');
            },

            // 顶部“主播档案”下拉框：把当前这一天整个改到选中的档案下面（那个主播同一天已有模板时就并过去）
            setDateProfile(id) {
                if (!this.current || id === this.current.profileId) return;
                this.run('template:setProfile', { key: this.current.key, profileId: id });
            },

            // 下拉列表里点了某个主播：收起列表，并把当前这一天改到这个档案下面
            pickProfile(id) {
                this.profileMenuOpen = false;
                this.setDateProfile(id);
            },

            // 只剩一个档案、而且列表里还有日期：这些日期都得靠它（标题、简介、分区来自档案），不能删。
            // 列表里没有日期时，最后一个档案也能删，下次导入录像会自动新建档案
            lastProfileInUse() {
                return this.profiles.length <= 1 && this.templates.length > 0;
            },
            canDeleteProfile(p) {
                return !!p && !this.lastProfileInUse();
            },
            profileDeleteTitle(p) {
                if (this.lastProfileInUse()) return '列表里还有日期在用这个主播档案，先把它们从列表里移除';
                const tip = this.profiles.length <= 1 ? '列表里已经没有日期，删除后下次导入录像时会自动新建档案。' : '用它分组的日期会改用剩下的第一个档案。';
                return `删除主播档案「${p.name}」：${tip}不会删除硬盘上的录像`;
            },

            /** 删除一个主播档案（下拉列表里每个主播后面的删除键、编辑档案弹窗里的删除都用它）。
             *  用它分组的日期会改用剩下的第一个档案；硬盘上的录像不受影响；
             *  只剩这一个档案、而且列表里还有日期时不能删。 */
            async removeProfile(p) {
                this.profileMenuOpen = false;
                if (!p || !this.view || !this.view.profiles[p.id]) return;
                if (this.lastProfileInUse()) {
                    this.toast(`列表里还有 ${this.templates.length} 个日期在用「${p.name}」，先把它们从列表里移除`, 'info');
                    return;
                }
                const used = this.templates.filter((t) => t.profileId === p.id).length;
                const rest = this.profiles.filter((x) => x.id !== p.id);
                const tip = rest.length ? (used ? `有 ${used} 个模板（某个主播的某一天）正在用它，删除后会改用「${rest[0].name}」。` : '') : '列表里已经没有日期，删除后下次导入录像时会自动新建档案。';
                if (!(await this.confirm(`删除主播档案「${p.name}」？${tip}不会删除硬盘上的录像。`, '删除'))) return;
                this.run('profiles:delete', { id: p.id }, `已删除主播档案「${p.name}」`);
            },

            async reidentifyProfiles() {
                const r = await this.run('profiles:reidentify');
                if (r) {
                    const extra = r.removed ? `，清理了 ${r.removed} 个空档案` : '';
                    this.toast(r.changed ? `已按文件名重新识别 ${r.changed} 个模板的主播档案${extra}` : '各模板的档案已经是按文件名识别的了，无需改动', 'ok');
                }
            },

            // ------------------------------------------------------------------ 上传
            uploadPct(t) {
                if (!t.upload) return null;
                if (t.upload.state === 'done') return 100;
                const idx = t.upload.current ? t.videos.indexOf(t.upload.current) : -1;
                const p = idx >= 0 ? this.progress[t.upload.current] : null;
                if (p && p.kind === 'upload' && p.ratio != null) return Math.round(((idx + p.ratio) / Math.max(1, t.videos.length)) * 100);
                return idx >= 0 ? Math.round((idx / Math.max(1, t.videos.length)) * 100) : 0;
            },

            uploadBadge(t) {
                const u = t.upload;
                if (!u) return null;
                if (u.state === 'queued') return { type: 'info', text: '排队中' };
                if (u.state === 'running') return { type: 'info', text: `上传中 ${this.uploadPct(t)}%` };
                if (u.state === 'done') return { type: 'ok', text: '已投稿' };
                if (u.state === 'cancelled') return { type: 'muted', text: '已取消' };
                return { type: 'danger', text: '未上传' };
            },

            // 上传一个模板（一个主播的一天）
            uploadTemplate(key) {
                if (!this.hasLogin) {
                    this.openLogin();
                    return;
                }
                this.run('upload:start', { keys: [key] }, '已加入上传队列');
            },

            uploadAll() {
                if (!this.hasLogin) {
                    this.openLogin();
                    return;
                }
                if (!this.readyTemplates.length) {
                    this.toast('没有可以上传的：需要所有视频都检测通过，且尚未投稿', 'info');
                    return;
                }
                this.run('upload:start', { keys: this.readyTemplates.map((t) => t.key) }, `已把 ${this.readyTemplates.length} 个模板加入上传队列`);
            },

            cancelUpload(key) {
                this.run('upload:cancel', { key });
            },
            clearUpload(key) {
                this.run('upload:clear', { key });
            },
            openBv(bvid) {
                this.run('shell:openExternal', { url: `https://www.bilibili.com/video/${bvid}` });
            },
            forgetHistory(v) {
                this.run('history:forget', { id: v.id }, '已清除这条投稿记录，可以重新投稿');
            },

            uploadErrorText(t) {
                if (!t.upload || !t.upload.error) return '';
                return t.upload.error;
            },

            // ------------------------------------------------------------------ 登录
            async openLogin() {
                this.modal = 'login';
                this.login.error = '';
                this.login.status = 'idle';
                this.login.message = '';
                await this.startQr();
            },
            closeLogin() {
                api('auth:qrStop').catch(() => {});
                this.modal = null;
            },
            async startQr() {
                this.login.busy = true;
                this.login.status = 'pending';
                this.login.message = '正在获取二维码…';
                this.login.error = '';
                try {
                    const r = await api('auth:qrStart');
                    this.login.image = r.image;
                } catch (e) {
                    this.login.status = 'error';
                    this.login.error = e.message;
                } finally {
                    this.login.busy = false;
                }
            },
            async importCookie() {
                if (!String(this.login.cookieText || '').trim()) return;
                this.login.busy = true;
                try {
                    await api('auth:importCookie', { text: this.login.cookieText });
                    this.modal = null;
                    this.toast('登录成功', 'ok');
                } catch (e) {
                    this.login.error = e.message;
                } finally {
                    this.login.busy = false;
                }
            },
            async importLoginFile() {
                try {
                    if (this.isElectron) {
                        const file = await api('dialog:pickJson');
                        if (!file) return;
                        await api('auth:importLoginFile', { path: file });
                    } else {
                        const input = document.createElement('input');
                        input.type = 'file';
                        input.accept = '.json,application/json';
                        const file = await new Promise((resolve) => {
                            input.onchange = () => resolve(input.files[0] || null);
                            input.click();
                        });
                        if (!file) return;
                        await api('auth:importLoginInfo', { json: await file.text() });
                    }
                    this.modal = null;
                    this.toast('已导入登录信息', 'ok');
                } catch (e) {
                    this.login.error = e.message;
                }
            },
            async logout() {
                if (!(await this.confirm('退出 B 站登录？', '退出'))) return;
                await api('auth:logout');
                this.toast('已退出登录', 'info');
            },

            // ------------------------------------------------------------------ 多账号管理
            openAccounts() {
                this.modal = 'accounts';
            },
            async switchAccount(uid) {
                try {
                    const r = await api('auth:switch', { uid });
                    this.toast(`已切换到账号：${r.account.uname}`, 'ok');
                } catch (e) {
                    this.toast(e.message, 'error');
                }
            },
            async removeAccount(uid) {
                const a = this.runtimeAccounts.find((x) => x.uid === uid);
                const name = a ? a.account.uname : 'UID ' + uid;
                if (!(await this.confirm(`删除账号「${name}」的登录信息？只是从软件里移除，不影响 B 站账号本身和已投稿的稿件。`, '删除账号'))) return;
                try {
                    await api('auth:removeAccount', { uid });
                    this.toast('已删除账号登录信息', 'info');
                } catch (e) {
                    this.toast(e.message, 'error');
                }
            },

            // ------------------------------------------------------------------ 主播档案
            openProfile(id) {
                const p = id ? this.view.profiles[id] : null;
                this.profileEditingId = p ? p.id : null;
                this.profileDraft = p ? JSON.parse(JSON.stringify(p)) : blankProfile();
                this.profilePreview = null;
                this.modal = 'profile';
                this.refreshProfilePreview();
            },
            newProfile() {
                this.openProfile(null);
            },
            refreshProfilePreview() {
                clearTimeout(this._previewTimer);
                this._previewTimer = setTimeout(() => this.loadProfilePreview(), 220);
            },
            async loadProfilePreview() {
                if (!this.profileDraft) return;
                try {
                    // profileDraft 是 Vue 响应式 Proxy，Electron IPC 用结构化克隆无法传输，必须转成普通对象
                    this.profilePreview = await api('render:preview', { profile: JSON.parse(JSON.stringify(this.profileDraft)), key: this.selectedKey || undefined });
                } catch {
                    this.profilePreview = null;
                }
            },
            insertInto(refName, text) {
                const el = this.$refs[refName];
                if (!el) return;
                const start = el.selectionStart === undefined ? el.value.length : el.selectionStart;
                const end = el.selectionEnd === undefined ? el.value.length : el.selectionEnd;
                const key = refName.replace(/^tpl_/, '');
                this.profileDraft[key] = `${el.value.slice(0, start)}${text}${el.value.slice(end)}`;
                this.refreshProfilePreview();
                nextTick(() => el.focus());
            },
            async saveProfile() {
                const d = this.profileDraft;
                if (!String(d.name || '').trim()) {
                    this.toast('请填写主播名', 'error');
                    return;
                }
                try {
                    // 深拷贝成普通对象：Vue 响应式 Proxy 无法被 Electron IPC 结构化克隆
                    const saved = await api('profiles:save', { profile: JSON.parse(JSON.stringify(d)), select: true });
                    if (this.current && this.applyProfileToDate && this.current.profileId !== saved.id) {
                        await api('template:setProfile', { key: this.current.key, profileId: saved.id });
                    }
                    this.modal = null;
                    this.toast('主播档案已保存', 'ok');
                } catch (e) {
                    this.toast(e.message, 'error');
                }
            },
            async deleteProfile() {
                if (this.currentProfile) await this.removeProfile(this.currentProfile);
            },
            onProfileChange() {
                this.refreshProfilePreview();
            },
            rememberTemplate(refName) {
                this.lastTemplateRef = refName;
            },
            toggleFlag(key) {
                this.profileDraft[key] = this.profileDraft[key] ? 0 : 1;
            },

            // ------------------------------------------------------------------ 设置
            openSettings() {
                this.settingsDraft = Object.assign(blankSettings(), (this.view && this.view.settings) || {});
                this.modal = 'settings';
            },
            async saveSettings() {
                const patch = {};
                for (const k of Object.keys(blankSettings())) patch[k] = this.settingsDraft[k];
                patch.jumpMs = Number(patch.jumpMs) || 500;
                patch.concurrency = Math.max(1, Math.min(12, Number(patch.concurrency) || 3));
                patch.dayBoundaryHour = Math.max(0, Math.min(23, Number(patch.dayBoundaryHour) || 0));
                try {
                    await api('settings:set', { patch });
                    this.modal = null;
                    this.toast('设置已保存', 'ok');
                } catch (e) {
                    this.toast(e.message, 'error');
                }
            },
            async pickDir(kind) {
                if (!this.isElectron) {
                    const current = String(this.settingsDraft[kind] || '');
                    await this.openServerPicker({
                        mode: 'pick',
                        title: kind === 'ffmpegDir' ? '选择 ffmpeg 所在的文件夹（服务器上）' : '选择修复后文件保存的文件夹（服务器上）',
                        onPick: (dir) => {
                            if (dir) this.settingsDraft[kind] = dir;
                        },
                    });
                    return;
                }
                try {
                    const method = kind === 'ffmpegDir' ? 'dialog:pickFolder' : 'dialog:pickOutputDir';
                    const r = await api(method);
                    const dir = Array.isArray(r) ? r[0] : r;
                    if (dir) this.settingsDraft[kind] = dir;
                } catch (e) {
                    this.toast(e.message, 'error');
                }
            },
            openDataDir() {
                this.run('app:openDataDir');
            },
            openExternal(url) {
                this.run('shell:openExternal', { url });
            },

            openHelp() {
                this.modal = 'help';
            },

            // ------------------------------------------------------------------ 访问密码（网页 / 容器模式）
            async accessLogin() {
                if (!this.accessPassword || this.accessBusy) return;
                this.accessBusy = true;
                this.accessError = '';
                try {
                    const r = await bridge.auth.login(this.accessPassword);
                    if (!r || !r.ok) {
                        this.accessError = ((r && r.error) || '登录失败') + (r && r.retryAfter ? '（请 ' + r.retryAfter + ' 秒后再试）' : '');
                        return;
                    }
                    this.accessPassword = '';
                    await this.boot();
                } catch (e) {
                    this.accessError = '连不上服务：' + e.message;
                } finally {
                    this.accessBusy = false;
                }
            },

            async accessLogout() {
                try {
                    await bridge.auth.logout();
                } catch {
                    /* ignore */
                }
                this.needAccess = true;
            },

            async saveAccessPassword() {
                const f = this.accessForm;
                f.message = '';
                if (f.next !== f.repeat) {
                    f.ok = false;
                    f.message = '两次输入的新密码不一致';
                    return;
                }
                try {
                    const pwd = f.next;
                    await api('access:setPassword', { password: pwd });
                    // 改完密码旧令牌全部失效，这里立刻用新密码换一个，当前浏览器不用重新登录
                    await bridge.auth.login(pwd);
                    this.accessInfo = await bridge.auth.info();
                    this.appInfo = this.accessInfo;
                    f.ok = true;
                    f.message = '访问密码已修改（其它已登录的浏览器需要重新登录）';
                    f.next = '';
                    f.repeat = '';
                } catch (e) {
                    f.ok = false;
                    f.message = e.message;
                }
            },

            // ------------------------------------------------------------------ 从服务器选择文件夹（网页 / 容器模式）
            async openServerPicker(options = {}) {
                this.picker = Object.assign(blankPicker(), {
                    mode: options.mode || 'pick',
                    fileKind: options.fileKind || 'video',
                    title: options.title || '选择文件夹',
                    returnModal: options.returnModal || this.modal || null,
                    onPick: options.onPick || null,
                });
                this.modal = 'picker';
                await this.pickerLoad(options.start || this.lastPickerDir || '');
            },

            async pickerLoad(target) {
                const p = this.picker;
                p.loading = true;
                p.error = '';
                try {
                    const r = await api('fs:listDir', { path: target || '', fileKind: p.fileKind });
                    if (!r.path && r.suggested && r.suggested.length) {
                        // 根目录：有常用的挂载点就直接进去
                        await this.pickerLoad(r.suggested[0]);
                        return;
                    }
                    Object.assign(p, r, { pathInput: r.path });
                } catch (e) {
                    // 要打开的路径不存在：退回到根目录让用户自己选
                    p.error = e.message;
                    p.path = '';
                    p.parent = '';
                    p.dirs = [];
                    p.files = [];
                    try {
                        const r = await api('fs:listDir', { path: '' });
                        p.roots = r.roots || [];
                        p.suggested = r.suggested || [];
                    } catch {
                        /* ignore */
                    }
                } finally {
                    p.loading = false;
                }
            },

            pickerGo() {
                const p = String(this.picker.pathInput || '').trim().replace(/^"|"$/g, '');
                if (p) this.pickerLoad(p);
            },

            pickerUp() {
                if (this.picker.parent) this.pickerLoad(this.picker.parent);
            },

            pickerEnter(dir) {
                this.pickerLoad(dir.path);
            },

            pickerPickFile(file) {
                this.lastPickerDir = this.picker.path;
                if (this.picker.mode === 'import') {
                    this.modal = null;
                    this.importPaths([file.path]);
                } else {
                    this.closePicker(file.path);
                }
            },

            pickerConfirm() {
                const p = this.picker.path;
                if (!p) return;
                this.lastPickerDir = p;
                if (this.picker.mode === 'import') {
                    this.modal = null;
                    this.importPaths([p]);
                } else {
                    this.closePicker(p);
                }
            },

            closePicker(chosen) {
                const p = this.picker;
                const cb = p.onPick;
                const back = p.returnModal;
                this.picker = blankPicker();
                this.modal = back || null;
                if (chosen && cb) cb(chosen);
            },

            // ------------------------------------------------------------------ 文件夹监控
            openMonitor() {
                const m = this.monitor;
                if (!m || (!m.running && !m.waiting)) {
                    const saved = (this.view && this.view.monitorSettings) || null;
                    const d = saved ? Object.assign(blankMonitor(), saved) : blankMonitor();
                    d.folders = Array.isArray(d.folders) ? d.folders.slice() : [];
                    d.enableIgnore = !!d.ignoreRegex;
                    d.delayedStart = false;
                    d.startTime = '';
                    // “新视频归到哪个主播档案”没设置过就是自动识别（null），不再默认成当前选中的档案：
                    // 这一项是真正生效的，默认绑定某个主播的话，监控文件夹里别的主播的录像也会被归到它下面。
                    if (d.profileId && !this.view.profiles[d.profileId]) d.profileId = null;
                    this.monitorDraft = d;
                    this.monitorAutoStartFlag = !!(this.view && this.view.monitorAutoStart);
                }
                this.modal = 'monitor';
            },
            monitorConfig() {
                const d = this.monitorDraft;
                return {
                    folders: d.folders.slice(),
                    intervalSec: d.intervalSec,
                    stableCount: d.stableCount,
                    maxEmptyChecks: d.maxEmptyChecks,
                    recursive: d.recursive,
                    onlyNew: d.onlyNew,
                    minFileSizeMb: d.minFileSizeMb,
                    ignoreRegex: d.enableIgnore ? d.ignoreRegex : '',
                    autoUpload: d.autoUpload,
                    uploadMode: d.uploadMode,
                    autoFix: d.autoFix,
                    profileId: d.profileId,
                };
            },
            async addMonitorFolder() {
                if (!this.isElectron) {
                    await this.openServerPicker({
                        mode: 'pick',
                        title: '选择要监控的文件夹（服务器上）',
                        returnModal: 'monitor',
                        onPick: (dir) => {
                            if (dir && !this.monitorDraft.folders.includes(dir)) this.monitorDraft.folders.push(dir);
                        },
                    });
                    return;
                }
                try {
                    const dirs = await api('dialog:pickFolder');
                    for (const d of dirs || []) if (d && !this.monitorDraft.folders.includes(d)) this.monitorDraft.folders.push(d);
                } catch (e) {
                    this.toast(e.message, 'error');
                }
            },
            addMonitorPath() {
                const p = String(this.monitorPathInput || '').trim().replace(/^"|"$/g, '');
                if (p && !this.monitorDraft.folders.includes(p)) this.monitorDraft.folders.push(p);
                this.monitorPathInput = '';
            },
            removeMonitorFolder(i) {
                this.monitorDraft.folders.splice(i, 1);
            },
            shortPath(p) {
                const s = String(p);
                return s.length <= 34 ? s : '…' + s.slice(-33);
            },
            monitorConfigText(c) {
                const parts = [c.recursive ? '包含子文件夹' : '仅当前文件夹', '每 ' + c.intervalSec + ' 秒检测一次', '文件大小连续 ' + c.stableCount + ' 次不变才加入'];
                if (c.minFileSizeMb > 0) parts.push('最小 ' + c.minFileSizeMb + 'MB');
                if (c.ignoreRegex) parts.push('正则忽略：' + c.ignoreRegex);
                if (c.onlyNew) parts.push('只处理新增文件');
                parts.push(c.autoUpload ? '自动提交（' + (c.uploadMode === 'multi' ? '多稿件模式' : '单稿件模式') + '）' : '不自动提交');
                return parts.join('，');
            },
            fmtDateTime(ts) {
                return new Date(ts).toLocaleString('zh-CN', { hour12: false });
            },
            fmtTime(ts) {
                const d = new Date(ts);
                return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
            },
            countdown(ts) {
                let s = Math.max(0, Math.floor((ts - this.now) / 1000));
                const d = Math.floor(s / 86400);
                const h = Math.floor((s % 86400) / 3600);
                const m = Math.floor((s % 3600) / 60);
                s %= 60;
                if (d > 0) return d + '天 ' + h + '小时 ' + m + '分 ' + s + '秒';
                if (h > 0) return h + '小时 ' + m + '分 ' + s + '秒';
                return m + '分 ' + s + '秒';
            },
            async startMonitor() {
                try {
                    await api('monitor:start', { config: this.monitorConfig(), autoStart: this.monitorAutoStartFlag });
                    this.toast('已开始监控文件夹', 'ok');
                } catch (e) {
                    this.toast(e.message, 'error');
                }
            },
            async scheduleMonitor() {
                try {
                    await api('monitor:schedule', { config: this.monitorConfig(), startTime: new Date(this.monitorDraft.startTime).getTime(), autoStart: this.monitorAutoStartFlag });
                    this.toast('已设置定时开始', 'ok');
                } catch (e) {
                    this.toast(e.message, 'error');
                }
            },
            startMonitorNow() {
                this.run('monitor:startNow');
            },
            stopMonitor() {
                this.run('monitor:stop', null, '已停止文件夹监控');
            },
            cancelMonitorSchedule() {
                this.run('monitor:cancelSchedule', null, '已取消定时');
            },
            closeModal() {
                if (this.modal === 'confirm') {
                    this.resolveConfirm(false);
                    return;
                }
                if (this.modal === 'login') api('auth:qrStop').catch(() => {});
                this.modal = null;
            },
            clearLogs() {
                this.logs = [];
            },
        },

        mounted() {
            // 顶部“主播档案”下拉列表：点到列表外面或按 Esc 就收起
            window.addEventListener('pointerdown', (e) => {
                if (!this.profileMenuOpen) return;
                const el = this.$refs.profilePicker;
                if (!el || !(e.target instanceof Node) || !el.contains(e.target)) this.profileMenuOpen = false;
            });
            window.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') this.profileMenuOpen = false;
            });
            // 服务端说令牌无效（退出登录、改了密码、令牌过期）：回到访问密码页
            window.addEventListener('bili-daily:auth-required', () => {
                this.needAccess = true;
            });
            this.boot();
            setInterval(() => {
                this.now = Date.now();
            }, 1000);
            // 拖放导入：整窗监听，计数器管理遮罩。
            // 注意 dragenter/dragleave 在鼠标跨子元素时会成对反复触发，depth 归零才关遮罩。
            window.addEventListener('dragenter', (e) => {
                if (!this.hasFiles(e)) return;
                e.preventDefault();
                this.onDragEnter(e);
            });
            window.addEventListener('dragover', (e) => {
                if (this.hasFiles(e)) { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; }
            });
            window.addEventListener('dragleave', (e) => {
                this.onDragLeave(e);
            });
            window.addEventListener('drop', (e) => {
                // 文件拖放激活时（遮罩已显示）一律走导入，不再让 .allow-native-drop 吞掉；
                // 非文件拖放（如日志面板里拖文本）才保留原生行为。
                if (!this.dragOver && e.target.closest && e.target.closest('.allow-native-drop')) return;
                e.preventDefault();
                this.onDrop(e);
            });
        },
    });

    app.component('i-icon', {
        props: { name: { type: String, required: true }, size: { type: [Number, String], default: 16 } },
        computed: {
            markup() {
                return ICONS[this.name] || '';
            },
        },
        template: '<svg :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" v-html="markup"></svg>',
    });

    app.directive('focus', {
        mounted(el) {
            el.focus();
        },
    });

    const vm = app.mount('#app');

    // 供自动化冒烟测试调用：等界面就绪，再把每个弹窗打开一遍，确认全程没有渲染报错、没有白屏
    window.__biliSmokeTest = async () => {
        const errors = [];
        const onWindowError = (e) => errors.push(String(e.message));
        const origError = console.error;
        console.error = (...a) => {
            errors.push(String((a[0] && a[0].message) || a[0]).slice(0, 300));
            origError.apply(console, a);
        };
        window.addEventListener('error', onWindowError);
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const rendered = () => {
            const root = document.querySelector('#app');
            return !!root && root.children.length > 0;
        };
        const end = Date.now() + 10000;
        while (!vm.ready && Date.now() < end) await wait(100);
        await wait(400);
        const modals = {};
        const openers = [
            ['使用说明', () => vm.openHelp()],
            ['设置', () => vm.openSettings()],
            ['主播档案', () => vm.newProfile()],
            ['粘贴路径', () => vm.openImportText()],
            ['文件夹监控', () => vm.openMonitor()],
        ];
        if (bridge.platform === 'web' && typeof vm.openServerPicker === 'function') {
            openers.push(['服务器文件夹', () => vm.openServerPicker({ mode: 'pick' })]);
        }
        for (const [name, open] of openers) {
            try {
                open();
            } catch (e) {
                errors.push(`${name} 打开失败：${e.message}`);
            }
            await wait(250);
            const box = document.querySelector('.modal-mask');
            modals[name] = { open: !!box, text: box ? box.innerText.length : 0, rendered: rendered() };
            vm.closeModal();
            await wait(120);
        }
        console.error = origError;
        window.removeEventListener('error', onWindowError);
        return {
            ok: !!vm.view && rendered() && errors.length === 0 && Object.values(modals).every((m) => m.open && m.text > 20 && m.rendered),
            platform: bridge.platform,
            keys: vm.view ? vm.view.keys.length : -1,
            hasState: !!vm.view,
            tools: vm.toolsInfo ? { ffmpeg: !!vm.toolsInfo.ffmpeg, ffprobe: !!vm.toolsInfo.ffprobe } : null,
            modals,
            errors,
        };
    };

    // 供自动化冒烟测试调用：不联网，把界面依次切到“排队中 / 上传中 / 投稿成功 / 上传失败”几种状态，
    // 确认每一种都能正常渲染、没有报错、界面还在。v1.1.0 开发时按钮调用 isUploading 少传一个参数，
    // 一点“上传”整个界面就白屏，而当时没有任何测试让界面真正渲染过“上传中”。
    // 只在冒烟测试里调用；列表里没有模板时临时造一个只存在于界面里的，用完把界面恢复原样。
    window.__biliUploadUiTest = async () => {
        const errors = [];
        const onWindowError = (e) => errors.push(String(e.message));
        const origError = console.error;
        console.error = (...a) => {
            errors.push(String((a[0] && a[0].message) || a[0]).slice(0, 300));
        };
        window.addEventListener('error', onWindowError);
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const steps = {};
        let menu = null;
        let restore = () => {};
        try {
            const end = Date.now() + 10000;
            while (!vm.view && Date.now() < end) await wait(100);
            if (!vm.view) return { ok: false, steps, menu, errors: ['界面还没有加载到状态'] };
            const saved = { view: vm.view, selectedKey: vm.selectedKey, progress: vm.progress };
            restore = () => {
                vm.view = saved.view;
                vm.selectedKey = saved.selectedKey;
                vm.progress = saved.progress;
            };
            const key = saved.view.keys[0] || '__upload_ui_test__';
            let view = saved.view;
            let tpl = view.templates[key];
            if (!tpl) {
                // 列表是空的：用主进程渲染出来的一份投稿信息，造一个只有界面知道的模板
                const rendered = await api('render:preview', {});
                const date = rendered.date || new Date().toLocaleDateString('sv-SE');
                const profileId = view.currentProfileId || null;
                const mk = (i) => ({
                    id: `__ui_v${i}__`,
                    name: `${date} 20-0${i}-00.flv`,
                    path: `X:\\录像\\${date} 20-0${i}-00.flv`,
                    size: 1048576 * (i + 1),
                    date,
                    profileId,
                    checkState: 'done',
                    check: { ok: true, level: 'ok', summary: '时间戳连续，可以上传', issues: [], stats: { durationMs: 60000, video: { width: 1280, height: 720, codec: 'h264' }, audio: { codec: 'aac' } } },
                    fixing: null,
                    fix: null,
                    fixedPath: null,
                    bvcIssue: null,
                    history: null,
                });
                const a = mk(1);
                const b = mk(2);
                tpl = { key, date, profileId, videos: [a.id, b.id], upload: null, overrides: null, summary: { total: 2, pass: 2, warn: 0, fail: 0, unchecked: 0, fixing: 0, size: a.size + b.size }, rendered };
                view = { ...view, keys: [key], templates: { [key]: tpl }, videos: { ...view.videos, [a.id]: a, [b.id]: b } };
            }
            // 一个主播档案都没有时（还没导入过视频）造一个，顶部的档案下拉列表才有东西可列
            if (!(view.profileOrder || []).length) {
                tpl = { ...tpl, profileId: '__ui_p__' };
                view = { ...view, profiles: { ...(view.profiles || {}), __ui_p__: { id: '__ui_p__', name: '界面测试主播' } }, profileOrder: ['__ui_p__'], currentProfileId: '__ui_p__', templates: { ...view.templates, [key]: tpl } };
            }
            // 整个界面都在 #app .app 里（顶栏 + 主体）；渲染一旦出错，Vue 会把它整个从页面上拿掉，只剩底色
            const shown = () => {
                const el = document.querySelector('#app .app');
                return !!el && getComputedStyle(el).display !== 'none' && el.children.length >= 2 && el.querySelectorAll('button').length > 5;
            };
            const uploadButton = () => Array.from(document.querySelectorAll('button')).find((b) => b.innerText.trim() === '上传这一天');
            const show = async (upload, progress) => {
                const active = !!upload && ['queued', 'running'].includes(upload.state);
                const apply = () => {
                    vm.view = { ...view, templates: { ...view.templates, [key]: { ...tpl, upload } }, runtime: { ...(view.runtime || {}), uploadActive: active ? key : null } };
                    vm.selectedKey = key;
                    vm.progress = progress || {};
                };
                apply();
                // 等界面把这种状态渲染出来：机器慢（比如杀毒软件正在扫描）时第一次渲染要好几秒，最多等 12 秒。
                // 主进程在冒烟测试期间可能还会送来一次状态事件，把界面恢复成空列表；每次轮询都重新应用一遍测试状态。
                const until = Date.now() + 12000;
                while (Date.now() < until && !(document.querySelector('.upload-banner') && document.querySelector('.video-list .video') && shown())) {
                    await wait(40);
                    apply();
                }
                await wait(120);
                apply();
                await wait(120);
                const banner = document.querySelector('.upload-banner');
                const row = document.querySelector('.video-list .video-progress');
                return {
                    shown: shown(),
                    banner: !!banner,
                    bannerText: banner ? banner.innerText.replace(/\s+/g, ' ').trim() : '',
                    rowText: row ? row.innerText.replace(/\s+/g, ' ').trim() : '',
                    rowBars: document.querySelectorAll('.video-list .bar-upload').length,
                    buttonDisabled: !!(uploadButton() && uploadButton().disabled),
                };
            };
            const record = (upload) => ({ id: '__ui_test__', error: null, startedAt: Date.now(), finishedAt: null, results: [], bvc: [], current: null, onlyIds: null, ...upload });
            const first = tpl.videos[0];

            steps.queued = await show(record({ state: 'queued' }));
            steps.running = await show(record({ state: 'running', current: first, active: true }), { [first]: { kind: 'upload', videoId: first, key, ratio: 0.42, uploaded: 42, total: 100, speed: 1234567 } });
            steps.done = await show(record({ state: 'done', finishedAt: Date.now(), results: [{ videoId: first, bvid: 'BV1uiTestA', aid: 1, title: '测试' }, { videoId: tpl.videos[1], bvid: 'BV1uiTestB', aid: 2, title: '测试' }] }));
            steps.failed = await show(record({ state: 'failed', error: '界面测试用的失败原因', finishedAt: Date.now() }));
            // 顶部“主播档案”下拉列表：能展开，每个主播一行，每行后面都有一个删除键
            vm.profileMenuOpen = true;
            await wait(150);
            menu = {
                profiles: vm.profiles.length,
                trigger: !!document.querySelector('.profile-trigger'),
                rows: document.querySelectorAll('.profile-menu .profile-menu-row').length,
                dels: document.querySelectorAll('.profile-menu .profile-menu-delete').length,
                shown: shown(),
            };
            vm.profileMenuOpen = false;
            await wait(60);
            menu.closed = !document.querySelector('.profile-menu');
            restore();
            await wait(150);
            const ok =
                errors.length === 0 &&
                Object.values(steps).every((s) => s.shown && s.banner) &&
                steps.queued.buttonDisabled &&
                steps.running.buttonDisabled &&
                /上传中/.test(steps.running.bannerText) &&
                /42%/.test(steps.running.rowText) &&
                steps.running.rowBars === 1 &&
                /投稿成功/.test(steps.done.bannerText) &&
                /BV1uiTestA/.test(steps.done.bannerText) &&
                /界面测试用的失败原因/.test(steps.failed.bannerText) &&
                menu.rows >= 1 &&
                menu.dels === menu.rows &&
                menu.shown &&
                menu.closed &&
                shown();
            return { ok, steps, menu, errors };
        } catch (e) {
            errors.push(`测试本身出错：${e && e.message}`);
            return { ok: false, steps, menu, errors };
        } finally {
            restore();
            console.error = origError;
            window.removeEventListener('error', onWindowError);
        }
    };
})();
