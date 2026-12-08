'use strict';

// 模拟 B 站的上传与提交接口，用于在不联网、不登录的情况下测试完整流程。
const http = require('http');
const assert = require('node:assert');

function startMockBili(options = {}) {
    const state = { chunks: {}, submits: [], lastParts: null, uploadIds: 0, puts: 0 };
    // bindHost / advertiseHost：测试容器里的服务时，模拟服务跑在宿主机上，容器要通过 host.docker.internal 访问它
    const bindHost = options.bindHost || '127.0.0.1';
    const advertise = options.advertiseHost || '127.0.0.1';
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        const json = (obj, status = 200) => {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(obj));
        };
        const readBody = () =>
            new Promise((r) => {
                const c = [];
                req.on('data', (d) => c.push(d));
                req.on('end', () => r(Buffer.concat(c)));
            });
        (async () => {
            if (u.pathname === '/OK') {
                res.end('ok');
                return;
            }
            if (u.pathname === '/preupload') {
                if (u.searchParams.get('r') === 'probe') {
                    json({ OK: 1, lines: [{ os: 'upos', query: 'zone=cs&upcdn=mock&probe_version=20221109', probe_url: `http://${advertise}:${server.address().port}/OK` }], probe: { get: 1 } });
                } else {
                    assert.ok(req.headers.cookie.includes('SESSDATA='), '预上传需要带 Cookie');
                    json({ OK: 1, chunk_size: 65536, auth: 'mockauth', endpoint: `http://${advertise}:${server.address().port}`, biz_id: 1, upos_uri: 'upos://mockbucket/abc123.mp4' });
                }
                return;
            }
            if (u.pathname === '/mockbucket/abc123.mp4') {
                if (req.method === 'POST' && u.searchParams.has('uploads')) {
                    assert.equal(req.headers['x-upos-auth'], 'mockauth');
                    json({ upload_id: `up${++state.uploadIds}` });
                    return;
                }
                if (req.method === 'PUT') {
                    const body = await readBody();
                    assert.equal(body.length, Number(u.searchParams.get('size')), '分片长度应与 size 参数一致');
                    assert.equal(req.headers['content-length'], String(body.length));
                    state.chunks[u.searchParams.get('uploadId') + ':' + u.searchParams.get('chunk')] = body;
                    state.puts++;
                    json({ etag: 'e' });
                    return;
                }
                if (req.method === 'POST') {
                    const body = JSON.parse((await readBody()).toString('utf8'));
                    state.lastParts = body.parts;
                    json({ OK: 1 });
                    return;
                }
            }
            if (u.pathname === '/x/vu/web/add/v3') {
                const studio = JSON.parse((await readBody()).toString('utf8'));
                assert.ok(u.searchParams.get('csrf') === 'csrf');
                state.submits.push(studio);
                if (studio.videos.length > 1 && options.failMulti !== false) {
                    json({ code: 21588, data: { bvc_check: { 1: '该视频内部存在时间戳跳变，请检查文件并重新压制后再上传。' } }, message: '您的视频存在问题，请检查后重新上传', ttl: 1 });
                } else {
                    json({ code: 0, data: { aid: 1, bvid: 'BV1mock' }, message: '0', ttl: 1 });
                }
                return;
            }
            res.writeHead(404);
            res.end('{}');
        })().catch((e) => {
            res.writeHead(500);
            res.end(e.message);
        });
    });
    return new Promise((resolve) => {
        server.listen(0, bindHost, () => resolve({ server, state, port: server.address().port }));
    });
}

module.exports = { startMockBili };
