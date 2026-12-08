/* 浏览器模式桥接：不在 Electron 里运行时，用本地 HTTP 服务代替 preload 提供同样的接口。
   容器 / 局域网访问时服务端要求访问密码：登录后拿到令牌，之后的请求都带上（存在浏览器本地）。 */
(function () {
    'use strict';
    if (window.biliDaily) return;

    const TOKEN_KEY = 'biliDaily.accessToken';
    let token = '';
    try {
        token = localStorage.getItem(TOKEN_KEY) || '';
    } catch {
        /* 隐私模式等情况下存不了，每次都要重新登录 */
    }

    const authHeaders = () => (token ? { Authorization: 'Bearer ' + token } : {});

    function saveToken(t) {
        token = t || '';
        try {
            if (token) localStorage.setItem(TOKEN_KEY, token);
            else localStorage.removeItem(TOKEN_KEY);
        } catch {
            /* ignore */
        }
    }

    /** 服务端说令牌无效：清掉本地令牌并通知界面弹出登录页。 */
    function requireLogin() {
        if (token) saveToken('');
        window.dispatchEvent(new CustomEvent('bili-daily:auth-required'));
    }

    async function invoke(method, params) {
        const r = await fetch('/api', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({ method, params: params || {} }),
        });
        if (r.status === 401) {
            requireLogin();
            return { ok: false, error: '需要先登录', authRequired: true };
        }
        return r.json();
    }

    function onEvent(callback) {
        let stopped = false;
        let since = 0;
        (async () => {
            while (!stopped) {
                try {
                    const r = await fetch(`/events?since=${since}`, { headers: authHeaders() });
                    if (r.status === 401) {
                        stopped = true;
                        requireLogin();
                        return;
                    }
                    const j = await r.json();
                    since = j.last || since;
                    for (const e of j.events || []) if (!stopped) callback(e);
                } catch {
                    if (stopped) return;
                    await new Promise((resolve) => setTimeout(resolve, 1500));
                }
            }
        })();
        return () => {
            stopped = true;
        };
    }

    window.biliDaily = {
        platform: 'web',
        invoke,
        onEvent,
        pathForFile: () => null,
        // 访问密码（容器 / 局域网访问时用）
        auth: {
            async info() {
                const r = await fetch('/app-info', { cache: 'no-store', headers: authHeaders() });
                return r.json();
            },
            async login(password) {
                const r = await fetch('/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password }),
                });
                const j = await r.json().catch(() => ({}));
                if (j.ok && j.token) saveToken(j.token);
                return j;
            },
            async logout() {
                try {
                    await fetch('/logout', { method: 'POST', headers: authHeaders() });
                } catch {
                    /* ignore */
                }
                saveToken('');
            },
        },
    };
})();
