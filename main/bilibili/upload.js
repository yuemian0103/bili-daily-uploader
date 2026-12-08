'use strict';

// 视频上传：预上传选线路 → upos 分片上传 → 合并分片，得到提交稿件时用的 filename。
// 协议与 biliup / biliup-rs 的 Upos 实现保持一致。

const fs = require('fs');
const path = require('path');
const { request, requestFileRange } = require('./http');
const { cookieHeader, UA_WEB } = require('./auth');

class RateLimitError extends Error {
    constructor(message, code) {
        super(message || '上传过于频繁，被 B 站限流');
        this.name = 'RateLimitError';
        this.code = code || 601;
    }
}

// 线路：query 为预上传时附带的参数，probe 为测速地址
const LINES = {
    bda2: { name: 'bda2', query: 'probe_version=20221109&upcdn=bda2&zone=cs', probe: '//upos-cs-upcdnbda2.bilivideo.com/OK' },
    bldsa: { name: 'bldsa', query: 'zone=cs&upcdn=bldsa&probe_version=20221109', probe: '//upos-cs-upcdnbldsa.bilivideo.com/OK' },
    cnbldsa: { name: 'cnbldsa', query: 'zone=cs&upcdn=cnbldsa&probe_version=20221109', probe: '//upos-cs-upcdnbldsa.bilivideo.cn/OK' },
    andsa: { name: 'andsa', query: 'zone=cs&upcdn=andsa&probe_version=20221109', probe: '//c3350892csdsa.anitama.cn/OK' },
    atdsa: { name: 'atdsa', query: 'zone=cs&upcdn=atdsa&probe_version=20221109', probe: '//c3350892csdsa.anitama.net/OK' },
    cnbd: { name: 'cnbd', query: 'probe_version=20221109&upcdn=cnbd&zone=cs', probe: '//upos-cs-upcdnbd.bilivideo.cn/OK' },
    anbd: { name: 'anbd', query: 'probe_version=20221109&upcdn=anbd&zone=cs', probe: '//c3350892csbd.anitama.cn/OK' },
    atbd: { name: 'atbd', query: 'probe_version=20221109&upcdn=atbd&zone=cs', probe: '//c3350892csbd.anitama.net/OK' },
    tx: { name: 'tx', query: 'zone=cs&upcdn=tx&probe_version=20221109', probe: '//upos-cs-upcdntx.bilivideo.com/OK' },
    cntx: { name: 'cntx', query: 'zone=cs&upcdn=cntx&probe_version=20221109', probe: '//upos-cs-upcdntx.bilivideo.com/OK' },
    antx: { name: 'antx', query: 'zone=cs&upcdn=antx&probe_version=20221109', probe: '//c3350892cstx.anitama.cn/OK' },
    attx: { name: 'attx', query: 'zone=cs&upcdn=attx&probe_version=20221109', probe: '//c3350892cstx.anitama.net/OK' },
    txa: { name: 'txa', query: 'zone=cs&upcdn=txa&probe_version=20221109', probe: '//upos-cs-upcdntxa.bilivideo.com/OK' },
    alia: { name: 'alia', query: 'zone=cs&upcdn=alia&probe_version=20221109', probe: '//upos-cs-upcdnalia.bilivideo.com/OK' },
    estx: { name: 'estx', query: 'probe_version=20250923&upcdn=estx&zone=cs', probe: '//e17962d5cstx.esheep.com/OK' },
    akbd: { name: 'akbd', query: 'probe_version=20250923&upcdn=akbd&zone=cs', probe: '//bb27c891csbd.aikobo.cn/OK' },
};
const LINE_NAMES = Object.keys(LINES);

const API_BASE = () => process.env.BILI_DAILY_API_BASE || 'https://member.bilibili.com';

const memberHeaders = (login, extra) =>
    Object.assign(
        {
            'User-Agent': UA_WEB,
            Referer: 'https://member.bilibili.com/',
            Origin: 'https://member.bilibili.com',
            Accept: 'application/json, text/plain, */*',
            Cookie: cookieHeader(login),
        },
        extra || {}
    );

