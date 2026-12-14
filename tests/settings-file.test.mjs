import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SCENE_PLAYBACK, validateScenePlayback, validateSettings } from '../extension/settings-file.mjs';

test('scene playback defaults fill missing options', () => {
  assert.deepEqual(validateScenePlayback(undefined), DEFAULT_SCENE_PLAYBACK);
  assert.deepEqual(validateScenePlayback({ quality: 'auto', fps: 0 }), {
    ...DEFAULT_SCENE_PLAYBACK,
    quality: 'auto',
    fps: 0
  });
});

test('invalid scene playback options are refused', () => {
  for (const value of [
    null,
    [],
    { unknown: true },
    { mode: 'video' },
    { quality: '8k' },
    { fps: 45 },
    { pointerMove: 'yes' },
    { interactionStrength: 3 },
    { interactionStrength: Number.NaN }
  ])
    assert.throws(() => validateScenePlayback(value), { code: 'INVALID_SETTINGS' }, JSON.stringify(value));
});

test('settings reject inline motion and unknown fits', () => {
  assert.throws(() => validateSettings({ motion: {} }), { code: 'INVALID_SETTINGS' });
  assert.throws(() => validateSettings({ backgroundFit: 'stretch' }), { code: 'INVALID_SETTINGS' });
  assert.throws(() => validateSettings({ artwork: 'data:image/svg+xml;base64,AAAA' }), { code: 'INVALID_SETTINGS' });
});
