import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scriptParts } from '../extension/script-parts.mjs';
import { renderOpening } from '../tools/setup-brand.mjs';
import { testOutput } from './test-output.mjs';

// Exercise the installed layout without importing desktop assets into source or tests.
export const testPath = 'M1 1' + ' L2 3 L3 1 L1 1'.repeat(8) + ' Z';
export async function openingFixture() {
  const source = fileURLToPath(new URL('../', import.meta.url));
  const root = await mkdtemp(join(testOutput, 'opening-'));
  const template = await readFile(join(source, 'index.template.html'), 'utf8');
  await writeFile(join(root, 'index.html'), renderOpening(template, testPath));
  const inputs = [
    'style.css',
    'playback-settings.js',
    'contour-geometry.js',
    'animation-worker.js',
    'extension/wallpaper.css',
    ...scriptParts['animation.js']
  ];
  for (const name of inputs) {
    const out = join(root, name);
    await mkdir(dirname(out), { recursive: true });
    await copyFile(join(source, name), out);
  }
  return root;
}
