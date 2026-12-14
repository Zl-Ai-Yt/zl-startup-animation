// 导入：上传、场景导入（含互动检测报告）、多文件导入流程
function createImports(services) {
  const { token, $, mimeByExt, MAX_MEDIA_BYTES, abortError, call, status, lockControls, syncDraft } = services.model;
  const { fixedCard, acceptState, loadGrid } = services.library;
  let sceneNoticeShown = false;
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
      xhr.onerror = () => finish(new Error('原素材上传中断，请检查本机设置程序是否仍在运行。'));
      xhr.ontimeout = () => finish(new Error('原素材上传超时，请重试。'));
      xhr.onabort = () => finish(abortError());
      xhr.onload = () => {
        try {
          const value = JSON.parse(xhr.responseText);
          finish(xhr.status === 200 ? null : new Error(value.error || '原素材保存失败。'), value);
        } catch {
          finish(new Error('原素材上传结果无法读取，请重试。'));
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
      if (!response.ok) throw new Error('无法读取原版引擎绘制的首帧。');
      return response.blob();
    }
    throw new Error('此场景未准备好由 Wallpaper Engine 原版绘制的首帧。请导入原始 PKG。');
  }
  async function importScene(file, mime, id, selected, signal, update) {
    let job, result;
    try {
      const project = /\.pkg$/i.test(file.name) ? await projectFor(file, selected) : undefined;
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
      if (job.status !== 'awaiting-cover') throw new Error(job.error || '场景导入未完成。');
      const compatibility = job.compatibility || job.scene.manifest.compatibility;
      if (job.projectSource === 'workshop' && job.propertyCount)
        importNotice(
          file.name,
          '已在本机 Steam 创意工坊找到同一壁纸，自动带上 project.json 中的 ' + job.propertyCount + ' 项场景选项。'
        );
      if (compatibility?.status === 'partial') {
        const note = window.ZLPreludeWindowsCompatLoader.summary(compatibility);
        importNotice(file.name, '部分兼容：' + (note || '保留可支持的动态效果；部分原引擎功能未还原。'));
        update('正在准备动态兼容场景，保留受支持的雨、雾等自动动效');
      }
      const poster = await scenePoster(job, signal);
      const prepared = await window.imageSettings.importImage(
        new File([poster], 'scene-cover.png', { type: poster.type || 'image/png' }),
        'artwork',
        { includeOriginal: false, signal, onProgress: value => update(value.label) }
      );
      if (signal.aborted) throw abortError();
      update('正在提交场景与增强线稿');
      // Do not abort the short commit request: its settled terminal state is
      // needed to report whether the item was actually committed before cancel.
      result = await call('library/scene/commit', { jobId: job.jobId, prepared }, { timeout: 60000 });
      if (result.status !== 'completed') throw new Error(result.error || '场景保存失败。');
      return result;
    } catch (error) {
      if (job?.jobId) {
        const settled = await call('library/scene/cancel', { jobId: job.jobId }, { timeout: 60000 });
        if (settled.status === 'completed') return settled;
        if (settled.code === 'CLEANUP_PENDING') throw new Error(settled.error);
      }
      if (job?.interactionReport && !signal.aborted && error.name !== 'AbortError') {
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
    if (!sceneNoticeShown && queue.some(file => /\.(pkg|zl-prelude-windows-scene)$/i.test(file.name))) {
      if (!confirm('场景可能包含由 Wallpaper Engine 执行的脚本。请仅导入来源可信的场景。继续导入吗？')) return;
      sceneNoticeShown = true;
    }
    services.model.busy = true;
    services.model.importController = new AbortController();
    const controller = services.model.importController;
    lockControls();
    $('import-errors').replaceChildren();
    $('import-notice-list').replaceChildren();
    $('import-notices').hidden = true;
    $('import-notices').open = false;
    let success = 0,
      failures = 0,
      cleanupFailed = false;
    try {
      for (let i = 0; i < queue.length; i++) {
        if (controller.signal.aborted) break;
        // An entry is a File, or (workshop import) a description with load() that fetches the
        // file when its turn comes, so only one large file is held at a time.
        let file = queue[i];
        const mime = mimeByExt[file.name.split('.').pop().toLowerCase()],
          id = crypto.randomUUID();
        let preparedItem = false;
        const step = new AbortController(),
          cancel = () => step.abort();
        controller.signal.addEventListener('abort', cancel, { once: true });
        try {
          if (!mime)
            throw new Error(
              '格式不支持。请选择图片、MP4、M4V、WebM、MOV、OGV / Ogg、.pkg 或 .zl-prelude-windows-scene。'
            );
          if (!file.size) throw new Error('文件为空，请重新选择。');
          if (file.size > MAX_MEDIA_BYTES) throw new Error('超过单个素材 1 GiB 的上限。');
          showProgress(i + 1, queue.length, file.name, '读取素材并保存原文件', 0);
          if (typeof file.load === 'function') file = await file.load(step.signal);
          services.model.pendingUpload = id;
          if (mime.startsWith('application/')) {
            const result = await importScene(file, mime, id, selected, step.signal, label =>
              showProgress(i + 1, queue.length, file.name, label)
            );
            preparedItem = true;
            success++;
            acceptState(result.state);
            if (fixed && !controller.signal.aborted) {
              services.model.draft.fixedId = result.item.id;
              services.model.items = [result.item];
              services.model.browseToken = result.browseToken;
              fixedCard();
            }
            importNotice(file.name, interactionReportText(result.interactionReport), result.item);
            $('import-notices').open = true;
            showProgress(i + 1, queue.length, file.name, '场景与互动检查完成', 100);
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
          // The short commit settles before cancellation can choose a fixed item.
          const result = await call('library/prepare', { id: results[1].id, prepared: results[0] }, { timeout: 60000 });
          preparedItem = true;
          success++;
          acceptState(result.state);
          if (fixed && !controller.signal.aborted) {
            services.model.draft.fixedId = result.item.id;
            services.model.items = [result.item];
            services.model.browseToken = result.browseToken;
            fixedCard();
          }
          importNotice(file.name, plainInteractionText(result.item.kind));
          $('import-notices').open = true;
          showProgress(i + 1, queue.length, file.name, '准备与互动检查完成', 100);
        } catch (error) {
          if (mime && file.size && file.size <= MAX_MEDIA_BYTES && !preparedItem) {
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
          failures++;
          importError(file.name, error.message);
          showProgress(i + 1, queue.length, file.name, '导入失败，任务已结束', 0);
        } finally {
          services.model.pendingUpload = null;
          controller.signal.removeEventListener('abort', cancel);
          step.abort();
        }
      }
      if (services.model.draft.mode === 'rotation') await loadGrid('rotation-grid');
      if (controller.signal.aborted)
        status(
          '已取消导入；已完成 ' +
            success +
            ' 个素材，固定选择未保存。' +
            (cleanupFailed ? '部分临时文件未能确认回收，请重新打开设置页后重试。' : ''),
          cleanupFailed
        );
      else if (fixed && success)
        status(
          '素材已准备好。点击“保存设置”，固定使用它。' +
            (failures ? '另有 ' + failures + ' 个失败，详见下方。' : '') +
            (cleanupFailed ? '部分临时文件未能确认回收，路径见下方。' : ''),
          !!failures || cleanupFailed
        );
      else
        status(
          '已准备 ' +
            success +
            ' / ' +
            queue.length +
            ' 个素材。' +
            (ignored ? '已略过 ' + ignored + ' 个其他类型文件。' : '') +
            (failures ? '失败原因见下方。' : '固定选择保持不变。') +
            (cleanupFailed ? '部分临时文件未能确认回收。' : ''),
          !!failures || cleanupFailed
        );
    } finally {
      $('progress-label').textContent = controller.signal.aborted
        ? '导入已取消 · 已完成 ' + success + ' 个素材'
        : failures
          ? '导入已结束 · 成功 ' + success + ' 个，失败 ' + failures + ' 个'
          : '导入已完成 · ' + success + ' 个素材';
      $('progress-bar').value = controller.signal.aborted || failures ? 0 : 100;
      services.model.busy = false;
      services.model.importController = null;
      lockControls();
      services.sync.schedulePoll(500);
    }
  }
  return { plainInteractionText, interactionReportText, importFiles };
}
