/**
 * CI 静态检查。不需要 DSH 宿主，也不需要网络。
 *
 * 检查项都是「改代码时容易忘、跑测试又测不出来」的东西：
 *   1. package.json 的 name / version 合法
 *   2. files 里声明的路径都存在
 *   3. index.mjs 导出 name / inject / apply
 *   4. client.js 是合法的 ModuleLoader bundle（load + id 一致）
 *   5. 所有 lib/*.mjs 语法能过
 *   6. 工具清单和对外放行集合一致（tools.mjs 里定义的都在）
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const root = process.cwd();
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

// 1. 清单
assert.match(pkg.name, /^[a-z0-9][a-z0-9-]*$/, '包名不合法');
assert.match(pkg.version, /^\d+\.\d+\.\d+$/, '版本必须是 x.y.z');
assert.equal(pkg.license, 'GPL-3.0-or-later', '许可不一致');
assert.ok(pkg.engines?.node, '缺少 engines.node');

// 2. files 路径都存在
for (const f of pkg.files ?? []) {
  const p = join(root, f);
  assert.ok(existsSync(p), `files 里声明的 ${f} 不存在`);
}

// 3. 入口导出
const entry = readFileSync(join(root, 'index.mjs'), 'utf8');
for (const name of ['export const name', 'export const inject', 'export async function apply']) {
  assert.ok(entry.includes(name), `index.mjs 缺少 ${name}`);
}
assert.match(entry, /export const name\s*=\s*'wechat-assistant'/, '插件名不匹配');

// 4. client bundle 格式
const client = readFileSync(join(root, 'lib/client.js'), 'utf8');
assert.ok(client.startsWith('window.__ModuleLoader__.load({'), 'client.js 不是 ModuleLoader bundle');
assert.ok(client.includes('id: "dsh-wechat-assistant"'), 'client.js 的 id 不匹配');
assert.ok(client.trimEnd().endsWith('});'), 'client.js 没有正确闭合');

// 5. 全部 .mjs 语法
const libDir = join(root, 'lib');
const mods = readdirSync(libDir).filter((f) => f.endsWith('.mjs'));
for (const f of mods) {
  execFileSync(process.execPath, ['--check', join(libDir, f)], { stdio: 'pipe' });
}
execFileSync(process.execPath, ['--check', join(root, 'index.mjs')], { stdio: 'pipe' });

// 6. 工具名与对外放行集合一致
const tools = readFileSync(join(libDir, 'tools.mjs'), 'utf8');
const defs = new Set([...tools.matchAll(/tool\(\s*'(wx_[a-z_]+)'/g)].map((m) => m[1]));
assert.ok(defs.size >= 10, `工具数异常：${defs.size}`);
const safe = tools.match(/EXTERNAL_SAFE_TOOLS\s*=\s*new Set\(\[([^\]]*)\]\)/);
assert.ok(safe, '找不到 EXTERNAL_SAFE_TOOLS');
for (const name of safe[1].matchAll(/'(wx_[a-z_]+)'/g)) {
  assert.ok(defs.has(name[1]), `EXTERNAL_SAFE_TOOLS 里的 ${name[1]} 没有对应的工具定义`);
}

console.log(`check ok: ${mods.length} modules, ${defs.size} tools, ${pkg.files.length} declared paths`);
