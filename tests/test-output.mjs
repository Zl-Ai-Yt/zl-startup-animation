// Scratch folder for the tests' own files: built programs, fake libraries, frame slots.
// It lives outside the package, so the tests can run in the installed copy without leaving
// anything in it. Every test process gets its own folder, removed when the process ends.
// The base folder name is deliberately not ASCII and has a space: package paths often look
// like that (a Chinese desktop folder), and the code under test has to cope with it.
// ANIMATION_TEST_OUTPUT moves the base folder elsewhere.
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = process.env.ANIMATION_TEST_OUTPUT || join(tmpdir(), '启动动画 测试');
export const testOutput = join(base, `${process.pid}-${Date.now().toString(36)}`);
mkdirSync(testOutput, { recursive: true });
process.on('exit', () => {
  try {
    rmSync(testOutput, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // A program a test started may still hold a file; the folder then stays in the temp folder.
  }
});
