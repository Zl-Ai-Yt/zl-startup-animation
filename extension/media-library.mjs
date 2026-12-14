// The media library (Windows/media-library): items, import, playback state and what the next
// start shows. The store is one set of functions sharing its paths, cache and lock; they live in
// extension/media-library/, one file per stage, each built on the ones before it:
// core (storage, lock) → state → import → items → selection.
import { findWorkshopProject } from './scene-properties.mjs';
import { wallpaperEngineValues } from './wallpaper-engine.mjs';
import { createLibraryCore } from './media-library/core.mjs';
import { createLibraryState } from './media-library/state.mjs';
import { createLibraryImport } from './media-library/import.mjs';
import { createLibraryItems } from './media-library/items.mjs';
import { createLibrarySelection } from './media-library/selection.mjs';

export { MAX_MEDIA_BYTES, MAX_THUMBNAIL_BYTES } from './media-library/common.mjs';

export function createLibraryStore(
  packageRoot,
  { findProject = findWorkshopProject, engineValues = wallpaperEngineValues } = {}
) {
  const store = { ...createLibraryCore(packageRoot), findProject, engineValues };
  for (const stage of [createLibraryState, createLibraryImport, createLibraryItems, createLibrarySelection])
    Object.assign(store, stage(store));
  const {
    root,
    directory,
    safe,
    getState,
    updateState,
    upload,
    sweepPending,
    touchUpload,
    prepareScene,
    getPendingSceneAsset,
    finishImport,
    discardUpload,
    removeItem,
    setEnabled,
    recheckItem,
    getSceneProperties,
    updateSceneProperties,
    prepareSelection,
    getAsset,
    nativeWindowItem,
    exportScene,
    quarantine
  } = store;
  return {
    root,
    directory,
    safe,
    getState,
    updateState,
    upload,
    sweepPending,
    touchUpload,
    prepareScene,
    getPendingSceneAsset,
    finishImport,
    discardUpload,
    removeItem,
    setEnabled,
    recheckItem,
    getSceneProperties,
    updateSceneProperties,
    prepareSelection,
    getAsset,
    nativeWindowItem,
    exportScene,
    quarantine
  };
}
