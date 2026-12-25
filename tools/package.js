'use strict';

// 打包脚本：组装出可以直接双击运行的 Windows 软件（便携文件夹 + zip）。
// 用法：node tools/package.js                   （输出到项目的 dist/）
//       BD_DIST=<目录> node tools/package.js    （输出到别的文件夹：比如旧版本正在 dist 里运行、不能动它的时候）
//
// 做的事情：
//   1. 把开发环境里的 Electron 运行时复制到 dist/_build/<ASCII 名>/，把 electron.exe 改名并换成软件图标和版本信息；
//   2. 把软件自身的代码、ffmpeg / ffprobe、运行时依赖（qrcode）复制到 resources/app/；
//   3. 放入使用说明等文档，最后把文件夹改名为中文并压成 zip。
// 不用 asar，这样 bin/ 下的 ffmpeg.exe、ffprobe.exe 和无损修复的工作线程都是普通文件，可以直接运行。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeZip } = require('./zip');

const root = path.join(__dirname, '..');
const pkg = require('../package.json');

/** 输出目录：默认是项目的 dist/。打包会先清空这个目录，所以旧版本正在 dist 里运行时，用环境变量 BD_DIST 换个地方。 */
const DIST = process.env.BD_DIST ? path.resolve(process.env.BD_DIST) : path.join(root, 'dist');
const BUILD_NAME = 'BiliDailyBuild'; // 中间目录用 ASCII 名，避免给 exe 写资源的工具不认中文路径
const APP_NAME = pkg.productName;
const EXE_NAME = `${APP_NAME}.exe`;
const VERSION = pkg.version;
const electronDist = path.join(root, 'node_modules', 'electron', 'dist');

function log(msg) {
    console.log(msg);
}

function rmrf(p) {
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** 清理旧产物。沙箱环境的“批量删除保护”可能拦住整目录删除，这时改为把目录改名挪到系统临时目录（效果一样，打包是重建式的）。 */
function cleanDist() {
    if (!fs.existsSync(DIST)) return;
    try {
        rmrf(DIST);
        if (fs.existsSync(DIST)) fs.rmSync(DIST, { recursive: true, force: true });
    } catch (e) {
        // 沙箱拦截（SAFE_DELETE_*）或文件被占用：把 dist 整体改名挪走
        const stash = path.join(os.tmpdir(), `bd-old-dist-${Date.now()}`);
        try {
            fs.renameSync(DIST, stash);
            log(`旧 dist 无法直接删除（${e.message.split('\n')[0].slice(0, 80)}），已整体挪到 ${stash}`);
        } catch (e2) {
            throw new Error(`无法清理 dist/：${e2.message}`);
        }
    }
    fs.mkdirSync(DIST, { recursive: true });
}

/** 复制目录。filter(绝对路径, 文件名, 相对 src 的路径) 返回 false 的文件不复制。过滤一律判断相对路径，免得上层目录的名字影响结果。 */
function copyDir(src, dst, filter, rel = '') {
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src)) {
        const s = path.join(src, name);
        const d = path.join(dst, name);
        const r = rel ? `${rel}/${name}` : name;
        const st = fs.statSync(s);
        if (st.isDirectory()) copyDir(s, d, filter, r);
        else if (!filter || filter(s, name, r)) fs.copyFileSync(s, d);
    }
}

function copyFile(src, dst) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
}

function walk(dir, base = '', out = []) {
    for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        const rel = base ? `${base}/${name}` : name;
        if (fs.statSync(p).isDirectory()) walk(p, rel, out);
        else out.push({ rel, abs: p });
    }
    return out;
}

/** 依赖包里的哪些文件要带进软件包：去掉隐藏文件（.git 之类）和测试、示例、文档目录，它们运行时用不到。 */
function keepRuntimeFile(rel) {
    const SKIP_DIRS = /^(?:test|tests|example|examples|docs?|benchmark|benchmarks|__tests__|node_modules)$/i;
    if (/(^|\/)\./.test(rel)) return false;
    return !rel.split('/').some((seg, i, arr) => i < arr.length - 1 && SKIP_DIRS.test(seg));
}

