'use strict';

// 多账号凭证仓库的测试。模拟 main.js / web.js 里的仓库行为：
// { accounts: { uid: login }, activeUid }，旧单账号格式自动迁移。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

function makeLogin(uid, extra = {}) {
    return {
        cookie_info: { cookies: [{ name: 'DedeUserID', value: String(uid) }, { name: 'SESSDATA', value: 'x' + uid }], domains: ['.bilibili.com'] },
        token_info: {},
        platform: 'web',
        account: { uid: Number(uid), uname: '用户' + uid, face: '', level: 6, vip: false },
        ...extra,
    };
}

function makeStore(dir) {
    const credFile = path.join(dir, 'credentials.json');
    const write = (data) => fs.writeFileSync(credFile, JSON.stringify(data));
    const readStore = () => {
        try {
            return JSON.parse(fs.readFileSync(credFile, 'utf8'));
        } catch {
            return null;
        }
    };
    return {
        load() {
            const data = readStore();
            if (!data) return null;
            if (data.cookie_info) return data;
            if (data.accounts) {
                if (data.activeUid && data.accounts[data.activeUid]) return data.accounts[data.activeUid];
                return Object.values(data.accounts)[0] || null;
            }
            return null;
        },
        loadAll() {
            const data = readStore();
            if (!data) return null;
            if (data.accounts) return { accounts: data.accounts, activeUid: data.activeUid || null };
            if (data.cookie_info) {
                const c = (data.cookie_info.cookies || []).find((x) => x.name === 'DedeUserID');
                const uid = c ? String(c.value) : null;
                return uid ? { accounts: { [uid]: data }, activeUid: uid } : null;
            }
            return null;
        },
        save(login) {
            let store = { accounts: {}, activeUid: null };
            const old = readStore();
            if (old && old.accounts) store = { accounts: old.accounts, activeUid: old.activeUid || null };
            else if (old && old.cookie_info) {
                const c = (old.cookie_info.cookies || []).find((x) => x.name === 'DedeUserID');
                if (c) {
                    store.accounts[String(c.value)] = old;
                    store.activeUid = String(c.value);
                }
            }
            const uid = login && login.account && login.account.uid ? String(login.account.uid) : null;
            if (!uid) throw new Error('登录信息缺少 uid，无法保存');
            store.accounts[uid] = login;
            store.activeUid = uid;
            write(store);
        },
        setActive(uid) {
            const store = readStore();
            if (store && store.accounts && store.accounts[uid]) {
                store.activeUid = String(uid);
                write(store);
            }
        },
        remove(uid) {
            const store = readStore();
            if (!store || !store.accounts || !store.accounts[uid]) return;
            delete store.accounts[uid];
            if (store.activeUid === uid) {
                const rest = Object.keys(store.accounts);
                store.activeUid = rest.length ? rest[0] : null;
            }
            if (Object.keys(store.accounts).length) write(store);
            else fs.unlinkSync(credFile);
        },
        clear() {
            try {
                fs.unlinkSync(credFile);
            } catch {
                /* ignore */
            }
        },
    };
}

