'use strict';

// 打包收尾：dist/分日投稿助手 已经就位（rename 完成）时，跳过前半段直接做：
//   1. 压缩桌面版 zip；2. 组装容器版；3. 清理 _build。
// 用法：node tools/package-finish.js

const fs = require('fs');
const path = require('path');
const { writeZip } = require('./zip');
const { walk, rmrf } = require('./package');
const { buildContainer } = require('./container-build');

const root = path.join(__dirname, '..');
const pkg = require('../package.json');
const DIST = path.join(root, 'dist');
const APP_NAME = pkg.productName;
const outDir = path.join(DIST, APP_NAME);

const log = (m) => console.log(m);
const mb = (p) => (fs.statSync(p).size / 1048576).toFixed(1) + ' MB';

if (!fs.existsSync(path.join(outDir, APP_NAME + '.exe'))) {
    console.error('未找到 ' + outDir + '，请先运行 node tools/package.js');
    process.exit(1);
}

log('压缩桌面版 zip …');
const zipPath = path.join(DIST, `${APP_NAME}-v${pkg.version}-win64-x64.zip`);
const prefix = `${APP_NAME}/`;
writeZip(
    zipPath,
    walk(outDir, '').map((f) => ({ name: prefix + f.rel.replace(/\\/g, '/'), data: fs.readFileSync(f.abs) }))
);
log('  ' + zipPath + '（' + mb(zipPath) + '）');

const container = buildContainer({ log });
log('  容器版压缩包：' + container.zipPath + '（' + mb(container.zipPath) + '）');

log('清理 _build …');
rmrf(path.join(DIST, '_build'));

log('');
log('收尾完成，交付物：');
log('  桌面版文件夹：' + outDir);
log('  可执行文件：  ' + path.join(outDir, APP_NAME + '.exe') + '（' + mb(path.join(outDir, APP_NAME + '.exe')) + '）');
log('  桌面版压缩包：' + zipPath + '（' + mb(zipPath) + '）');
log('  容器版文件夹：' + container.outDir);
log('  容器版压缩包：' + container.zipPath + '（' + mb(container.zipPath) + '）');
