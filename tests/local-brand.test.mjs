import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { findPath, prepareBrand, renderOpening } from '../tools/setup-brand.mjs';
import { brandMarkFromHtml } from '../extension/startup-curtain.mjs';
import { testPath } from './opening-fixture.mjs';
import { testOutput } from './test-output.mjs';

const input = new URL('../index.template.html', import.meta.url);
const expected = { size: testPath.length, hash: createHash('sha256').update(testPath).digest('hex') };
const sample = Buffer.from('<path d="' + testPath + '"/>');

test('extracts the verified path across every possible archive chunk boundary', async () => {
  for (let at = 0; at <= sample.length; at++) {
    const parts = [sample.subarray(0, at), sample.subarray(at)];
    assert.equal(await findPath(parts, expected), testPath);
  }
  const tiny = Array.from(sample, byte => Buffer.from([byte]));
  assert.equal(await findPath(tiny, expected), testPath);
});

test('skips unrelated, truncated and equal-length altered shapes and stops at the first exact match', async () => {
  const altered = Buffer.from(sample);
  altered[18] ^= 1;
  const bad = [altered, sample.subarray(0, -3)];
  assert.equal(await findPath(bad, expected), null);
  assert.equal(await findPath([sample]), null);
  function* chunks() {
    yield* bad;
    yield sample;
    assert.fail('read past the match');
  }
  assert.equal(await findPath(chunks(), expected), testPath);
});

test('renders the sole placeholder with stable newlines and rejects a filled template', async () => {
  const template = await readFile(input, 'utf8');
  const page = renderOpening(template, testPath);
  assert.equal(brandMarkFromHtml(page.toString()), testPath);
  assert.deepEqual(renderOpening(template.replace(/\r?\n/g, '\r\n'), testPath), page);
  assert.throws(() => renderOpening(page.toString(), testPath), /模板/);
  assert.throws(() => renderOpening(template + template, testPath), /模板/);
});

test('a missing or modified icon cannot create a partial installation or overwrite an existing page', async () => {
  const root = await mkdtemp(join(testOutput, 'brand-'));
  const resources = join(root, 'resources');
  await mkdir(resources);
  await copyFile(input, join(root, 'index.template.html'));
  const run = () => prepareBrand(root, resources, root);
  await assert.rejects(run(), /图标/);
  await writeFile(join(resources, 'icon-chatgpt.ico'), Buffer.alloc(107770));
  await assert.rejects(run(), /图标/);
  assert.deepEqual((await readdir(root)).sort(), ['index.template.html', 'resources']);
  const page = join(root, 'index.html');
  await writeFile(page, 'custom');
  await assert.rejects(run(), /已有启动文件/);
  assert.equal(await readFile(page, 'utf8'), 'custom');
});