function absProbe(p) {
    return /^https?:/.test(p) ? p : `https:${p}`;
}

/** 向 B 站要线路列表并逐个测速，返回最快的线路名。 */
async function probeLine({ login, proxy }) {
    const res = await request(`${API_BASE()}/preupload?r=probe`, { headers: memberHeaders(login), proxy });
    let j;
    try {
        j = res.json();
    } catch {
        throw new Error(`获取上传线路失败（HTTP ${res.status}）`);
    }
    const lines = Array.isArray(j.lines) ? j.lines : [];
    const get = j.probe && j.probe.get;
    const postBytes = j.probe && Number(j.probe.post) > 0 ? Number(j.probe.post) * 1024 * 1024 : 102400;
    let best = null;
    await Promise.all(
        lines.map(async (line) => {
            if (!line.probe_url) return;
            const started = Date.now();
            try {
                const r = await request(absProbe(line.probe_url), {
                    method: get ? 'GET' : 'POST',
                    headers: { 'User-Agent': UA_WEB, Origin: 'https://member.bilibili.com', Referer: 'https://member.bilibili.com/' },
                    body: get ? null : Buffer.alloc(postBytes),
                    timeout: 5000,
                });
                const cost = Date.now() - started;
                if (r.ok && (!best || cost < best.cost)) best = { name: line.upcdn || '', query: line.query, probe: line.probe_url, cost };
            } catch {
                /* 这条线路不通就跳过 */
            }
        })
    );
    if (!best) throw new Error('所有上传线路测速都失败了，请检查网络');
    // B 站返回的线路名可能不在本地列表里，直接用返回的 query 与 probe
    if (!LINES[best.name]) LINES[best.name] = { name: best.name, query: best.query, probe: best.probe };
    return best.name;
}

function resolveLine(pref, probed) {
    if (pref && pref !== 'auto' && LINES[pref]) return LINES[pref];
    return LINES[probed] || LINES.bldsa;
}

/** 预上传：申请 bucket、鉴权与分片大小。 */
async function preupload({ login, proxy, line, fileName, size }) {
    const qs = `${line.query}&r=upos&profile=ugcupos%2Fbup&ssl=0&version=2.14.0&build=2140000&name=${encodeURIComponent(fileName)}&size=${size}`;
    const res = await request(`${API_BASE()}/preupload?${qs}`, { headers: memberHeaders(login), proxy, retries: 1 });
    let j = {};
    try {
        j = res.json();
    } catch {
        /* 非 JSON 的错误响应 */
    }
    if (!res.ok || j.OK === 0) {
        if (j.code === 601 || res.status === 601) throw new RateLimitError(j.message || '上传过快，被 B 站限流', 601);
        throw new Error(j.message || `预上传失败（HTTP ${res.status}）`);
    }
    if (!j.upos_uri || !j.auth || !j.endpoint) throw new Error('预上传返回的数据不完整');
    return {
        chunkSize: Number(j.chunk_size) || 5 * 1024 * 1024,
        auth: j.auth,
        endpoint: j.endpoint,
        bizId: j.biz_id,
        uposUri: j.upos_uri,
    };
}

function truncateFileName(name) {
    const chars = Array.from(name);
    return chars.length >= 80 ? `${chars.slice(0, 77).join('')}...` : name;
}

/**
 * 上传一个文件。
 * @returns {Promise<{filename:string}>} 提交稿件时 videos[].filename 要填的值
 */
