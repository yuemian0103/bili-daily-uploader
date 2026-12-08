/* 拖放导入测试：验证「整窗任意位置拖文件都能导入」的计数器逻辑与遮罩结构。
 * app.js 是依赖 Vue/window 的 IIFE，这里从源码抽取真实方法文本构造对象来测，
 * 避免测复制品导致真代码回归无人发现。 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const appSrc = fs.readFileSync(path.join(ROOT, 'renderer/app.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
const cssSrc = fs.readFileSync(path.join(ROOT, 'renderer/styles.css'), 'utf8');

// 抽取 app.js 中 resetDrag/hasFiles/onDrop/onDragEnter/onDragLeave 的真实实现
function loadDragMethods(pathForFile) {
    const start = appSrc.indexOf('            resetDrag() {');
    const end = appSrc.indexOf('            // ------------------------------------------------------------------ 检测', start);
    assert.ok(start >= 0 && end > start, '应能定位拖放方法代码块');
    const text = appSrc.slice(start, end);
    return new Function('bridge', 'return {' + text + '};')({ pathForFile });
}

function makeVm(pathForFile) {
    const vm = {
        dragDepth: 0,
        dragOver: false,
        isElectron: true,
        imported: [],
        toasts: [],
        importTextOpened: false,
        toast(msg, type, ms) { this.toasts.push({ msg, type, ms }); },
        openImportText() { this.importTextOpened = true; },
        importPaths(paths) { this.imported.push(paths); },
        ...loadDragMethods(pathForFile || ((f) => f.path || null)),
    };
    return vm;
}

function dragEvent(types, files) {
    return {
        dataTransfer: { types, files: files || [] },
        preventDefault() { this.prevented = true; },
    };
}
const FILES = dragEvent(['Files']);
const TEXT = dragEvent(['text/plain']);

test('拖放计数器：经过子元素（enter/leave 成对触发）不会误关遮罩', () => {
    const vm = makeVm();
    vm.onDragEnter(FILES);              // 进入窗口
    vm.onDragEnter(FILES);              // 经过图标（子元素）
    vm.onDragEnter(FILES);              // 经过文字（子元素）
    assert.equal(vm.dragDepth, 3);
    assert.equal(vm.dragOver, true);
    vm.onDragLeave(FILES);              // 离开图标
    assert.equal(vm.dragOver, true, '离开一个子元素时遮罩必须保持');
    vm.onDragLeave(FILES);              // 离开文字
    assert.equal(vm.dragOver, true, '还剩一层时遮罩必须保持');
    vm.onDragLeave(FILES);              // 真正离开窗口
    assert.equal(vm.dragDepth, 0);
    assert.equal(vm.dragOver, false, '深度归零才关遮罩');
});

test('拖放计数器：非文件拖放（如拖文字）不显示遮罩', () => {
    const vm = makeVm();
    vm.onDragEnter(TEXT);
    vm.onDragLeave(TEXT);
    assert.equal(vm.dragDepth, 0);
    assert.equal(vm.dragOver, false);
});

test('拖放计数器：counter 不会因多余 leave 变成负数', () => {
    const vm = makeVm();
    vm.onDragLeave(FILES);
    vm.onDragLeave(FILES);
    assert.equal(vm.dragDepth, 0);
});

test('drop：导入所有拖入文件路径并重置遮罩状态', () => {
    const vm = makeVm();
    vm.onDragEnter(FILES);
    const e = dragEvent(['Files'], [{ path: 'E:/录播/斗鱼-A-2023-04-05.flv' }, { path: 'E:/录播/斗鱼-A-2023-04-06.flv' }]);
    vm.onDrop(e);
    assert.equal(e.prevented, true, '应阻止浏览器默认打开行为');
    assert.deepEqual(vm.imported[0], ['E:/录播/斗鱼-A-2023-04-05.flv', 'E:/录播/斗鱼-A-2023-04-06.flv']);
    assert.equal(vm.dragDepth, 0);
    assert.equal(vm.dragOver, false);
});

test('drop：拿不到路径时给出提示，不会静默失败', () => {
    const vmElectron = makeVm(() => null);
    vmElectron.onDrop(dragEvent(['Files'], [{}]));
    assert.equal(vmElectron.importTextOpened, true, '桌面版应弹出路径输入框');
    assert.ok(vmElectron.toasts.length > 0);

    const vmWeb = makeVm(() => null);
    vmWeb.isElectron = false;
    vmWeb.onDrop(dragEvent(['Files'], [{}]));
    assert.equal(vmWeb.importTextOpened, false);
    assert.ok(vmWeb.toasts[0].msg.includes('网页版'));
});

test('结构防回归：遮罩常驻 DOM、事件穿透、无重复绑定', () => {
    assert.match(htmlSrc, /<div v-show="dragOver" class="drop-overlay">/, '遮罩必须用 v-show 常驻，避免 v-if 动态创建时鼠标已在其中导致立即 leave');
    assert.doesNotMatch(htmlSrc, /<div[^>]*class="drop-overlay"[^>]*@dragleave/, '遮罩不应绑定 @dragleave 直接关遮罩');
    assert.doesNotMatch(htmlSrc, /class="app"[^>]*@dragenter/, '.app 不应重复绑定 dragenter（与 window 监听双重计数）');
    assert.match(cssSrc, /\.drop-overlay\s*\{[^}]*pointer-events:\s*none/s, '遮罩必须让事件穿透到 window 统一处理');
    assert.match(appSrc, /window\.addEventListener\('dragenter'/, 'window 必须监听 dragenter');
    assert.match(appSrc, /window\.addEventListener\('dragleave'/, 'window 必须监听 dragleave');
    assert.match(appSrc, /window\.addEventListener\('drop'/, 'window 必须监听 drop');
});
