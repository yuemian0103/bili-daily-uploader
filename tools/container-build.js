'use strict';

// 组装容器版（NAS / Docker）的构建目录和压缩包：Dockerfile、入口脚本、docker-compose 模板、软件代码和运行时依赖。
//   用法：node tools/container-build.js          （只生成容器版）
//         npm run package                         （桌面版 + 容器版一起生成）
// 镜像里用的是 Debian 自带的 Linux 版 ffmpeg，所以这里不带桌面包里的 bin/（Windows 版，155 MB）。
// 生成后在那个目录里执行 docker compose up -d --build 即可构建并启动。

const fs = require('fs');
const path = require('path');
const { writeZip } = require('./zip');
const { copyDir, copyFile, walk, keepRuntimeFile, collectRuntimeDeps, makeAppPackageJson, rmrf } = require('./package');

const root = path.join(__dirname, '..');
const pkg = require('../package.json');

function buildContainer({ log = (m) => console.log(m), dist } = {}) {
    // 输出目录：打包脚本传来的优先；单独运行本脚本时看环境变量 BD_DIST；都没有就是项目的 dist/
    const DIST = dist ? path.resolve(dist) : process.env.BD_DIST ? path.resolve(process.env.BD_DIST) : path.join(root, 'dist');
    const NAME = `${pkg.productName}-容器版`;
    const outDir = path.join(DIST, NAME);
    log('组装容器版（NAS / Docker）…');
    fs.mkdirSync(DIST, { recursive: true });
    rmrf(outDir);
    const appDir = path.join(outDir, 'app');

    // 容器里用不到 Electron 主进程（main.js）和 Windows 版 ffmpeg（bin/）
    copyDir(path.join(root, 'main'), path.join(appDir, 'main'), (p, file, rel) => !file.endsWith('.map') && rel !== 'main.js');
    for (const dir of ['renderer', 'shared']) copyDir(path.join(root, dir), path.join(appDir, dir), (p, file) => !file.endsWith('.map'));
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify(makeAppPackageJson(), null, 2));
    for (const [name, info] of collectRuntimeDeps()) copyDir(info.dir, path.join(appDir, 'node_modules', name), (p, file, rel) => keepRuntimeFile(rel));

    // 自检：容器版入口（main/web.js）及其依赖要能在不依赖开发目录的情况下加载
    require(path.join(appDir, 'main', 'web.js'));
    log('自检通过：容器版的代码和依赖可以正常加载');

    for (const name of ['Dockerfile', 'docker-compose.yml']) copyFile(path.join(root, 'container', name), path.join(outDir, name));
    // shell 脚本必须是 LF 换行，否则在 Linux 里会报 “no such file or directory”
    fs.writeFileSync(path.join(outDir, 'entrypoint.sh'), fs.readFileSync(path.join(root, 'container', 'entrypoint.sh'), 'utf8').replace(/\r\n/g, '\n'));
    // 构建镜像时只发送软件代码和入口脚本
    fs.writeFileSync(
        path.join(outDir, '.dockerignore'),
        ['# 构建镜像时只发送这些内容，其余（说明文档、data 等）不发送', '*', '!app/**', '!entrypoint.sh', ''].join('\n')
    );
    for (const name of ['容器版使用说明.txt', '第三方组件说明.txt']) {
        const src = path.join(root, 'docs', name);
        if (fs.existsSync(src)) copyFile(src, path.join(outDir, name));
    }

    const zipPath = path.join(DIST, `${NAME}-v${pkg.version}.zip`);
    const prefix = `${NAME}/`;
    writeZip(
        zipPath,
        walk(outDir, '').map((f) => ({ name: prefix + f.rel.replace(/\\/g, '/'), data: fs.readFileSync(f.abs) }))
    );
    return { outDir, zipPath };
}

module.exports = { buildContainer };

if (require.main === module) {
    try {
        const r = buildContainer();
        const mb = (p) => (fs.statSync(p).size / 1048576).toFixed(1) + ' MB';
        console.log('');
        console.log('  容器版文件夹：' + r.outDir);
        console.log('  容器版压缩包：' + r.zipPath + '（' + mb(r.zipPath) + '）');
        console.log('  在容器版文件夹里执行 docker compose up -d --build 即可构建并启动');
    } catch (e) {
        console.error('组装容器版失败：', e && e.stack ? e.stack : e);
        process.exitCode = 1;
    }
}