async function uploadVideo({ login, proxy, line = 'auto', path: filePath, concurrency = 3, onProgress, signal }) {
    const size = fs.statSync(filePath).size;
    const fileName = path.basename(filePath);
    if (!(size > 0)) throw new Error('文件大小为 0');

    let probed = 'bldsa';
    if (!line || line === 'auto') {
        try {
            probed = await probeLine({ login, proxy });
        } catch (e) {
            probed = 'bldsa';
        }
    }
    const useLine = resolveLine(line, probed);
    const bucket = await preupload({ login, proxy, line: useLine, fileName, size });
    // endpoint 形如 //upos-cs-upcdnbda2.bilivideo.com，需补协议；已带协议的原样使用
    const endpoint = /^https?:/i.test(bucket.endpoint) ? bucket.endpoint : `https:${bucket.endpoint}`;
    const url = `${endpoint}/${bucket.uposUri.replace(/^upos:\/\//, '')}`;
    const uposHeaders = { 'X-Upos-Auth': bucket.auth, 'User-Agent': UA_WEB, Origin: 'https://member.bilibili.com', Referer: 'https://member.bilibili.com/' };

    throwIfAborted(signal);
    // 1) 申请 uploadId
    const init = await request(`${url}?uploads&output=json`, { method: 'POST', headers: uposHeaders, proxy, timeout: 60000, retries: 1 });
    let initJson = {};
    try {
        initJson = init.json();
    } catch {
        /* 下面统一报错 */
    }
    const uploadId = initJson.upload_id || initJson.uploadId;
    if (!init.ok || !uploadId) throw new Error(initJson.message || `初始化上传失败（HTTP ${init.status}）`);

    // 2) 分片并发上传
    const chunkSize = bucket.chunkSize;
    const chunks = Math.ceil(size / chunkSize);
    let uploaded = 0;
    let next = 0;
    const parts = new Array(chunks);
    const report = () => onProgress && onProgress({ uploaded, total: size, chunksDone: parts.filter(Boolean).length });
    const worker = async () => {
        for (;;) {
            if (signal && signal.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' });
            const i = next++;
            if (i >= chunks) return;
            const start = i * chunkSize;
            const length = Math.min(chunkSize, size - start);
            const qs = `uploadId=${encodeURIComponent(uploadId)}&chunks=${chunks}&total=${size}&chunk=${i}&size=${length}&partNumber=${i + 1}&start=${start}&end=${start + length}`;
            let lastErr;
            for (let attempt = 0; attempt < 3; attempt++) {
                try {
                    const r = await requestFileRange(`${url}?${qs}`, {
                        method: 'PUT',
                        headers: uposHeaders,
                        file: filePath,
                        start,
                        length,
                        proxy,
                        retries: 0,
                        onSent: (n) => {
                            uploaded += n;
                            report();
                        },
                    });
                    if (r.ok) {
                        parts[i] = { partNumber: i + 1, eTag: 'etag' };
                        report();
                        lastErr = null;
                        break;
                    }
                    let msg = '';
                    try {
                        msg = r.json().message || '';
                    } catch {
                        /* 没有 JSON 正文 */
                    }
                    lastErr = new Error(msg || `分片 ${i + 1} 上传失败（HTTP ${r.status}）`);
                    // 重试这一片前先扣回已经计入的进度
                    uploaded = Math.max(0, uploaded - length);
                } catch (e) {
                    if (e.code === 'ABORTED') throw e;
                    lastErr = e;
                    uploaded = Math.max(0, uploaded - length);
                }
            }
            if (lastErr) throw lastErr;
        }
    };
    try {
        await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, chunks)) }, worker));
    } finally {
        if (signal && signal.aborted && uploaded < size) uploaded = Math.min(uploaded, size);
    }
    if (parts.some((p) => !p)) throw new Error('有分片没有上传成功');
    uploaded = size;
    report();

    // 3) 合并分片
    const doneQs = `name=${encodeURIComponent(fileName)}&uploadId=${encodeURIComponent(uploadId)}&biz_id=${bucket.bizId}&output=json&profile=ugcupos%2Fbup`;
    const done = await request(`${url}?${doneQs}`, {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, uposHeaders),
        body: JSON.stringify({ parts }),
        proxy,
        timeout: 60000,
        retries: 1,
    });
    let doneJson = {};
    try {
        doneJson = done.json();
    } catch {
        /* 下面报错 */
    }
    if (!done.ok || doneJson.OK !== 1) throw new Error(doneJson.message || `合并分片失败（HTTP ${done.status}）`);
    return { filename: truncateFileName(path.basename(bucket.uposUri, path.extname(bucket.uposUri))), uploadId };
}

function throwIfAborted(signal) {
    if (signal && signal.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' });
}

module.exports = { uploadVideo, probeLine, preupload, LINES, LINE_NAMES, RateLimitError };
