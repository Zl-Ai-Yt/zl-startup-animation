// Every source file must have a consumer or be an entry point. Ignore local runtime data.
// Build wildcards count as references, comments do not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scriptParts } from '../extension/script-parts.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const textTypes = new Set(['.js', '.mjs', '.cjs', '.cs', '.cpp', '.h', '.ps1', '.psm1', '.bat', '.cmd', '.html', '.css', '.json', '.md', '.txt']);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (relative(root, path) !== 'Windows') walk(path, out);
    } else out.push(relative(root, path).split('\\').join('/'));
  }
  return out;
}

// Source text without its comments, so that "see x.js" in a comment is no use of x.js.
function withoutComments(text, type) {
  if (type === '.bat' || type === '.cmd') return text.replace(/^\s*(?:@?rem\b|::).*$/gim, '');
  if (type === '.ps1' || type === '.psm1') return text.replace(/<#[\s\S]*?#>/g, '').replace(/^\s*#.*$/gm, '');
  if (type === '.html') return text.replace(/<!--[\s\S]*?-->/g, '');
  if (type === '.md' || type === '.txt' || type === '.json') return text;
  // JS, C#, C++, CSS: block comments and whole-line // comments.
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const entryPoint = file =>
  file === 'tools/checks/verify.mjs' ||
  (!file.includes('/') && (file.endsWith('.bat') || file === 'README.md' || file === '.prettierrc.json')) ||
  /^tests\/[^/]+\.test\.mjs$/.test(file);

test('every file of the package is used by another file or is an entry point', () => {
  const files = walk(root);
  const sources = files
    .filter(file => textTypes.has(extname(file)) && file !== 'README.md')
    .map(file => ({ file, text: withoutComments(readFileSync(join(root, file), 'utf8'), extname(file)) }));
  const unused = files.filter(file => {
    if (entryPoint(file)) return false;
    const name = basename(file),
      stem = name.slice(0, -extname(name).length);
    return !sources.some(({ file: other, text }) => {
      if (other === file) return false;
      if (text.includes(name)) return true;
      // A build script that compiles *.cs (or similar) in its own folder.
      if (dirname(other) === dirname(file) && text.includes('*' + extname(file))) return true;
      // A test helper named by its stem in a test ('capture-resample' + '.cpp').
      return file.startsWith('tests/') && other.startsWith('tests/') && text.includes(`'${stem}'`);
    });
  });
  assert.deepEqual(unused, [], 'files nothing uses (move them to 待删除, or name them where they are used)');
});

test('a page script kept as pieces has no whole copy beside them', () => {
  // The pages get the joined pieces (extension/script-parts.mjs); a whole file under the old
  // name would be dead code that looks alive.
  for (const [name, parts] of Object.entries(scriptParts)) {
    assert.ok(!existsSync(join(root, name)), `${name} must not exist: it is kept as ${parts.length} pieces`);
    for (const part of parts) assert.ok(existsSync(join(root, part)), `${part} is missing`);
  }
});
