'use strict';

// B 站登录：TV 端扫码（与 biliup 相同的接口与 appkey）、令牌续期、以及从 Cookie 文本 / biliup 的 cookie.json 导入。

const crypto = require('crypto');
const { request } = require('./http');

const UA_WEB = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const APPKEY_TV = '4409e2ce8ffd12b8';
const APPSEC_TV = '59b43e04ad6965f34319062b478f83dd';
const APPKEY_ANDROID = '783bbb7264451d82';
const APPSEC_ANDROID = '2653583c8873dea268ab9386918b1d65';

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

class BiliError extends Error {
    constructor(message, code, data) {
        super(message);
        this.name = 'BiliError';
        this.code = code;
        this.data = data;
    }
}

/** 按 B 站开放平台的规则签名：参数按 key 排序后拼接，末尾加 appsec 再取 md5。 */
function signedForm(params, appsec) {
    const keys = Object.keys(params).sort();
    const str = keys.map((k) => `${k}=${params[k]}`).join('&');
    return `${str}&sign=${md5(str + appsec)}`;
}

const baseHeaders = () => ({
    'User-Agent': UA_WEB,
    Referer: 'https://www.bilibili.com/',
    'Content-Type': 'application/x-www-form-urlencoded',
});

function unwrap(res) {
    let j;
    try {
        j = res.json();
    } catch {
        throw new BiliError(`B 站返回了无法解析的内容（HTTP ${res.status}）`, res.status);
    }
    return j;
}

/** 申请扫码登录二维码。 */
async function qrAuth({ proxy } = {}) {
    const form = signedForm({ appkey: APPKEY_TV, local_id: '0', ts: Math.floor(Date.now() / 1000) }, APPSEC_TV);
    const res = await request('https://passport.bilibili.com/x/passport-tv-login/qrcode/auth_code', { method: 'POST', headers: baseHeaders(), body: form, proxy });
    const j = unwrap(res);
    if (j.code !== 0 || !j.data || !j.data.auth_code) throw new BiliError(j.message || '获取二维码失败', j.code);
    return { authCode: j.data.auth_code, url: j.data.url };
}

/** 轮询扫码状态。 */
async function qrPoll(authCode, { proxy } = {}) {
    const form = signedForm({ appkey: APPKEY_TV, auth_code: authCode, local_id: '0', ts: Math.floor(Date.now() / 1000) }, APPSEC_TV);
    const res = await request('https://passport.bilibili.com/x/passport-tv-login/qrcode/poll', { method: 'POST', headers: baseHeaders(), body: form, proxy, retries: 1 });
    const j = unwrap(res);
    if (j.code === 0 && j.data && j.data.cookie_info) return { status: 'success', login: Object.assign({ platform: 'BiliTV' }, j.data) };
    if (j.code === 86038) return { status: 'expired', message: '二维码已过期' };
    if (j.code === 86039 || j.code === 86090) return { status: 'pending', message: j.code === 86090 ? '已扫码，等待确认' : '等待扫码' };
    return { status: 'error', message: j.message || `登录失败（${j.code}）`, code: j.code };
}

/** access_key 是否需要续期。没有 access_key（Cookie 导入的账号）时直接返回 false。 */
async function needsRefresh(login, { proxy } = {}) {
    if (!login || !login.token_info || !login.token_info.access_token) return false;
    const qs = signedForm(
        { access_key: login.token_info.access_token, actionKey: 'appkey', appkey: APPKEY_ANDROID, ts: Math.floor(Date.now() / 1000) },
        APPSEC_ANDROID
    );
    const res = await request(`https://passport.bilibili.com/x/passport-login/oauth2/info?${qs}`, { headers: { 'User-Agent': UA_WEB }, proxy });
    const j = unwrap(res);
    if (j.code !== 0) {
        // 令牌已失效：交给上层按“未登录”处理
        throw new BiliError(j.message || '登录已失效', j.code);
    }
    return !!(j.data && j.data.refresh);
}

async function refresh(login, { proxy } = {}) {
    const qs = signedForm(
        {
            access_key: login.token_info.access_token,
            actionKey: 'appkey',
            appkey: APPKEY_TV,
            refresh_token: login.token_info.refresh_token,
            ts: Math.floor(Date.now() / 1000),
        },
        APPSEC_TV
    );
    const res = await request('https://passport.bilibili.com/x/passport-login/oauth2/refresh_token', { method: 'POST', headers: baseHeaders(), body: qs, proxy });
    const j = unwrap(res);
    if (j.code !== 0 || !j.data || !j.data.cookie_info) throw new BiliError(j.message || '续期失败', j.code);
    return Object.assign({}, login, j.data, { platform: login.platform || 'BiliTV' });
}

function cookiesOf(login) {
    if (!login || !login.cookie_info || !Array.isArray(login.cookie_info.cookies)) return [];
    return login.cookie_info.cookies.filter((c) => c && c.name);
}

function cookieHeader(login) {
    return cookiesOf(login)
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');
}

function cookieValue(login, name) {
    const c = cookiesOf(login).find((x) => x.name === name);
    return c ? c.value : null;
}

/** 从浏览器里复制的 Cookie 文本生成登录信息（只有 Cookie，没有 access_key，无法续期）。 */
function loginFromCookieText(text) {
    const cookies = [];
    for (const part of String(text).split(';')) {
        const i = part.indexOf('=');
        if (i <= 0) continue;
        const name = part.slice(0, i).trim();
        const value = part.slice(i + 1).trim();
        if (name) cookies.push({ name, value });
    }
    const has = (n) => cookies.some((c) => c.name === n);
    if (!has('SESSDATA') || !has('bili_jct') || !has('DedeUserID')) {
        throw new BiliError('Cookie 里缺少 SESSDATA、bili_jct 或 DedeUserID，请复制完整的 Cookie');
    }
    return { cookie_info: { cookies, domains: ['.bilibili.com'] }, sso: [], token_info: {}, platform: 'web' };
}

/** 获取当前账号信息；未登录时返回 null。 */
async function nav(login, { proxy } = {}) {
    const res = await request('https://api.bilibili.com/x/web-interface/nav', {
        headers: { 'User-Agent': UA_WEB, Referer: 'https://www.bilibili.com/', Cookie: cookieHeader(login) },
        proxy,
    });
    const j = unwrap(res);
    if (j.code !== 0 || !j.data || !j.data.isLogin) return null;
    return {
        uid: j.data.mid,
        uname: j.data.uname,
        face: j.data.face,
        level: j.data.level_info ? j.data.level_info.current_level : 0,
        vip: !!(j.data.vipStatus || (j.data.vip && j.data.vip.status)),
    };
}

module.exports = { BiliError, signedForm, qrAuth, qrPoll, needsRefresh, refresh, cookieHeader, cookieValue, cookiesOf, loginFromCookieText, nav, UA_WEB };