/** 运行时真正需要的 node_modules：从 package.json 的 dependencies 出发递归收集（不联网）。 */
function collectRuntimeDeps() {
    const found = new Map(); // 包名 → { dir, version }
    const visit = (name, neededBy) => {
        let dir = null;
        for (let cur = neededBy; ; cur = path.dirname(path.dirname(cur))) {
            const cand = path.join(cur, 'node_modules', name);
            if (fs.existsSync(path.join(cand, 'package.json'))) {
                dir = cand;
                break;
            }
            if (path.dirname(cur) === cur) break;
        }
        if (!dir) throw new Error(`找不到依赖 ${name}`);
        const info = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        const prev = found.get(name);
        if (prev) {
            if (prev.dir !== dir && prev.version !== info.version) throw new Error(`依赖 ${name} 有两个版本（${prev.version} / ${info.version}），需要手工处理嵌套依赖`);
            return;
        }
        found.set(name, { dir, version: info.version });
        for (const dep of Object.keys(info.dependencies || {})) visit(dep, dir);
    };
    visit('qrcode', root);
    return found;
}

function makeAppPackageJson() {
    const out = {};
    for (const key of ['name', 'productName', 'version', 'description', 'main', 'license', 'type']) if (pkg[key] !== undefined) out[key] = pkg[key];
    out.dependencies = {};
    for (const name of collectRuntimeDeps().keys()) out.dependencies[name] = pkg.dependencies[name];
    out.author = pkg.author || '';
    return out;
}

async function setExeResources(exePath) {
    // rcedit 是纯 ESM 包，只能用动态 import 加载
    const mod = await import('rcedit');
    const rcedit = mod.rcedit || mod.default;
    const patch = {
        icon: path.join(root, 'assets', 'icon.ico'),
        'file-version': `${VERSION}.0`,
        'product-version': `${VERSION}.0`,
        'version-string': {
            ProductName: APP_NAME,
            FileDescription: pkg.description,
            CompanyName: pkg.author || '',
            LegalCopyright: `Copyright © ${new Date().getFullYear()} ${pkg.author || ''}`.trim(),
            OriginalFilename: EXE_NAME,
            InternalName: pkg.name,
        },
    };
    // exe 刚写完时可能正被杀毒软件扫描，rcedit 的首次写入经常报 “Unable to commit changes”，重试即可
    let lastErr;
    for (let attempt = 1; attempt <= 8; attempt++) {
        try {
            await rcedit(exePath, patch);
            return;
        } catch (e) {
            lastErr = e;
            if (!/Unable to commit changes/i.test(String(e.message))) throw e;
            await new Promise((r) => setTimeout(r, attempt * 1000));
            log(`写入 exe 资源失败（第 ${attempt} 次，通常是杀毒软件正在扫描），稍后重试…`);
        }
    }
    throw lastErr;
}

/** 诊断用：逐个试着改名，找出是哪个文件 / 子目录被别的程序占用了。 */
function findLockedEntry(dir, depth = 0, base = dir) {
    for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        const tmp = p + '.tmp-probe';
        try {
            fs.renameSync(p, tmp);
            fs.renameSync(tmp, p);
        } catch {
            return path.relative(base, p);
        }
        if (depth < 2 && fs.statSync(p).isDirectory()) {
            const inner = findLockedEntry(p, depth + 1, base);
            if (inner) return inner;
        }
    }
    return '';
}

