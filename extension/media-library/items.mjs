// Items: removing an item, a scene item's interactions and options, enabling or disabling an item.
// Part of the library store: createLibraryStore (media-library.mjs) builds the store from
// these parts in order. The functions are the store's own, moved here unchanged; a part sees
// the earlier parts' names through `store`.
import { requireSceneAccess } from '../update/guards.mjs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { SCENE_PKG_MIME } from '../scene-package.mjs';
import { isCompatScene } from '../scene-compat-package.mjs';
import {
  catalogVersion,
  detectStoredInteractions,
  interactionMode,
  nativeInteractionIds,
  summarizeInteractions
} from '../scene-interactions.mjs';
import { nativeProfile } from '../native-wallpaper.mjs';
import { validateSceneValues, userPropertyCount } from '../scene-properties.mjs';
import { ID, fail } from './common.mjs';

export function createLibraryItems(store) {
  const {
    findProject,
    engineValues,
    directory,
    manifest,
    safe,
    readJson,
    quarantine,
    atomic,
    read,
    locked,
    publicState,
    sceneRecord,
    readProperties,
    propertyRecordFor,
    propertyPath,
    recoverStoredScene
  } = store;
  async function removeItem(id) {
    return locked(async () => {
      const s = await read();
      if (!s?.items.some(i => i.id === id)) fail('素材不存在。', 404, 'MEDIA_NOT_FOUND');
      const previous = structuredClone(s);
      s.items = s.items.filter(i => i.id !== id);
      s.remaining = s.remaining.filter(x => x !== id);
      if (s.previousFixedId === id || s.fixedId === id) delete s.previousFixedId;
      if (s.fixedId === id) s.fixedId = null;
      s.revision++;
      s.lease = null;
      await atomic(manifest, s);
      try {
        await quarantine(join(directory, 'items', id), 'removed-item');
      } catch (error) {
        // An occupied file has not moved; restore its reference so a retry remains
        // possible and the selected image does not silently disappear.
        try {
          await atomic(manifest, previous);
        } catch {
          fail('素材清单已更新，但文件暂时无法归集，请重新打开设置检查素材库。', 503, 'REMOVE_CLEANUP_PENDING');
        }
        throw error;
      }
      return publicState(s, false);
    });
  }
  async function sceneItem(s, id) {
    if (typeof id !== 'string' || !ID.test(id)) fail('素材不存在。', 404, 'MEDIA_NOT_FOUND');
    const item = s?.items.find(i => i.id === id);
    if (!item || item.kind !== 'scene') fail('只有动态场景有场景选项。', 404, 'MEDIA_NOT_FOUND');
    requireSceneAccess(store.root);
    return item;
  }
  async function itemInteractions(item, base) {
    const path = join(base, 'scene', 'interactions.json');
    try {
      const record = await readJson(path);
      if (record.version === catalogVersion && record.hash === item.sha256 && Array.isArray(record.entries))
        return record.entries;
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    let source = join(base, item.mime === SCENE_PKG_MIME ? 'original.pkg' : 'scene/native.pkg');
    await safe(source);
    if (item.mime !== SCENE_PKG_MIME) {
      const { manifest } = await sceneRecord(base, { item });
      if (manifest.rendererProfile !== nativeProfile) {
        if (!isCompatScene(manifest)) return [];
        source = await recoverStoredScene(base, join(base, 'original.zl-prelude-windows-scene'));
      }
    }
    const entries = await detectStoredInteractions(source);
    await atomic(path, { version: catalogVersion, hash: item.sha256, entries });
    return entries;
  }
  async function getSceneProperties(id) {
    return propertiesFrom(await read(), id);
  }
  async function propertiesFrom(s, id) {
    const item = await sceneItem(s, id),
      base = join(directory, 'items', id),
      record = await readProperties(base, item),
      interactions = await itemInteractions(item, base),
      allowed = new Set(interactions.filter(entry => entry.available).map(entry => entry.id));
    return {
      id,
      sceneRevision: item.sceneRevision ?? 0,
      name: item.name,
      interactions: interactions.map(entry => ({ ...entry, mode: interactionMode(entry) })),
      interactionReport: summarizeInteractions(interactions),
      selectedInteractions: nativeInteractionIds(item.interactions).filter(id => allowed.has(id)),
      defaultInteractions: [],
      customInteractions: Array.isArray(item.interactions),
      definitions: record?.definitions || null,
      values: record ? { ...(item.sceneValues || {}) } : {},
      source: record?.source || null,
      workshopId: record?.workshopId || null
    };
  }
  // values: saved overrides; project: a project.json for this exact scene; lookup: search
  // the local Workshop. A new project replaces the option list and clears old overrides.
  async function updateSceneProperties(
    id,
    { includeProperties = false, sceneRevision, values, project, lookup = false, interactions, interactionToggle } = {}
  ) {
    if (project !== undefined && (!project || typeof project !== 'object' || Array.isArray(project)))
      fail('project.json 必须包含一个有效的 JSON 对象。', 400, 'INVALID_PROJECT');
    let source = project === undefined ? null : 'project';
    if (lookup && project === undefined) {
      const item = await sceneItem(await read(), id);
      if (item.mime !== SCENE_PKG_MIME)
        fail('只有 Wallpaper Engine PKG 可以匹配创意工坊项目。', 400, 'INVALID_PROJECT');
      const found = await findProject({ bytes: item.bytes, sha256: item.sha256 });
      if (!found)
        fail(
          '本机 Steam 创意工坊中没有找到与此 PKG 完全一致的项目。可从该壁纸文件夹手动选择 project.json。',
          404,
          'PROJECT_NOT_FOUND'
        );
      project = found.project;
      source = 'workshop';
    }
    const nextRecord = project === undefined ? null : propertyRecordFor(project, source);
    if (project !== undefined && !nextRecord) fail('这个 project.json 没有可调整的场景选项。', 400, 'INVALID_PROJECT');
    return locked(async () => {
      const s = await read(),
        item = await sceneItem(s, id),
        base = join(directory, 'items', id);
      const current = item.sceneRevision ?? 0;
      // 内部单项开关是增量操作，可在锁内合并。其余整份提交必须来自当前版本。
      const deltaOnly = interactionToggle !== undefined && values === undefined && project === undefined;
      if (sceneRevision !== current && !(deltaOnly && sceneRevision === undefined))
        fail('另一窗口已修改这张壁纸。当前草稿已保留，请核对已保存的选项。', 409, 'SCENE_REVISION_CONFLICT');
      const record = nextRecord ?? (await readProperties(base, item));
      if (interactions === null && interactionToggle === undefined) delete item.interactions;
      else if (interactions !== undefined || interactionToggle !== undefined) {
        const entries = await itemInteractions(item, base);
        const allowed = new Set(entries.filter(e => e.available).map(e => e.id));
        if (interactionToggle !== undefined) {
          // One id, or a group (the settings page shows same-named effects of several layers as one row).
          const ids = Array.isArray(interactionToggle?.ids) ? interactionToggle.ids : [interactionToggle?.id];
          if (
            !ids.length ||
            ids.length > allowed.size ||
            ids.some(id => !allowed.has(id)) ||
            typeof interactionToggle.enabled !== 'boolean'
          )
            fail('此壁纸无法设置这项互动。');
          const selected = new Set(nativeInteractionIds(item.interactions).filter(id => allowed.has(id)));
          for (const id of ids) {
            if (interactionToggle.enabled) selected.add(id);
            else selected.delete(id);
          }
          interactions = [...selected];
        }
        if (
          !Array.isArray(interactions) ||
          interactions.length > allowed.size ||
          interactions.some(id => !allowed.has(id))
        )
          fail('所选互动不属于这张壁纸或当前无法播放。');
        item.interactions = [...new Set(interactions)].sort();
      }
      if (project !== undefined) {
        // 新定义和覆盖值都通过校验后，才允许写入磁盘。
        item.sceneValues = {};
        if (record?.workshopId)
          try {
            item.sceneValues = validateSceneValues(record.definitions, await engineValues(record.workshopId));
          } catch {}
      }
      if (values !== undefined) {
        if (!record) fail('此场景没有可调整的选项。请先提供 project.json。', 400, 'INVALID_SCENE_PROPERTIES');
        item.sceneValues = validateSceneValues(record.definitions, values);
      }
      if (!Object.keys(item.sceneValues || {}).length) delete item.sceneValues;
      if (record) item.propertyCount = userPropertyCount(record.definitions);
      else delete item.propertyCount;
      item.sceneRevision = current + 1;
      s.revision++;
      s.lease = null;
      // 独立保存新定义，清单的原子替换是唯一的提交点。旧快照仍可供在途读取使用。
      let pending;
      if (nextRecord) {
        item.propertyFile = randomUUID();
        pending = propertyPath(base, item);
        await atomic(pending, nextRecord);
      }
      let properties;
      try {
        if (includeProperties) properties = await propertiesFrom(s, id);
        await atomic(manifest, s);
      } catch (error) {
        if (pending) await quarantine(pending, 'unpublished-properties').catch(() => {});
        throw error;
      }
      const state = publicState(s, false);
      return includeProperties ? { state, properties } : state;
    });
  }
  // One id, or a list (select all / none) committed as a single revision.
  async function setEnabled(id, enabled) {
    return locked(async () => {
      if (typeof enabled !== 'boolean') fail('参与轮换的选项无效。');
      const ids = Array.isArray(id) ? [...new Set(id)] : [id];
      if (!ids.length || ids.length > 2000) fail('素材列表无效。');
      const s = await read(),
        selected = ids.map(value => s?.items.find(i => i.id === value));
      if (selected.some(item => !item)) fail('素材不存在。', 404, 'MEDIA_NOT_FOUND');
      const changed = new Set();
      for (const item of selected) {
        if (item.enabled === enabled) continue;
        item.enabled = enabled;
        // 重新启用只允许临时故障提前重试。实际读取或复检成功后才能清除不可用标记。
        if (enabled && !item.needsRecheck) {
          delete item.retryAfter;
          delete item.readFailures;
        }
        changed.add(item.id);
      }
      // Bulk actions include already-enabled items. Leave their positions in the
      // current round alone; a true no-op must not cancel an in-progress launch.
      if (!changed.size) return publicState(s, false);
      s.remaining = s.remaining.filter(x => !changed.has(x));
      s.revision++;
      s.lease = null;
      await atomic(manifest, s);
      return publicState(s, false);
    });
  }
  return { removeItem, sceneItem, itemInteractions, getSceneProperties, updateSceneProperties, setEnabled };
}
