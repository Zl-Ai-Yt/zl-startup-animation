// 每个设置服务独占一个队列，关闭服务时先取消尚未完成的导入。
import { randomUUID } from 'node:crypto';
import { fail, publicError } from './errors.mjs';
export function createSceneJobs({ library, token, getOrigin, browseToken }) {
  const sceneJobs = new Map();
  let closing = false;
  function sceneJob(id) {
    const job = sceneJobs.get(id);
    if (!job) fail('导入任务已结束或不属于此设置窗口，请重新导入。', 404, 'IMPORT_NOT_FOUND');
    job.touched = Date.now();
    return job;
  }
  function sceneProgress(value) {
    const stage = String(value.stage || value.phase || 'preparing').slice(0, 80),
      labels = {
        directory: '正在校验素材包目录',
        compatibility: '正在检查图层与效果兼容性',
        decode: '正在解码并校验纹理',
        decoded: '纹理已准备，正在发布准备缓存',
        'awaiting-cover': '正在准备场景首帧与增强线稿'
      };
    return {
      stage,
      label: String(value.label || value.message || labels[stage] || '正在准备场景').slice(0, 500),
      ...(Number.isFinite(value.completed) ? { completed: value.completed } : {}),
      ...(Number.isFinite(value.total) ? { total: value.total } : {})
    };
  }
  function jobState(job) {
    return {
      jobId: job.id,
      uploadId: job.uploadId,
      status: job.status,
      progress: job.progress,
      ...(job.error ? { error: job.error.error, code: job.error.code } : {}),
      ...(job.result ? job.result : {}),
      ...(job.interactionReport ? { interactionReport: job.interactionReport } : {}),
      ...(job.prepared && job.status === 'awaiting-cover'
        ? {
            scene: {
              manifest: job.prepared.manifest,
              assets: job.prepared.manifest.assets.map(asset => ({
                id: asset.id,
                mime: asset.mime,
                bytes: asset.bytes,
                url: `${getOrigin()}/scene-import/${job.id}/scene:${encodeURIComponent(asset.id)}?token=${token}`
              }))
            },
            posterUrl: `${getOrigin()}/scene-import/${job.id}/poster?token=${token}`,
            compatibility: job.prepared.compatibility,
            properties: job.prepared.properties || null,
            projectSource: job.prepared.projectSource || null,
            propertyCount: job.prepared.propertyCount || 0,
            interactionCount: job.prepared.interactionCount || 0
          }
        : {})
    };
  }
  // 复用时素材 ID 和本次上传 ID 不同。随后的取消和回收只能操作后者。
  function completeJob(job, item, state) {
    const reused = item.id !== job.uploadId;
    job.result = { item, reused, state, browseToken: browseToken(state.revision) };
    job.status = 'completed';
    job.progress = { stage: 'completed', label: reused ? '已复用素材库中的场景' : '场景导入已完成' };
    job.prepared = undefined;
    job.error = undefined;
  }
  async function discardJob(job) {
    try {
      const result = await library.discardUpload(job.uploadId);
      if (result.committed) {
        const state = await library.getState({ includeItems: true }),
          item = state.items.find(item => item.id === (result.itemId ?? job.uploadId));
        if (item) completeJob(job, item, state);
      }
    } catch (error) {
      job.error = { error: '未完成素材未能归集，请重新打开设置页重试。', code: 'CLEANUP_PENDING' };
      job.status = 'failed';
      throw Object.assign(new Error(job.error.error, { cause: error }), {
        code: 'CLEANUP_PENDING',
        status: 503,
        expose: true
      });
    }
  }
  async function cancelJob(job) {
    if (job.status === 'completed' || job.status === 'cancelled') return jobState(job);
    // Once the short commit starts, its actual outcome wins the cancel race.
    if (job.status === 'committing') {
      await job.operation;
      return jobState(job);
    }
    job.controller.abort();
    if (job.operation) await job.operation;
    if (job.status === 'completed') return jobState(job);
    await discardJob(job);
    if (job.status !== 'completed') {
      job.status = 'cancelled';
      job.progress = { stage: 'cancelled', label: '导入已取消' };
    }
    job.error = undefined;
    job.prepared = undefined;
    return jobState(job);
  }
  function startJob(input) {
    if (closing) fail('设置程序正在关闭，请重新打开后导入。', 503, 'SERVER_CLOSING');
    if (
      typeof input.id !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(input.id)
    )
      fail('场景上传编号无效，请重新选择素材。', 400, 'INVALID_UPLOAD_ID');
    if (
      input.project !== undefined &&
      (!input.project || typeof input.project !== 'object' || Array.isArray(input.project))
    )
      fail('project.json 必须包含一个有效的 JSON 对象。', 400, 'INVALID_PROJECT');
    if (sceneJobs.size >= 64)
      for (const [id, previous] of sceneJobs) {
        if (
          ['completed', 'cancelled', 'failed'].includes(previous.status) &&
          previous.error?.code !== 'CLEANUP_PENDING'
        )
          sceneJobs.delete(id);
        if (sceneJobs.size < 64) break;
      }
    if (sceneJobs.size >= 64)
      fail('未完成的回收任务过多，请关闭后重新打开设置页，并检查归集提示。', 429, 'CLEANUP_PENDING');
    if ([...sceneJobs.values()].some(job => job.uploadId === input.id && !['cancelled', 'failed'].includes(job.status)))
      fail('该素材已有导入任务。', 409, 'IMPORT_EXISTS');
    if ([...sceneJobs.values()].filter(job => !['completed', 'failed', 'cancelled'].includes(job.status)).length >= 2)
      fail('正在准备其它场景，请等待完成或取消后重试。', 429, 'SERVER_BUSY');
    const job = {
      id: randomUUID(),
      uploadId: input.id,
      controller: new AbortController(),
      status: 'preparing',
      progress: { stage: 'analysis', label: '正在分析场景兼容性' },
      touched: Date.now()
    };
    sceneJobs.set(job.id, job);
    job.operation = (async () => {
      try {
        const prepared = await library.prepareScene(input.id, {
          allowReuse: true,
          project: input.project,
          signal: job.controller.signal,
          onInteractions: report => {
            job.interactionReport = report;
          },
          onProgress: value => {
            job.progress = sceneProgress(value);
          }
        });
        if (prepared.reused) {
          // 已核验并回收临时上传，无需再次启动原版引擎、下载首帧或提交线稿。
          job.interactionReport = prepared.interactionReport ?? job.interactionReport;
          completeJob(job, prepared.item, await library.getState());
        } else if (job.controller.signal.aborted) {
          await discardJob(job);
          if (job.status !== 'completed') job.status = 'cancelled';
        } else {
          job.prepared = prepared;
          job.status = 'awaiting-cover';
        }
      } catch (error) {
        job.error = publicError(error);
        job.status = job.controller.signal.aborted ? 'cancelled' : 'failed';
        job.progress = { stage: job.status, label: job.status === 'cancelled' ? '导入已取消' : '导入失败，任务已结束' };
        try {
          await discardJob(job);
        } catch {}
        job.prepared = undefined;
      }
    })();
    return jobState(job);
  }
  async function commitJob(input) {
    const job = sceneJob(input.jobId);
    if (job.status === 'completed') return jobState(job);
    if (job.status === 'committing') {
      await job.operation;
      return jobState(job);
    }
    if (job.status !== 'awaiting-cover' || job.controller.signal.aborted)
      fail('此场景尚未准备好或已取消，请重新导入。', 409, 'IMPORT_NOT_READY');
    job.status = 'committing';
    job.progress = { stage: 'committing', label: '正在保存场景与增强线稿' };
    job.operation = (async () => {
      try {
        const item = await library.finishImport(job.uploadId, input.prepared);
        completeJob(job, item, await library.getState());
      } catch (error) {
        job.error = publicError(error);
        job.status = 'failed';
        job.progress = { stage: 'failed', label: '导入失败，任务已结束' };
        try {
          await discardJob(job);
        } catch {}
      }
    })();
    await job.operation;
    return jobState(job);
  }
  async function stopJobs() {
    closing = true;
    await Promise.allSettled(
      [...sceneJobs.values()].filter(job => !['completed', 'cancelled'].includes(job.status)).map(cancelJob)
    );
  }

  function expire() {
    for (const [id, job] of sceneJobs)
      if (Date.now() - job.touched > 600000) {
        if (['completed', 'failed', 'cancelled'].includes(job.status)) sceneJobs.delete(id);
        else cancelJob(job).catch(() => {});
      }
  }
  return {
    sceneJob,
    jobState,
    startJob,
    cancelJob,
    commitJob,
    stopJobs,
    ownsUpload(id) {
      for (const job of sceneJobs.values()) {
        if (job.uploadId === id && ['preparing', 'awaiting-cover', 'committing'].includes(job.status)) return true;
      }
      return false;
    },
    expire,
    get busy() {
      return [...sceneJobs.values()].some(job => ['preparing', 'awaiting-cover', 'committing'].includes(job.status));
    },
    get closing() {
      return closing;
    }
  };
}