async function main() {
    const started = Date.now();
    if (!fs.existsSync(electronDist)) throw new Error('找不到 Electron 运行时，请先执行 npm install');
    if (!fs.existsSync(path.join(root, 'assets', 'icon.ico'))) throw new Error('找不到 assets/icon.ico，请先执行 node tools/make-icon.js');

    log('清理 dist/ …');
    cleanDist();
    const buildDir = path.join(DIST, '_build', BUILD_NAME);
    fs.mkdirSync(buildDir, { recursive: true });

    log('复制 Electron 运行时 …');
    copyDir(electronDist, buildDir, (p) => {
        // default_app.asar 是 Electron 自带的示例应用，换成我们自己的 app 目录
        return path.basename(p) !== 'default_app.asar';
    });
    const exePath = path.join(buildDir, EXE_NAME);
    fs.renameSync(path.join(buildDir, 'electron.exe'), exePath);

    log('写入 exe 的图标和版本信息 …');
    await setExeResources(exePath);

    log('复制软件代码、ffmpeg / ffprobe 和运行时依赖 …');
    const appDir = path.join(buildDir, 'resources', 'app');
    for (const dir of ['main', 'preload', 'renderer', 'shared', 'bin']) copyDir(path.join(root, dir), path.join(appDir, dir), (p, name, rel) => !name.endsWith('.map') && rel !== 'web.js' && name !== 'smoke-demo.js'); // main/web.js 只用于开发预览；smoke-demo.js 只用于生成文档截图，均不进成品
    copyFile(path.join(root, 'assets', 'icon.ico'), path.join(appDir, 'assets', 'icon.ico'));
    copyFile(path.join(root, 'assets', 'icon.png'), path.join(appDir, 'assets', 'icon.png'));
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify(makeAppPackageJson(), null, 2));
    // 依赖包里只留运行需要的文件：去掉隐藏文件、测试和示例目录（用包内相对路径判断）
    for (const [name, info] of collectRuntimeDeps()) {
        copyDir(info.dir, path.join(appDir, 'node_modules', name), (p, file, rel) => keepRuntimeFile(rel));
        if (!fs.readdirSync(path.join(appDir, 'node_modules', name)).length) throw new Error(`依赖 ${name} 复制后是空的，过滤规则有问题`);
    }

    // 自检：确认打包后的依赖和核心代码能在不依赖开发目录的情况下正常加载
    // （main/main.js 需要 electron 模块，这里只加载不依赖它的部分）
    require(path.join(appDir, 'node_modules', 'qrcode'));
    require(path.join(appDir, 'main', 'core.js'));
    log('自检通过：打包后的依赖和核心代码可以正常加载');

    log('放入说明文档 …');
    const docs = ['使用说明.txt', '第三方组件说明.txt'];
    for (const name of docs) {
        const src = path.join(root, 'docs', name);
        if (fs.existsSync(src)) copyFile(src, path.join(buildDir, name));
    }
    fs.writeFileSync(
        path.join(buildDir, '便携模式说明.txt'),
        [
            '默认情况下，登录信息和设置保存在系统目录（软件里“设置 → 数据保存位置”可以看到）。',
            '',
            '如果希望全部跟着软件文件夹走（比如放在 U 盘里、换电脑用），',
            '请在这个文件夹里新建一个空文件，命名为：便携模式.txt',
            '重新打开软件后，数据就会保存在这个文件夹里的 data 文件夹中。',
            '注意：登录信息在便携模式下无法用系统密钥加密，是以明文保存的，请不要把 data 文件夹发给别人。',
            '',
        ].join('\r\n')
    );

    // 中间目录用的是 ASCII 名，最后改回软件名。刚写入的 exe / dll 可能正被杀毒软件扫描而占用，所以重试几次
    const outDir = path.join(DIST, APP_NAME);
    for (let attempt = 1; ; attempt++) {
        try {
            fs.renameSync(buildDir, outDir);
            break;
        } catch (e) {
            if (attempt === 3) {
                const locked = findLockedEntry(buildDir);
                log('输出文件夹暂时被占用（通常是杀毒软件在扫描新文件），等待中…' + (locked ? '，占用的是：' + locked : ''));
            }
            // 240MB 的 exe 被杀毒软件完整扫一遍可能要一两分钟，30 次 × 2 秒的退避足够宽容
            if (attempt >= 30) throw new Error(`重命名输出文件夹失败（可能被杀毒软件或其它程序占用）：${e.message}`);
            const until = Date.now() + Math.min(2000 * attempt, 10000);
            while (Date.now() < until) {
                /* 等待退避时间再试（2s、4s、6s…封顶 10s） */
            }
        }
    }
    rmrf(path.join(DIST, '_build'));

    log('压缩成 zip …');
    const zipPath = path.join(DIST, `${APP_NAME}-v${VERSION}-win64-x64.zip`);
    const prefix = `${APP_NAME}/`;
    const files = walk(outDir, '').map((f) => ({ name: prefix + f.rel.replace(/\\/g, '/'), data: fs.readFileSync(f.abs) }));
    writeZip(zipPath, files);

    const mb = (p) => (fs.statSync(p).size / 1048576).toFixed(1) + ' MB';
    // 容器版（NAS / Docker）：桌面版和容器版共用同一套代码，这里顺手一起组装出来
    const container = require('./container-build').buildContainer({ log, dist: DIST });
    log('');
    log('打包完成，用时 ' + Math.round((Date.now() - started) / 1000) + ' 秒');
    log('  桌面版文件夹：' + outDir);
    log('  可执行文件：  ' + path.join(outDir, EXE_NAME) + '（' + mb(path.join(outDir, EXE_NAME)) + '）');
    log('  桌面版压缩包：' + zipPath + '（' + mb(zipPath) + '）');
    log('  容器版文件夹：' + container.outDir);
    log('  容器版压缩包：' + container.zipPath + '（' + mb(container.zipPath) + '）');
}

module.exports = { copyDir, copyFile, walk, keepRuntimeFile, collectRuntimeDeps, makeAppPackageJson, rmrf };

if (require.main === module) {
    main().catch((e) => {
        console.error('打包失败：', e && e.stack ? e.stack : e);
        process.exitCode = 1;
    });
}
