// 可选开发检查。运行版不加载这些依赖，也不需要安装 npm 包。
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join, resolve, relative } from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { readPageScript, scriptParts } from '../../extension/script-parts.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
const dev = process.env.ANIMATION_DEV_MODULES || join(root, 'node_modules');
const load = createRequire(join(resolve(dev), '..', 'package.json'));
const { Linter } = load('eslint'),
  globals = load('globals'),
  prettier = load('prettier');
const formatter = await prettier.resolveConfig(join(root, 'media-playback.js'));
const linter = new Linter();
const parts = new Set(Object.values(scriptParts).flat());
const rules = {
  'no-undef': 'error',
  'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true }],
  'no-unreachable': 'error',
  'no-redeclare': 'error',
  'no-const-assign': 'error',
  'no-dupe-keys': 'error',
  'no-import-assign': 'error'
};
const cfg = {
  languageOptions: {
    ecmaVersion: 2024,
    globals: { ...globals.browser, ...globals.worker, ...globals.node, ZLPreludeWindowsContourGeometry: 'readonly' }
  },
  rules
};
let failures = 0,
  count = 0;
function lint(path, source) {
  for (const item of linter.verify(source, cfg)) {
    console.error(path, item.line, item.ruleId, item.message);
    failures++;
  }
}
async function walk(dir) {
  for (const file of await readdir(dir, { withFileTypes: true })) {
    if (
      ['Windows', 'tests', 'assets', 'node_modules', '.git', '待删除', '备份', 'memory'].includes(file.name) ||
      file.isSymbolicLink()
    )
      continue;
    const path = join(dir, file.name);
    if (file.isDirectory()) {
      await walk(path);
      continue;
    }
    if (!/\.m?js$/.test(file.name)) continue;
    count++;
    const name = relative(root, path).replaceAll('\\', '/'),
      code = await readFile(path, 'utf8');
    if (!parts.has(name)) lint(name, code);
    if (!(await prettier.check(code, { ...formatter, filepath: path }))) {
      console.error('格式需要整理', name);
      failures++;
    }
  }
}
await walk(root);
for (const name of Object.keys(scriptParts)) lint(name, await readPageScript(root, name));
const result = spawnSync(
  process.execPath,
  [
    load.resolve('typescript/bin/tsc'),
    '-p',
    join(root, 'tools/checks/jsconfig.json'),
    '--typeRoots',
    join(dev, '@types')
  ],
  { cwd: root, stdio: 'inherit', windowsHide: true }
);
if (result.status !== 0 || failures) process.exitCode = 1;
else console.log('检查完成，已核对 ' + count + ' 个脚本和核心模块类型。');
