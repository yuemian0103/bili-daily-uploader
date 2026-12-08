'use strict';

// 网页 / 容器模式的访问保护：一个访问密码 + 登录后发放的令牌。
//
// 密码来源（优先级从高到低）：
//   1. 环境变量 BILI_DAILY_PASSWORD（容器里最常用；这种情况下不能在界面里改）
//   2. 数据目录里的“访问密码.json”（保存的是 scrypt 哈希，不存明文）
//   3. 都没有：如果服务监听的不是本机回环地址（局域网能访问），自动生成一个随机密码并打印到日志
//
// 令牌是“过期时间.编号.签名”，签名密钥保存在数据目录（环境变量密码时由密码推导），
// 所以容器重启后已登录的浏览器不用重新登录；修改密码会让所有令牌失效。

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FILE_NAME = '访问密码.json';
const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000;
const MIN_LENGTH = 4;
const MAX_LENGTH = 64;
// 去掉容易看错的字符（0 O 1 l I）
const RANDOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function hashPassword(password, salt) {
    const s = salt || crypto.randomBytes(16).toString('hex');
    const h = crypto.scryptSync(String(password), s, 32, { N: 16384, r: 8, p: 1 }).toString('hex');
    return `${s}:${h}`;
}

function verifyPassword(password, stored) {
    const text = String(stored || '');
    const i = text.indexOf(':');
    if (i <= 0) return false;
    let expect;
    try {
        expect = Buffer.from(hashPassword(password, text.slice(0, i)).slice(i + 1), 'hex');
    } catch {
        return false;
    }
    const actual = Buffer.from(text.slice(i + 1), 'hex');
    return expect.length === actual.length && crypto.timingSafeEqual(expect, actual);
}

function randomPassword() {
    const bytes = crypto.randomBytes(10);
    let out = '';
    for (const b of bytes) out += RANDOM_ALPHABET[b % RANDOM_ALPHABET.length];
    return out;
}

const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');

const isLoopback = (host) => host === '127.0.0.1' || host === 'localhost' || host === '::1';

class AccessControl {
    /**
     * @param {{ dataDir: string, envPassword?: string }} opts
     */
    constructor(opts) {
        this.dataDir = opts.dataDir;
        this.file = path.join(opts.dataDir, FILE_NAME);
        this.envPassword = typeof opts.envPassword === 'string' && opts.envPassword ? opts.envPassword : null;
        this.storedHash = null;
        this.secret = null;
        this.generatedPassword = null; // 自动生成时保留明文，供启动日志打印
        this.revoked = new Map(); // 令牌编号 → 过期时间
        this.fails = 0;
        this.lockedUntil = 0;
        if (this.envPassword) {
            this.storedHash = hashPassword(this.envPassword);
            // 签名密钥由密码推导：环境变量不变，重启后令牌仍然有效；改了密码，旧令牌自然失效
            this.secret = hmac('bili-daily-secret:' + this.envPassword, 'key');
        } else {
            try {
                const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
                this.storedHash = saved.hash || null;
                this.secret = saved.secret || null;
            } catch {
                /* 还没有设置过密码 */
            }
        }
    }

    /** 是否需要登录。 */
    get required() {
        return !!this.storedHash;
    }

    /** 密码是否由环境变量指定（界面上不能改）。 */
    get fromEnv() {
        return !!this.envPassword;
    }

    /** 监听在非回环地址（局域网能访问）而又没有密码时，自动生成一个，避免任何人打开就能用你的 B 站账号投稿。 */
    ensureForNetwork(host) {
        if (this.storedHash || isLoopback(host)) return;
        const pwd = randomPassword();
        this.storedHash = hashPassword(pwd);
        this.secret = crypto.randomBytes(32).toString('hex');
        this.generatedPassword = pwd;
        this.saveFile();
    }

    saveFile() {
        try {
            fs.mkdirSync(this.dataDir, { recursive: true });
            fs.writeFileSync(this.file, JSON.stringify({ hash: this.storedHash, secret: this.secret, updatedAt: Date.now() }, null, 2));
        } catch (e) {
            throw new Error(`无法把访问密码保存到数据目录（${this.dataDir}）：${e.message}`);
        }
    }

    /** 校验密码，成功返回 { token }，失败返回 { error, retryAfter? }。 */
    login(password) {
        const now = Date.now();
        if (now < this.lockedUntil) return { error: '尝试次数太多，请稍后再试', retryAfter: Math.ceil((this.lockedUntil - now) / 1000) };
        if (!this.storedHash) return { error: '服务端没有设置访问密码' };
        if (!verifyPassword(password, this.storedHash)) {
            this.fails++;
            if (this.fails % 5 === 0) {
                // 连续输错：锁 30 秒，之后每再错 5 次翻倍，最长 5 分钟
                const wait = Math.min(30000 * 2 ** (this.fails / 5 - 1), 300000);
                this.lockedUntil = Date.now() + wait;
                return { error: '密码不正确，尝试次数太多，请稍后再试', retryAfter: Math.ceil(wait / 1000) };
            }
            return { error: '密码不正确' };
        }
        this.fails = 0;
        this.lockedUntil = 0;
        return { token: this.issueToken(now) };
    }

    issueToken(now = Date.now()) {
        if (!this.secret) {
            // 旧版本存的文件里没有签名密钥：补上
            this.secret = crypto.randomBytes(32).toString('hex');
            this.saveFile();
        }
        const expiresAt = now + TOKEN_TTL_MS;
        const id = crypto.randomBytes(6).toString('hex');
        const body = `${expiresAt.toString(16)}.${id}`;
        return `${body}.${hmac(this.secret, body)}`;
    }

    check(token) {
        if (!this.required) return true;
        const m = /^([0-9a-f]{10,16})\.([0-9a-f]{12})\.([0-9a-f]{64})$/i.exec(String(token || ''));
        if (!m || !this.secret) return false;
        const expect = hmac(this.secret, `${m[1]}.${m[2]}`);
        if (expect.length !== m[3].length || !crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(m[3].toLowerCase()))) return false;
        const expiresAt = parseInt(m[1], 16);
        if (!(expiresAt > Date.now())) return false;
        return !this.revoked.has(m[2].toLowerCase());
    }

    logout(token) {
        const m = /^([0-9a-f]{10,16})\.([0-9a-f]{12})\./i.exec(String(token || ''));
        if (m) this.revoked.set(m[2].toLowerCase(), parseInt(m[1], 16));
    }

    /** 修改密码（环境变量指定密码时不允许）。所有已登录的浏览器都会被退出。 */
    setPassword(newPassword) {
        if (this.envPassword) throw new Error('访问密码由环境变量 BILI_DAILY_PASSWORD 指定，请修改环境变量后重建容器');
        const pwd = String(newPassword || '');
        if (pwd.length < MIN_LENGTH) throw new Error(`新密码至少 ${MIN_LENGTH} 位`);
        if (pwd.length > MAX_LENGTH) throw new Error(`新密码最多 ${MAX_LENGTH} 位`);
        this.storedHash = hashPassword(pwd);
        this.secret = crypto.randomBytes(32).toString('hex');
        this.generatedPassword = null;
        this.revoked.clear();
        this.saveFile();
    }
}

module.exports = { AccessControl, hashPassword, verifyPassword, randomPassword, isLoopback };
