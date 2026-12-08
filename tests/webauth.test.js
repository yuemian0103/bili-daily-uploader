'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { AccessControl, hashPassword, verifyPassword, randomPassword, isLoopback } = require('../main/webauth');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function removeDir(dir) {
    await sleep(150);
    try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        /* 留给系统清理临时目录 */
    }
}

function tmpDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'bili-daily-auth-'));
}

test('密码哈希与校验', () => {
    const h = hashPassword('abc123');
    assert.ok(h.includes(':'));
    assert.ok(verifyPassword('abc123', h));
    assert.ok(!verifyPassword('abc124', h));
    assert.ok(!verifyPassword('abc123', 'not-a-hash'));
    assert.ok(!verifyPassword('abc123', ''));
    const pwd = randomPassword();
    assert.equal(pwd.length, 10);
    assert.ok(/^[A-HJ-NP-Z2-9]{10}$/.test(pwd), '随机密码不含容易看错的字符：' + pwd);
});

test('回环地址不需要密码；局域网地址没有密码时自动生成一个', () => {
    const dir = tmpDir();
    try {
        const local = new AccessControl({ dataDir: dir });
        local.ensureForNetwork('127.0.0.1');
        assert.equal(local.required, false);
        assert.equal(local.check(''), true, '没有密码时任何请求都放行');

        const lan = new AccessControl({ dataDir: dir });
        lan.ensureForNetwork('0.0.0.0');
        assert.equal(lan.required, true, '局域网能访问的地址必须自动生成密码');
        assert.ok(lan.generatedPassword, '应保留自动生成的明文供日志打印');
        assert.ok(fs.existsSync(path.join(dir, '访问密码.json')), '密码应保存到数据目录');
        const saved = fs.readFileSync(path.join(dir, '访问密码.json'), 'utf8');
        assert.ok(!saved.includes(lan.generatedPassword), '文件里不存明文');
        assert.equal(lan.fromEnv, false);

        // 自动生成的密码：服务重启（重新读取）后仍然有效
        const restarted = new AccessControl({ dataDir: dir });
        assert.equal(restarted.required, true);
        assert.ok(restarted.login(lan.generatedPassword).token);
        assert.ok(!restarted.login('wrong').token);

        assert.ok(isLoopback('localhost') && isLoopback('::1'));
        assert.ok(!isLoopback('0.0.0.0') && !isLoopback('192.168.1.10'));
    } finally {
        removeDir(dir);
    }
});

test('令牌：重启后仍有效，退出后失效，修改密码后全部失效', () => {
    const dir = tmpDir();
    try {
        const ac = new AccessControl({ dataDir: dir });
        ac.ensureForNetwork('0.0.0.0');
        const { token } = ac.login(ac.generatedPassword);
        assert.ok(/^[0-9a-f]+\.[0-9a-f]{12}\.[0-9a-f]{64}$/.test(token));
        assert.equal(ac.check(token), true);
        assert.equal(ac.check('x.y.z'), false);
        assert.equal(ac.check(''), false);
        assert.equal(ac.check(token + '0'), false, '被改动过的令牌无效');
        assert.equal(ac.check(token.replace(/[0-9a-f]$/, (c) => (c === '0' ? '1' : '0'))), false, '签名对不上就无效');

        // 重新加载（相当于容器重启）：令牌还在
        const restarted = new AccessControl({ dataDir: dir });
        assert.equal(restarted.check(token), true, '重启后已登录的浏览器不用重新登录');

        // 退出登录：令牌作废
        restarted.logout(token);
        assert.equal(restarted.check(token), false);

        const second = restarted.login(ac.generatedPassword).token;
        assert.equal(restarted.check(second), true);
        // 修改密码：旧令牌全部失效，新密码能登录
        restarted.setPassword('newpass99');
        assert.equal(restarted.check(second), false);
        assert.ok(!restarted.login(ac.generatedPassword).token);
        const third = restarted.login('newpass99').token;
        assert.equal(restarted.check(third), true);

        assert.throws(() => restarted.setPassword('12'), /至少/);
        assert.throws(() => restarted.setPassword('x'.repeat(65)), /最多/);
    } finally {
        removeDir(dir);
    }
});

test('环境变量密码：不能在界面修改，改环境变量后旧令牌失效', () => {
    const dir = tmpDir();
    try {
        const ac = new AccessControl({ dataDir: dir, envPassword: 'env-pass-1' });
        assert.equal(ac.required, true);
        assert.equal(ac.fromEnv, true);
        assert.equal(ac.generatedPassword, null);
        assert.ok(!ac.login('wrong').token);
        const { token } = ac.login('env-pass-1');
        assert.equal(new AccessControl({ dataDir: dir, envPassword: 'env-pass-1' }).check(token), true, '环境变量不变，重启后令牌仍有效');
        assert.equal(new AccessControl({ dataDir: dir, envPassword: 'env-pass-2' }).check(token), false, '改了环境变量，旧令牌失效');
        assert.throws(() => ac.setPassword('another1'), /环境变量/);
        assert.ok(!fs.existsSync(path.join(dir, '访问密码.json')), '环境变量方式不往数据目录写文件');
    } finally {
        removeDir(dir);
    }
});

test('连续输错会被暂时锁定', () => {
    const dir = tmpDir();
    try {
        const ac = new AccessControl({ dataDir: dir, envPassword: 'correct-1' });
        for (let i = 0; i < 4; i++) assert.ok(!ac.login('nope').token);
        assert.ok(ac.login('correct-1').token, '输对后重新计数');
        for (let i = 0; i < 5; i++) assert.ok(!ac.login('nope').token);
        const locked = ac.login('correct-1'); // 锁定期间即使密码正确也拒绝
        assert.ok(!locked.token);
        assert.ok(locked.retryAfter > 0);
        assert.match(locked.error, /稍后/);
    } finally {
        removeDir(dir);
    }
});
