'use strict';

// 界面模板（renderer/index.html）和 renderer/app.js 的静态核对，不需要启动 Electron。
// 模板里的调用写错了，只有界面真正渲染到那个状态时才会暴露：v1.1.0 开发时 isUploading 被定义了两次，
// 按钮那种只传一个参数的调用被后定义的覆盖掉，一点“上传”整个界面就白屏，而其它测试都没有渲染过“上传中”。
// 这里把模板里的每个表达式都和定义对一遍。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8').split(/<script\b/)[0];
const appLines = fs.readFileSync(path.join(root, 'renderer', 'app.js'), 'utf8').split(/\r?\n/);

/** 方法签名里可以省略的末尾参数：模板里有两种调用方式的方法写在这里，并注明原因。 */
const OPTIONAL_PARAMS = {
    isUploading: ['v'], // 只传模板：这个模板是不是在排队或上传；再传视频：只看这个视频是不是正在传的
};

/** 模板里可以直接用的全局名字（Vue 允许在模板表达式中使用的白名单）。 */
const GLOBALS = new Set(['Math', 'Date', 'JSON', 'Number', 'String', 'Boolean', 'Array', 'Object', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent']);
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'new', 'function', 'in', 'of', 'void']);

/** app.js 里 computed / methods 下的定义：name → [{ section, params, required, line }] */
function collectDefs() {
    const defs = new Map();
    let section = null;
    appLines.forEach((line, i) => {
        const sec = line.match(/^        (computed|methods|watch|data)\b/);
        if (sec) {
            section = sec[1];
            return;
        }
        if (/^        [a-zA-Z]+(\(|:)/.test(line) && !sec) section = null;
        if (section !== 'computed' && section !== 'methods') return;
        const add = (name, extra) => {
            if (!defs.has(name)) defs.set(name, []);
            defs.get(name).push({ section, line: i + 1, ...extra });
        };
        // 完整定义：name(a, b = 1, ...rest) {
        const full = line.match(/^            (?:async )?([A-Za-z_$][\w$]*)\(([^)]*)\) \{\s*$/);
        if (full) {
            const params = full[2].split(',').map((s) => s.trim()).filter(Boolean);
            add(full[1], { params, required: params.filter((p) => !p.includes('=') && !p.startsWith('...')).length });
            return;
        }
        // 简写定义：fmtSize,  或  durationOf: videoDuration,
        const short = line.match(/^            ([A-Za-z_$][\w$]*)(?::\s*[A-Za-z_$][\w$]*)?,\s*$/);
        if (short) add(short[1], { params: null, required: null });
    });
    return defs;
}

/** 模板里所有的表达式：指令属性的值和 {{ }} 里的内容。 */
function collectExprs() {
    const out = [];
    for (const m of html.matchAll(/(?:^|\s)(?:v-[a-z-]+|@[a-z.-]+|:[a-zA-Z-.]+)(?:\.[a-z]+)*="([^"]*)"/g)) out.push(m[1]);
    for (const m of html.matchAll(/\{\{([^}]*)\}\}/g)) out.push(m[1]);
    return out;
}

/** v-for 的循环变量名 */
function collectLocals() {
    const out = new Set();
    for (const m of html.matchAll(/v-for="\(?\s*([A-Za-z_$][\w$]*)\s*(?:,\s*([A-Za-z_$][\w$]*))?\s*\)?\s+(?:in|of)\s+/g)) {
        out.add(m[1]);
        if (m[2]) out.add(m[2]);
    }
    return out;
}

/** start 指向左括号后一位；返回顶层逗号分出的参数个数（只有一个参数且没有逗号时也算 1 个）。 */
function countArgs(src, start) {
    let depth = 0;
    let commas = 0;
    let has = false;
    let quote = null;
    for (let i = start; i < src.length; i++) {
        const c = src[i];
        if (quote) {
            if (c === '\\') i++;
            else if (c === quote) quote = null;
            continue;
        }
        if (c === '"' || c === "'" || c === '`') {
            quote = c;
            has = true;
        } else if (c === '(' || c === '[' || c === '{') depth++;
        else if (c === ')' || c === ']' || c === '}') {
            if (depth === 0) break;
            depth--;
        } else if (c === ',' && depth === 0) commas++;
        else if (!/\s/.test(c)) has = true;
    }
    return has ? commas + 1 : 0;
}

/** 模板里的函数调用：name → 最少的参数个数 */
function collectCalls() {
    const locals = collectLocals();
    const calls = new Map();
    const sites = new Map();
    for (const expr of collectExprs()) {
        for (const m of expr.matchAll(/(^|[^.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
            const name = m[2];
            if (KEYWORDS.has(name) || GLOBALS.has(name) || locals.has(name)) continue;
            const n = countArgs(expr, m.index + m[0].length);
            calls.set(name, Math.min(n, calls.has(name) ? calls.get(name) : Infinity));
            if (!sites.has(name)) sites.set(name, expr.trim().slice(0, 80));
        }
    }
    return { calls, sites };
}

test('界面里没有重名的方法或计算属性（同一个对象里后定义的会覆盖先定义的）', () => {
    const defs = collectDefs();
    const dup = [...defs].filter(([, list]) => list.length > 1);
    assert.deepEqual(
        dup.map(([name, list]) => `${name}：${list.map((d) => `${d.section} 第 ${d.line} 行`).join('、')}`),
        [],
    );
    // 抽查确实收集到了定义，免得正则失效后这个测试变成空转
    assert.ok(defs.get('isUploading') && defs.get('isUploading').length === 1, 'isUploading 应该只有一个定义');
    assert.ok(defs.get('uploadPct'), 'uploadPct 应该被收集到');
    assert.ok(defs.get('current') && defs.get('current')[0].section === 'computed', 'current 是计算属性');
});

test('模板里调用方法时，参数个数够', () => {
    const defs = collectDefs();
    const { calls, sites } = collectCalls();
    assert.ok(calls.size > 40, `应当收集到几十个调用，实际 ${calls.size}`);
    const problems = [];
    for (const [name, minArgs] of calls) {
        for (const d of (defs.get(name) || []).filter((x) => x.section === 'methods' && x.required != null)) {
            const optional = OPTIONAL_PARAMS[name] || [];
            const need = d.params.filter((p) => !optional.includes(p)).length;
            if (minArgs < need) problems.push(`${name}（第 ${d.line} 行，需要 ${need} 个参数）只传了 ${minArgs} 个：${sites.get(name)}`);
        }
    }
    assert.deepEqual(problems, []);
});

test('计算属性没有被当成函数调用；模板里调用的名字都有定义', () => {
    const defs = collectDefs();
    const { calls, sites } = collectCalls();
    const asFunction = [...calls].filter(([name]) => (defs.get(name) || []).every((d) => d.section === 'computed')).map(([name]) => `${name}：${sites.get(name)}`);
    assert.deepEqual(asFunction, [], '计算属性在模板里直接写名字，不加括号');
    const unknown = [...calls].filter(([name]) => !defs.has(name)).map(([name]) => `${name}：${sites.get(name)}`);
    assert.deepEqual(unknown, []);
});
