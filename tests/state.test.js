'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Core } = require('../main/core');

function makeCore(dir) {
    return new Core({
        dataDir: path.join(dir, 'data'),
        credentials: { load: () => null, save: () => {}, clear: () => {} },
        qrToDataUrl: async () => '',
    });
}

test('状态事件推送的是界面用的完整视图（dates / summary / runtime），与 state:get 一致', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-daily-state-'));
    const core = makeCore(dir);
    try {
        const states = [];
        core.on('event', (e) => {
            if (e.type === 'state') states.push(e.state);
        });
        const file = path.join(dir, '某某_2025-01-02 20-00-00.flv');
        fs.writeFileSync(file, Buffer.alloc(4096, 1));
        core.handle('import', { paths: [file] });
        await new Promise((r) => setTimeout(r, 200));

        assert.ok(states.length >= 1, '导入后应推送状态事件');
        const pushed = states[states.length - 1];
        const fetched = await core.handle('state:get');
        for (const key of ['dates', 'runtime']) assert.ok(pushed[key], '状态事件里应有 ' + key);
        // runtime 里有随时间变化的队列状态，只比较结构；dates 是稳定的，可以整体比较
        assert.deepEqual(pushed.dates, fetched.dates, '状态事件的 dates 应与 state:get 一致');
        assert.deepEqual(Object.keys(pushed.runtime).sort(), Object.keys(fetched.runtime).sort());
        assert.deepEqual(pushed.dates, ['2025-01-02']);
        const t = pushed.templates['2025-01-02'];
        assert.equal(t.summary.total, 1, '模板上应带 summary');
        assert.ok(t.rendered && t.rendered.title, '模板上应带渲染结果');
        assert.equal(pushed.runtime.monitor.running, false, '应带监控状态');
    } finally {
        core.monitor.stop('manual', true);
        // 等 emitState 的防抖定时器把 state.json 写完，再删目录（Windows 下写入中会 EPERM）
        await new Promise((r) => setTimeout(r, 250));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    }
});