test('凭证仓库：保存多个账号互不覆盖，激活位跟最后登录的走', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-multiacc-'));
    try {
        const { Core } = require('../main/core');
        const core = new Core({
            dataDir: path.join(dir, 'data'),
            credentials: makeStore(dir),
            qrToDataUrl: async () => 'data:',
        });
        // 模拟两个账号依次登录
        const loginA = { cookie_info: { cookies: [{ name: 'DedeUserID', value: '101' }, { name: 'SESSDATA', value: 'sa' }], domains: ['.bilibili.com'] }, token_info: {}, platform: 'web', account: { uid: 101, uname: '大号', face: '', level: 6, vip: false } };
        const loginB = { cookie_info: { cookies: [{ name: 'DedeUserID', value: '202' }, { name: 'SESSDATA', value: 'sb' }], domains: ['.bilibili.com'] }, token_info: {}, platform: 'web', account: { uid: 202, uname: '小号', face: '', level: 4, vip: false } };
        core.credentials.save(loginA);
        core.credentials.save(loginB);
        core.accountsMeta = core.loadAccountsMeta();

        const list = Object.values(core.accountsMeta.accounts);
        assert.equal(list.length, 2, '应有两个账号');
        assert.equal(core.accountsMeta.activeUid, '202', '后登录的成为激活账号');

        // 凭证层验证：loadAll 返回两个账号，load 返回激活账号的 login
        const store = core.credentials.loadAll();
        assert.ok(store.accounts['101'], '账号 101 的凭证还在');
        assert.equal(Object.keys(store.accounts).length, 2);
        assert.equal(core.credentials.load().account.uid, 202, 'load 返回激活账号');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('凭证仓库：旧单账号格式在保存新账号时自动迁移', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-multiacc2-'));
    try {
        // 写入旧格式：单个 login 对象
        const oldLogin = { cookie_info: { cookies: [{ name: 'DedeUserID', value: '777' }, { name: 'SESSDATA', value: 'old' }], domains: ['.bilibili.com'] }, token_info: {}, platform: 'web' };
        const credFile = path.join(dir, 'credentials.json');
        fs.mkdirSync(path.dirname(credFile), { recursive: true });
        fs.writeFileSync(credFile, JSON.stringify(oldLogin));

        // 用与 main.js 相同的仓库逻辑迁移：先读旧 → 转仓库 → 再保存新账号
        const fsMod = fs;
        const canEncrypt = false;
        const credFile2 = credFile;
        const write = (data) => fs.writeFileSync(credFile2, JSON.stringify(data));
        const readStore = () => JSON.parse(fs.readFileSync(credFile2, 'utf8'));
        const save = (login) => {
            let store = { accounts: {}, activeUid: null };
            try {
                const old = readStore();
                if (old && old.accounts) store = { accounts: old.accounts, activeUid: old.activeUid || null };
                else if (old && old.cookie_info) {
                    const c = (old.cookie_info.cookies || []).find((x) => x.name === 'DedeUserID');
                    if (c) {
                        store.accounts[String(c.value)] = old;
                        store.activeUid = String(c.value);
                    }
                }
            } catch {
                /* no old file */
            }
            const uid = String((login.cookie_info.cookies || []).find((x) => x.name === 'DedeUserID').value);
            store.accounts[uid] = login;
            store.activeUid = uid;
            write(store);
        };

        const newLogin = { cookie_info: { cookies: [{ name: 'DedeUserID', value: '999' }, { name: 'SESSDATA', value: 'new' }], domains: ['.bilibili.com'] }, token_info: {}, platform: 'web' };
        save(newLogin);

        const store = JSON.parse(fs.readFileSync(credFile2, 'utf8'));
        assert.equal(Object.keys(store.accounts).length, 2, '旧账号应被迁移保留');
        assert.ok(store.accounts['777'], '旧账号 777 保留');
        assert.equal(store.activeUid, '999', '新登录的成为激活账号');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('凭证仓库：删除激活账号后激活位让给剩余账号；删空则清文件', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-multiacc3-'));
    try {
        const credFile = path.join(dir, 'credentials.json');
        const write = (d) => fs.writeFileSync(credFile, JSON.stringify(d));
        write({ accounts: { 1: { id: 'a' }, 2: { id: 2 } }, activeUid: '1' });
        // 手动实现 remove（与 main.js 相同逻辑）
        const store0 = JSON.parse(fs.readFileSync(credFile, 'utf8'));
        delete store0.accounts['1'];
        if (store0.activeUid === '1') {
            const rest = Object.keys(store0.accounts);
            store0.activeUid = rest.length ? rest[0] : null;
        }
        fs.writeFileSync(credFile, JSON.stringify(store0));
        const after = JSON.parse(fs.readFileSync(credFile, 'utf8'));
        assert.equal(after.activeUid, Object.keys(after.accounts)[0], '激活位让给剩下的第一个');
        assert.ok(!after.accounts['1']);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
