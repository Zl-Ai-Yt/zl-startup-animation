// Library state for the settings page: rotation counts, the public view, feature stats and
// state updates (mode, fixed item, playback options).
// Part of the library store: createLibraryStore (media-library.mjs) builds the store from
// these parts in order. The functions are the store's own, moved here unchanged; a part sees
// the earlier parts' names through `store`.
import { requireSceneAccess } from '../update/guards.mjs';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { validateSettings, validateScenePlayback, DEFAULT_SCENE_PLAYBACK } from '../settings-file.mjs';
import { validateSceneManifest } from '../scene-package.mjs';
import { sceneStats } from '../scene-compat-package.mjs';
import { ID, fail, readMaterialInfo, lockedWithPackageChecks, PendingPackageCheck } from './common.mjs';

export function createLibraryState(store) {
  const { directory, manifest, readJson, atomic, defaults, read } = store;
  function matchesRotation(item, type) {
    return type === 'mixed' ? ['image', 'video', 'scene'].includes(item.kind) : item.kind === type;
  }
  function rotationCounts(items) {
    return Object.fromEntries(
      ['image', 'video', 'scene', 'mixed'].map(type => {
        const selected = items.filter(item => matchesRotation(item, type));
        return [
          type,
          {
            total: selected.length,
            enabled: selected.filter(item => item.enabled && !item.unavailable && !item.needsRecheck).length
          }
        ];
      })
    );
  }
  function publicState(state, includeItems) {
    const s = state || defaults();
    return {
      configured: !!state,
      version: s.version,
      revision: s.revision,
      mode: s.mode,
      fixedId: s.fixedId,
      order: s.order,
      rotationType: s.rotationType ?? 'mixed',
      rotationCounts: rotationCounts(s.items),
      backgroundFit: s.backgroundFit,
      wallpaperStrength: s.wallpaperStrength,
      artworkSubtitle: s.artworkSubtitle,
      introSpeed: s.introSpeed ?? 1,
      scenePlayback: validateScenePlayback(s.scenePlayback ?? DEFAULT_SCENE_PLAYBACK),
      itemCount: s.items.length,
      enabledCount: s.items.filter(i => i.enabled).length,
      current: s.items.find(i => i.id === s.fixedId) || null,
      ...(includeItems ? { items: s.items } : {})
    };
  }
  function featureStats(stats) {
    return {
      effectCount: stats.effectCount,
      particleCount: stats.particleCount,
      layerCount: stats.layerCount ?? 0,
      scriptCount: stats.scriptCount ?? 0,
      soundCount: stats.soundCount ?? 0,
      textCount: stats.textCount ?? 0
    };
  }
  // Items imported before feature counts were recorded read them from their manifest.
  async function withSceneStats(item) {
    if (item.kind !== 'scene' || item.scriptCount !== undefined) return item;
    try {
      return {
        ...item,
        ...featureStats(
          sceneStats(validateSceneManifest(await readJson(join(directory, 'items', item.id, 'scene', 'manifest.json'))))
        )
      };
    } catch {
      return item;
    }
  }
  async function getState({ includeItems = false } = {}) {
    const value = publicState(await read(), includeItems);
    if (value.items) value.items = await Promise.all(value.items.map(withSceneStats));
    return value;
  }
  async function updateState(input) {
    return lockedWithPackageChecks(store, async failures => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) fail('设置内容格式无效。');
      const s = (await read()) || defaults();
      if (input.revision !== undefined && input.revision !== s.revision)
        fail('设置已在另一个窗口更新，请刷新后再保存。', 409, 'REVISION_CONFLICT');
      const wasFixed = s.mode === 'fixed';
      if (input.mode !== undefined) {
        if (!['fixed', 'rotation'].includes(input.mode)) fail('无效播放模式。');
        s.mode = input.mode;
      }
      if (input.rotationType !== undefined) {
        if (!['image', 'video', 'scene', 'mixed'].includes(input.rotationType)) fail('无效轮换类型。');
        if (s.rotationType !== input.rotationType) {
          s.remaining = [];
          s.cycle = 0;
          s.shuffleSeed = randomUUID();
        }
        s.rotationType = input.rotationType;
      }
      if (input.order !== undefined) {
        if (!['random', 'ordered'].includes(input.order)) fail('无效轮换顺序。');
        if (s.order !== input.order) {
          if (input.order === 'ordered') {
            const position = new Map(s.items.map((item, index) => [item.id, index]));
            s.remaining.sort((a, b) => position.get(a) - position.get(b));
          } else {
            s.shuffleSeed = randomUUID();
            s.remaining.sort((a, b) =>
              createHash('sha256')
                .update(s.shuffleSeed + a)
                .digest('hex')
                .localeCompare(
                  createHash('sha256')
                    .update(s.shuffleSeed + b)
                    .digest('hex')
                )
            );
          }
        }
        s.order = input.order;
      }
      const fixedId = input.fixedId === undefined ? s.fixedId : input.fixedId;
      const activating = !wasFixed && s.mode === 'fixed';
      // 沿用原固定背景时仍可调整其他设置。选新素材或从轮换切回固定时需要通过复检。
      if (fixedId !== null && (input.fixedId !== undefined || activating)) {
        const item = ID.test(fixedId) && s.items.find(i => i.id === fixedId);
        if (!item) fail('指定的固定素材不存在。', 404, 'MEDIA_NOT_FOUND');
        if (activating || fixedId !== s.fixedId) {
          if (item.kind === 'scene') requireSceneAccess(store.root);
          if (item.unavailable || item.needsRecheck)
            fail('这份素材尚未通过校验，请在固定素材卡片或素材库中点击“重新检查”。', 409, 'MEDIA_RECHECK_REQUIRED');
          // 文件可能在选择后、提交前被移走。失败时保留原选择、版本和轮换队列。
          try {
            await readMaterialInfo(store, item, failures);
          } catch (error) {
            if (error.code === 'UPDATE_REQUIRED') throw error;
            if (error instanceof PendingPackageCheck) throw error;
            fail('无法读取这份素材，原选择已保留。请修复文件后点击“重新检查”。', 409, 'MEDIA_RECHECK_REQUIRED');
          }
        }
      }
      // 只记录上一次用户选择过的固定背景。清空选择后不再自动恢复。
      if (fixedId !== s.fixedId) {
        const previous = s.items.find(i => i.id === s.fixedId);
        if (fixedId && previous && !previous.needsRecheck && !previous.unavailable) s.previousFixedId = previous.id;
        else delete s.previousFixedId;
      }
      s.fixedId = fixedId;
      const settings = validateSettings(
        Object.fromEntries(
          ['backgroundFit', 'wallpaperStrength', 'artworkSubtitle', 'introSpeed', 'scenePlayback']
            .filter(k => input[k] !== undefined)
            .map(k => [k, input[k]])
        )
      );
      Object.assign(s, settings);
      s.revision++;
      s.lease = null;
      await atomic(manifest, s);
      return publicState(s, false);
    });
  }
  return { matchesRotation, rotationCounts, publicState, featureStats, withSceneStats, getState, updateState };
}
