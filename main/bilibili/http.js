'use strict';

// 极简 HTTP 客户端：基于 Node 内置 http/https，支持 Cookie 头、流式上传请求体和 HTTP 代理（CONNECT 隧道）。

const http = require('http');
const https = require('https');
const tls = require('tls');
const fs = require('fs');

const TRANSIENT_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ESOCKETTIMEDOUT']);

class HttpResponse {
    constructor(status, headers, body) {
        this.status = status;
        this.headers = headers;
        this.body = body;
    }
    get ok() {
        return this.status >= 200 && this.status < 300;
    }
    text() {
        return this.body.toString('utf8');
    }
    json() {
        return JSON.parse(this.text());
    }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const isTransient = (e) => !!(e && (e.transient || TRANSIENT_CODES.has(e.code)));
const transient = (message, code) => Object.assign(new Error(message), { transient: true, code });

function openTunnel(proxyUrl, host, port, timeout) {
    let p;
    try {
        p = new URL(proxyUrl);
    } catch {
        return Promise.reject(new Error(`代理地址无效：${proxyUrl}`));
    }
    const secureProxy = p.protocol === 'https:';
    const lib = secureProxy ? https : http;
    const headers = { Host: `${host}:${port}` };
    if (p.username) {
        headers['Proxy-Authorization'] = `Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64')}`;
    }
    return new Promise((resolve, reject) => {
        const req = lib.request({
            host: p.hostname,
            port: Number(p.port) || (secureProxy ? 443 : 80),
            method: 'CONNECT',
            path: `${host}:${port}`,
            headers,
        });
        req.setTimeout(timeout, () => req.destroy(transient('连接代理超时', 'ETIMEDOUT')));
        req.on('connect', (res, socket) => {
            if (res.statusCode !== 200) {
                socket.destroy();
                reject(new Error(`代理拒绝连接（HTTP ${res.statusCode}）`));
                return;
            }
            resolve(socket);
        });
        req.on('error', reject);
        req.end();
    });
}

/** 走代理时返回一个复用隧道的 agent；不走代理时返回 undefined（用默认 agent）。 */
async function agentFor(url, proxy, timeout) {
    if (!proxy) return undefined;
    const u = new URL(url);
    const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
    const socket = await openTunnel(proxy, u.hostname, port, timeout);
    let connected = socket;
    if (u.protocol === 'https:') {
        connected = await new Promise((resolve, reject) => {
            const s = tls.connect({ socket, servername: u.hostname });
            s.once('secureConnect', () => resolve(s));
            s.once('error', reject);
        });
    }
    const agent = u.protocol === 'https:' ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false });
    agent.createConnection = (_opts, cb) => {
        if (cb) cb(null, connected);
        return connected;
    };
    return agent;
}

function requestOptions(url, { method, headers = {}, bodyBuf, agent }) {
    const u = new URL(url);
    const secure = u.protocol === 'https:';
    const h = Object.assign({ Accept: '*/*' }, headers);
    if (bodyBuf) h['Content-Length'] = bodyBuf.length;
    return {
        lib: secure ? https : http,
        opts: {
            host: u.hostname,
            port: Number(u.port) || (secure ? 443 : 80),
            path: `${u.pathname}${u.search}`,
            method,
            headers: h,
            agent,
            servername: u.hostname,
        },
    };
}

function collect(res, extra) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(new HttpResponse(res.statusCode, res.headers, Buffer.concat(chunks))));
        res.on('error', (e) => reject(Object.assign(e, { transient: true })));
        res.on('aborted', () => reject(transient('连接被中断', 'ECONNRESET')));
        if (extra && extra.onEnd) res.on('end', extra.onEnd);
    });
}

function sendOnce(url, opts) {
    const { lib, opts: o } = requestOptions(url, opts);
    return new Promise((resolve, reject) => {
        const req = lib.request(o, (res) => collect(res).then(resolve, reject));
        req.setTimeout(opts.timeout || 30000, () => req.destroy(transient('请求超时', 'ETIMEDOUT')));
        req.on('error', reject);
        if (opts.bodyBuf) req.write(opts.bodyBuf);
        req.end();
    });
}

/**
 * 普通请求。
 * @param {string} url
 * @param {{method?:string, headers?:object, body?:string|Buffer|null, timeout?:number, proxy?:string|null, retries?:number}} [opts]
 */
async function request(url, opts = {}) {
    const body = opts.body;
    const bodyBuf = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    const retries = opts.retries || 0;
    for (let attempt = 0; ; attempt++) {
        try {
            const agent = await agentFor(url, opts.proxy, opts.timeout || 30000);
            return await sendOnce(url, { ...opts, method: opts.method || 'GET', bodyBuf, agent });
        } catch (e) {
            if (!isTransient(e) || attempt >= retries) throw e;
            await delay(500 * (attempt + 1));
        }
    }
}

/** 把文件的一段作为请求体发出去（用于分片上传）。失败时自动重试并重新打开文件。 */
async function requestFileRange(url, opts) {
    const { method = 'PUT', headers = {}, file, start, length, timeout = 240000, proxy = null, retries = 2, onSent } = opts;
    for (let attempt = 0; ; attempt++) {
        try {
            const agent = await agentFor(url, proxy, 30000);
            return await new Promise((resolve, reject) => {
                const { lib, opts: o } = requestOptions(url, {
                    method,
                    headers: Object.assign({ 'Content-Type': 'application/octet-stream' }, headers),
                    bodyBuf: { length },
                    agent,
                });
                const req = lib.request(o, (res) => {
                    const done = collect(res);
                    done.then(resolve, reject);
                    res.on('end', () => stream.destroy());
                    res.on('close', () => stream.destroy());
                });
                const stream = fs.createReadStream(file, { start, end: start + length - 1, highWaterMark: 1024 * 1024 });
                req.setTimeout(timeout, () => req.destroy(transient('分片上传超时', 'ETIMEDOUT')));
                req.on('error', (e) => {
                    stream.destroy();
                    reject(e);
                });
                stream.on('error', (e) => req.destroy(e));
                if (onSent) stream.on('data', (c) => onSent(c.length));
                stream.pipe(req);
            });
        } catch (e) {
            if (!isTransient(e) || attempt >= retries) throw e;
            await delay(800 * (attempt + 1));
        }
    }
}

module.exports = { request, requestFileRange, HttpResponse, isTransient };
