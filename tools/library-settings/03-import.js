// 导入：上传、场景导入（含互动检测报告）、多文件导入流程
function createImports(services) {
  const { token, $, mimeByExt, MAX_MEDIA_BYTES, abortError, call, status, lockControls, syncDraft } = services.model;
  const { fixedCard, updateDirty, acceptState, loadGrid } = services.library;
  let sceneNoticeShown = false;
  function sceneAccess(signal) {
    return call('library/scene/access', undefined, { signal, timeout: 5000 });
  }
  function resultError(result, fallback) {
    return Object.assign(new Error(result?.error || fallback), { code: result?.code });
  }
  function upload(file, mime, id, signal, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let settled = false;
      const cancel = () => xhr.abort();
      function finish(error, value) {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', cancel);
        xhr.onload = xhr.onerror = xhr.onabort = xhr.ontimeout = xhr.upload.onprogress = null;
        error ? reject(error) : resolve(value);
      }
      xhr.open('POST', '/api/library/upload');
      xhr.timeout = 120000;
      xhr.setRequestHeader('X-Settings-Token', token);
      xhr.setRequestHeader('X-Upload-Id', id);
      xhr.setRequestHeader('X-Media-Name', encodeURIComponent(file.name));
      xhr.setRequestHeader('Content-Type', mime);
      xhr.upload.onprogress = e => {
        if (e.lengthComputable) onProgress(e.loaded / e.total);
      };
      const transportFailure = async message => {
        let error = new Error(message);
        // Chrome may report an early 409 while a large body is in flight as
        // a transport error. Re-read the signed local gate, not a stale UI flag.
        if (mime.startsWith('application/') && !signal.aborted) {
          try {
            await sceneAccess(signal);
          } catch (checked) {
            if (checked.code === 'UPDATE_REQUIRED') error = checked;
          }
        }
        finish(signal.aborted ? abortError() : error);
      };
      xhr.onerror = () => void transportFailure('原素材上传中断，请检查本机设置程序是否仍在运行。');
      xhr.ontimeout = () => void transportFailure('原素材上传超时，请重试。');
      xhr.onabort = () => finish(abortError());
      xhr.onload = () => {
        try {
          const value = JSON.parse(xhr.responseText);
          finish(xhr.status === 200 ? null : resultError(value, '原素材保存失败。'), value);
        } catch {
          void transportFailure('原素材上传结果无法读取，请重试。');
        }
      };
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) {
        finish(abortError());
        return;
      }
      xhr.send(file);
    });
  }
  function showProgress(index, total, name, phase, value) {
    $('import-progress').hidden = false;
    $('progress-count').textContent = index + ' / ' + total;
    $('progress-label').textContent = name + ' · ' + phase;
    if (Number.isFinite(value)) $('progress-bar').value = value;
    else $('progress-bar').removeAttribute('value');
    $('progress-detail').textContent =
      '增强线稿在后台准备，原素材不压缩；列表使用小缩略图。已完成的素材会保留，取消不会保存固定选择。';
  }
  function importError(name, message) {
    const item = document.createElement('li');
    item.textContent = name + '：' + message;
    $('import-errors').append(item);
  }
  function importNotice(name, message, material) {
    const item = document.createElement('li');
    item.textContent = name + '：' + message;
    if (material?.kind === 'scene') {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'small';
      button.textContent = '查看互动';
      button.disabled = services.model.busy || services.model.saving;
      button.addEventListener('click', () => {
        if (services.model.draft.mode === 'rotation') services.effects.rotationEffectItem = material;
        // A finished but cancelled fixed import was not selected as the fixed wallpaper.
        if (services.model.draft.mode === 'fixed' && services.model.draft.fixedId !== material.id)
          return services.dialog.openSceneOptions(material);
        services.effects.showWallpaperEffects(material, true);
        $('wallpaper-effects').scrollIntoView({ block: 'nearest' });
      });
      item.append(' ', button);
    }
    $('import-notice-list').append(item);
    $('import-notices').hidden = false;
  }
  function plainInteractionText(kind) {
    return kind === 'video'
      ? '已检查：普通视频只播放录制画面，没有 Wallpaper Engine 原生鼠标互动。'
      : '已检查：普通图片（含动图）没有 Wallpaper Engine 原生鼠标互动。';
  }
  function interactionReportText(report) {
    if (!report) return '未能读取互动检查结果，可在互动设置中重试。';
    const { nativeAdapted = 0, unavailable = 0 } = report;
    return nativeAdapted + unavailable
      ? '已检查：原引擎＋输入适配 ' + nativeAdapted + ' 项，本窗口暂不支持 ' + unavailable + ' 项。'
      : '已检查：未识别到作者自带的鼠标互动。';
  }
  const wait = (ms, signal) =>
    new Promise((resolve, reject) => {
      let timer;
      const abort = () => {
        clearTimeout(timer);
        reject(abortError());
      };
      timer = setTimeout(() => {
        signal?.removeEventListener('abort', abort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  async function projectFor(file, selected) {
    const candidates = selected.filter(item => item.name.toLowerCase() === 'project.json');
    if (!candidates.length) return undefined;
    let match;
    if (file.webkitRelativePath) {
      const directory = file.webkitRelativePath.slice(0, file.webkitRelativePath.lastIndexOf('/') + 1);
      match = candidates.find(
        item => item.webkitRelativePath.toLowerCase() === (directory + 'project.json').toLowerCase()
      );
    } else {
      if (selected.filter(item => /\.pkg$/i.test(item.name)).length !== 1)
        throw new Error('同时提供 project.json 时，请一次只选择一个 .pkg，或使用文件夹导入以匹配同目录文件。');
      if (candidates.length !== 1) throw new Error('请选择唯一对应的 project.json。');
      match = candidates[0];
    }
    if (!match) return undefined;
    if (match.size > 1024 * 1024) throw new Error('project.json 超过 1 MiB 上限。');
    let value;
    try {
      value = JSON.parse(await match.text());
    } catch {
      throw new Error('project.json 不是有效的 JSON 文件。');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('project.json 格式无效。');
    return value;
  }
  async function scenePoster(job, signal) {
    if (job.scene.manifest.rendererProfile === 'wallpaper-engine-native-v1') {
      const response = await fetch(job.posterUrl, { signal });
      if (!response.ok) {
        let value;
        try {
          value = await response.json();
        } catch {}
        throw resultError(value, '无法读取原版引擎绘制的首帧。');
      }
      return response.blob();
    }
    throw new Error('此场景未准备好由 Wallpaper Engine 原版绘制的首帧。请导入原始 PKG。');
  }
  async function importScene(file, mime, id, selected, signal, update) {
    let job, project;
    const completed = result => ({ ...result, projectSupplied: !!project });
    try {
      project = /\.pkg$/i.test(file.name) ? await projectFor(file, selected) : undefined;
      await upload(file, mime, id, signal, p => update('上传场景原包 ' + Math.round(p * 100) + '%'));
      if (signal.aborted) throw abortError();
      job = await call('library/scene/start', { id, ...(project ? { project } : {}) }, { signal });
      while (job.status === 'preparing') {
        update(
          (job.progress?.label || '正在解析场景') +
            (Number.isFinite(job.progress?.total)
              ? ' ' + (job.progress.completed || 0) + ' / ' + job.progress.total
              : '')
        );
        await wait(300, signal);
        job = await call('library/scene/status?jobId=' + encodeURIComponent(job.jobId), undefined, { signal });
      }
      // A matching scene can finish before the server needs a new cover.
      if (job.status === 'completed' && job.item) return completed(job);
      if (job.status !== 'awaiting-cover') throw resultError(job, '场景导入未完成。');
      const compatibility = job.compatibility || job.scene.manifest.compatibility;
      if (compatibility?.status === 'partial')
        update('正在准备动态兼容场景，保留受支持的雨、雾等自动动效');
      const poster = await scenePoster(job, signal);
      const prepared = await window.imageSettings.importImage(
        new File([poster], 'scene-cover.png', { type: poster.type || 'image/png' }),
        'artwork',
        { includeOriginal: false, signal, onProgress: value => update(value.label) }
      );
      if (signal.aborted) throw abortError();
      update('正在提交场景与增强线稿');
      // Do not abort the commit request: its settled terminal state is
      // needed to report whether the item was actually committed before cancel.
      const result = await call('library/scene/commit', { jobId: job.jobId, prepared }, { timeout: 180000 });
      if (result.status !== 'completed') throw resultError(result, '场景保存失败。');
      if (!result.reused) {
        if (job.projectSource === 'workshop' && job.propertyCount)
          importNotice(
            file.name,
            '已在本机 Steam 创意工坊找到同一壁纸，自动带上 project.json 中的 ' + job.propertyCount + ' 项场景选项。'
          );
        if (compatibility?.status === 'partial') {
          const note = window.ZLPreludeWindowsCompatLoader.summary(compatibility);
          importNotice(file.name, '部分兼容：' + (note || '保留可支持的动态效果；部分原引擎功能未还原。'));
        }
      }
      return completed(result);
    } catch (error) {
      if (job?.jobId) {
        const settled = await call('library/scene/cancel', { jobId: job.jobId }, { timeout: 180000 });
        if (settled.status === 'completed') return completed(settled);
        if (settled.code === 'CLEANUP_PENDING') throw new Error(settled.error);
      }
      if (job?.interactionReport && !signal.aborted && error.name !== 'AbortError' && error.code !== 'UPDATE_REQUIRED') {
        importNotice(file.name, interactionReportText(job.interactionReport) + ' 素材未保存，详见导入错误。');
        $('import-notices').open = true;
      }
      throw error;
    }
  }
  async function importFiles(files, fixed) {
    if (services.model.busy || services.model.saving) return;
    syncDraft();
    const selected = [...files],
      type = fixed ? null : services.model.draft.rotationType;
    if (type === 'mixed') {
      status('请到图片轮换、视频轮换或 PKG 轮换中添加素材。');
      return;
    }
    const candidates = selected.filter(file => file.name.toLowerCase() !== 'project.json'),
      queue = candidates.filter(file => {
        if (!type) return true;
        const mime = mimeByExt[file.name.split('.').pop().toLowerCase()] || '';
        return type === 'image'
          ? mime.startsWith('image/')
          : type === 'video'
            ? mime.startsWith('video/')
            : mime.startsWith('application/');
      }),
      ignored = candidates.length - queue.length;
    if (!queue.length) {
      status(
        type === 'image'
          ? '所选内容没有支持的图片。此分组只导入 JPG、PNG、WebP 或 GIF（含动态图）。'
          : type === 'video'
            ? '所选内容没有支持的视频文件。请选择 MP4、M4V、WebM、MOV、OGV 或 Ogg。'
            : type === 'scene'
              ? '所选内容没有 .pkg 或 .zl-prelude-windows-scene；project.json 只用于补充对应场景信息。'
              : '请同时选择 .pkg，project.json 只用于提供对应场景信息。',
        true
      );
      return;
    }
    if (fixed && queue.length !== 1) {
      status('固定素材请只选择一个素材；可同时选择它对应的 project.json。', true);
      return;
    }
    services.model.busy = true;
    services.model.importController = new AbortController();
    const controller = services.model.importController;
    lockControls();
    $('import-errors').replaceChildren();
    $('import-notice-list').replaceChildren();
    $('import-notices').hidden = true;
    $('import-notices').open = false;
    let added = 0,
      reused = 0,
      failures = 0,
      pausedScenes = 0,
      pauseMessage = '',
      cleanupFailed = false;
    function summary() {
      return [
        '新增 ' + added + ' 个',
        '已复用 ' + reused + ' 个',
        ignored && '已略过 ' + ignored + ' 个其他类型文件',
        pausedScenes && '已暂停 ' + pausedScenes + ' 个互动场景',
        failures && '失败 ' + failures + ' 个'
      ]
        .filter(Boolean)
        .join(' · ');
    }
    function acceptImport(file, result) {
      const { item } = result;
      if (result.reused) reused++;
      else added++;
      acceptState(result.state);
      // An upload ID isn't necessarily the ID of the material the user selected.
      if (fixed && !controller.signal.aborted) {
        services.model.draft.fixedId = item.id;
        services.model.items = [item];
        services.model.browseToken = result.browseToken;
        fixedCard();
        updateDirty();
      }
      let note;
      if (result.reused) {
        note = '已复用素材库中的“' + item.name + '”。';
        if (item.enabled === false) note += '该素材仍未启用轮换。';
        if (item.kind === 'scene') {
          note += '原有场景和互动设置已保留。';
          if (result.projectSupplied)
            note += '本次未覆盖 project.json。如需更新，请在“互动与场景选项”中点击“选择 project.json”。';
        }
      } else {
        note =
          '已新增。' +
          (item.kind === 'scene' ? interactionReportText(result.interactionReport) : plainInteractionText(item.kind));
      }
      importNotice(file.name, note, item);
      $('import-notices').open = true;
    }
    try {
      for (let i = 0; i < queue.length; i++) {
        if (controller.signal.aborted) break;
        // An entry is a File, or (workshop import) a description with load() that fetches the
        // file when its turn comes, so only one large file is held at a time.
        let file = queue[i];
        const mime = mimeByExt[file.name.split('.').pop().toLowerCase()],
          scene = mime?.startsWith('application/'),
          id = crypto.randomUUID();
        let preparedItem = false, uploadAttempted = false;
        const step = new AbortController(),
          cancel = () => step.abort();
        controller.signal.addEventListener('abort', cancel, { once: true });
        try {
          if (!mime)
            throw new Error(
              '格式不支持。请选择图片、MP4、M4V、WebM、MOV、OGV / Ogg、.pkg 或 .zl-prelude-windows-scene。'
            );
          if (scene) {
            // An existing pause must win over file loading, banners and upload.
            await sceneAccess(step.signal);
            if (controller.signal.aborted) throw abortError();
            if (!sceneNoticeShown) {
              if (!confirm('场景可能包含由 Wallpaper Engine 执行的脚本。请仅导入来源可信的场景。继续导入吗？')) {
                controller.abort();
                break;
              }
              sceneNoticeShown = true;
            }
          }
          if (!file.size) throw new Error('文件为空，请重新选择。');
          if (file.size > MAX_MEDIA_BYTES) throw new Error('超过单个素材 1 GiB 的上限。');
          showProgress(i + 1, queue.length, file.name, '读取素材并保存原文件', 0);
          if (typeof file.load === 'function') file = await file.load(step.signal);
          if (step.signal.aborted) throw abortError();
          uploadAttempted = true;
          services.model.pendingUpload = id;
          if (scene) {
            const result = await importScene(file, mime, id, selected, step.signal, label =>
              showProgress(i + 1, queue.length, file.name, label)
            );
            preparedItem = true;
            acceptImport(file, result);
            showProgress(i + 1, queue.length, file.name, result.reused ? '已复用原场景' : '场景与互动检查完成', 100);
            continue;
          }
          let phase = '正在读取素材…',
            uploadProgress = 0;
          const update = () =>
            showProgress(
              i + 1,
              queue.length,
              file.name,
              phase + '（原文件 ' + Math.round(uploadProgress * 100) + '%）'
            );
          // One file is traced at a time; original upload overlaps this CPU work.
          const jobs = [
            window.imageSettings.importImage(file, 'artwork', {
              includeOriginal: false,
              signal: step.signal,
              onProgress: value => {
                phase = value.label;
                update();
              }
            }),
            upload(file, mime, id, step.signal, p => {
              uploadProgress = p;
              update();
            })
          ];
          let results;
          try {
            results = await Promise.all(jobs);
          } catch (error) {
            step.abort();
            await Promise.allSettled(jobs);
            throw error;
          }
          if (controller.signal.aborted) throw abortError();
          showProgress(i + 1, queue.length, file.name, '保存线稿与缩略图');
          // Wait for duplicate verification and commit even if cancellation arrives.
          const result = await call(
            'library/prepare',
            { id: results[1].id, prepared: results[0] },
            { timeout: 180000 }
          );
          preparedItem = true;
          acceptImport(file, result);
          showProgress(i + 1, queue.length, file.name, result.reused ? '已复用原素材' : '准备与互动检查完成', 100);
        } catch (error) {
          if (uploadAttempted && !preparedItem) {
            try {
              await call('library/discard', { id }, { timeout: 10000 });
            } catch (cleanupError) {
              cleanupFailed = true;
              importError(
                file.name,
                '临时文件 Windows/media-library/pending/' + id + ' 未能确认回收：' + cleanupError.message
              );
            }
          }
          if (error.name === 'AbortError' || controller.signal.aborted) {
            showProgress(i + 1, queue.length, file.name, '导入已取消', 0);
            break;
          }
          importError(file.name, error.message);
          if (error.code === 'UPDATE_REQUIRED') {
            pausedScenes++;
            pauseMessage = error.message;
            showProgress(i + 1, queue.length, file.name, '互动场景已暂停，未加入素材库', 0);
          } else {
            failures++;
            showProgress(i + 1, queue.length, file.name, '导入失败，任务已结束', 0);
          }
        } finally {
          services.model.pendingUpload = null;
          controller.signal.removeEventListener('abort', cancel);
          step.abort();
        }
      }
      if (services.model.draft.mode === 'rotation') await loadGrid('rotation-grid');
      let message;
      if (controller.signal.aborted) message = '已取消导入。' + summary() + '。固定选择未保存。';
      else if (fixed && (added || reused)) {
        const current = services.model.state;
        message =
          (reused ? '已复用库中素材，未重复添加。' : '素材已添加。') +
          (current.mode === 'fixed' && current.fixedId === services.model.draft.fixedId
            ? '这已是当前固定素材。'
            : '点击“保存设置”即可固定使用。');
      } else message = summary() + '。固定选择保持不变。';
      if (pausedScenes) message += pauseMessage;
      if (failures) message += '失败原因见下方。';
      if (cleanupFailed) message += '部分临时文件未能确认回收，路径见下方。';
      status(message, !!(failures || pausedScenes || cleanupFailed));
    } finally {
      const label = controller.signal.aborted
        ? '导入已取消'
        : failures || pausedScenes
          ? '导入已结束'
          : '导入已完成';
      $('progress-label').textContent = label + ' · ' + summary();
      $('progress-detail').textContent = reused
        ? '相同文件直接使用库中已有素材，不改变原有轮换开关和顺序。'
        : '已添加的素材会保留在素材库中。';
      $('progress-bar').value = controller.signal.aborted || failures || pausedScenes ? 0 : 100;
      services.model.busy = false;
      services.model.importController = null;
      lockControls();
      services.sync.schedulePoll(500);
    }
  }
  return { plainInteractionText, interactionReportText, importFiles };
}
