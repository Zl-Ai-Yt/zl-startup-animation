// The page's channel to the original engine's scene: frame requests, the interactions'
// pointer and the soundtrack cue use the existing authenticated application connection.
// There is no additional HTTP server and no renderer-supplied filesystem path.
import { randomBytes } from 'node:crypto';

export function createSceneResourceBridge({ sessionId, nativeStream, nativeURL, nativeGraceMs = 3000 }) {
  if (typeof sessionId !== 'string' || !/^[a-f0-9-]{1,80}$/i.test(sessionId)) throw new Error('场景传输配置无效。');
  const binding = '__zlPreludeWindowsSceneAsset_' + sessionId.replace(/-/g, ''),
    requests = new Map();
  let client,
    contextId,
    bound = false,
    closed = false,
    current = null,
    serial = 0,
    attaching = null,
    connectionGeneration = 0;
  const contexts = new Map(),
    removeEvents = [];
  function cancelAll() {
    for (const request of requests.values()) request.cancelled = true;
    requests.clear();
  }
  const retiringNative = new Set();
  function retireNative(stream) {
    if (!stream) return;
    const task = stream.close().catch(() => {});
    retiringNative.add(task);
    task.finally(() => retiringNative.delete(task));
  }
  function descriptorOf(scope) {
    return {
      version: 1,
      binding,
      token: scope.token,
      sessionId,
      selectionId: scope.selectionId,
      revision: scope.revision,
      generation: scope.generation
    };
  }
  // The original engine's scene window, and the sound it plays, belong to the selection
  // rather than to one document. Signing out reloads ChatGPT's page, and the replacement
  // page asks for the same selection again. Closing the scene there and starting it
  // anew left the background still and silent for seconds. The running scene is kept
  // instead, under the same descriptor, so frames and sound go on across the reload.
  // A page that does not come back releases it after nativeGraceMs (pageLost).
  let parkTimer = null;
  function sameNativeScene(selection) {
    return (
      !!current?.native &&
      !!selection.scene?.nativeSource &&
      current.nativeSource === selection.scene.nativeSource &&
      current.selectionId === selection.selectionId &&
      current.revision === selection.revision
    );
  }
  function pageLost() {
    clearTimeout(parkTimer);
    parkTimer = null;
    const scope = current;
    if (closed || !scope?.native) return;
    parkTimer = setTimeout(() => {
      parkTimer = null;
      if (!closed && current === scope) scope.native.stop().catch(() => {});
    }, nativeGraceMs);
    parkTimer.unref?.();
  }
  function select(selection) {
    if (closed) return null;
    if (sameNativeScene(selection)) return descriptorOf(current);
    clearTimeout(parkTimer);
    parkTimer = null;
    retireNative(current?.native);
    cancelAll();
    serial++;
    if (!selection.scene) {
      current = null;
      return null;
    }
    // Every selected scene comes with the original package (media-library.mjs); without
    // one the page shows the poster and nothing travels here.
    const native = (selection.scene.nativeSource && nativeStream?.(selection)) || null;
    current = {
      native,
      nativeSource: native ? selection.scene.nativeSource : null,
      token: randomBytes(24).toString('hex'),
      selectionId: selection.selectionId,
      revision: selection.revision,
      generation: serial
    };
    return descriptorOf(current);
  }
  async function attach(nextClient) {
    if (closed || !current) return;
    // A page is back to read the kept scene.
    clearTimeout(parkTimer);
    parkTimer = null;
    if (client && client !== nextClient) {
      if (!client.closed || !client.targetId || client.targetId !== nextClient.targetId)
        throw new Error('场景资源通道不能跨应用窗口复用。');
      await detach();
    }
    client = nextClient;
    if (bound) return;
    if (attaching) return attaching;
    if (typeof client.on !== 'function') throw new Error('当前连接不支持场景画面传输。');
    if (!removeEvents.length) {
      removeEvents.push(
        client.on('Runtime.executionContextCreated', event => contexts.set(event.context.id, event.context))
      );
      removeEvents.push(
        client.on('Runtime.executionContextDestroyed', event => {
          contexts.delete(event.executionContextId);
          if (contextId === event.executionContextId) {
            bound = false;
            contextId = undefined;
            cancelAll();
          }
        })
      );
      removeEvents.push(
        client.on('Runtime.executionContextsCleared', () => {
          contexts.clear();
          bound = false;
          contextId = undefined;
          cancelAll();
        })
      );
      removeEvents.push(client.on('Runtime.bindingCalled', receive));
    }
    const connection = client,
      connectionTicket = connectionGeneration;
    const task = (async () => {
      await connection.call('Runtime.enable');
      if (closed || connectionTicket !== connectionGeneration) return;
      const tree = await connection.call('Page.getFrameTree');
      if (closed || connectionTicket !== connectionGeneration) return;
      const main = [...contexts.values()].find(
        context => context.auxData?.isDefault && context.auxData.frameId === tree.frameTree.frame.id
      );
      if (!main) throw new Error('无法确定背景所属的主窗口。');
      const attachingContext = main.id;
      contextId = attachingContext;
      await connection.call('Runtime.addBinding', { name: binding, executionContextId: attachingContext });
      if (closed || connectionTicket !== connectionGeneration || contextId !== attachingContext) {
        try {
          await connection.call('Runtime.removeBinding', { name: binding }, 1500);
        } catch {}
        return;
      }
      bound = true;
    })();
    attaching = task;
    try {
      await task;
    } finally {
      if (attaching === task) attaching = null;
    }
  }
  function receive(event) {
    if (
      closed ||
      event.name !== binding ||
      event.executionContextId !== contextId ||
      typeof event.payload !== 'string' ||
      event.payload.length > 2048
    )
      return;
    let data;
    try {
      data = JSON.parse(event.payload);
    } catch {
      return;
    }
    const scope = current;
    if (
      !scope ||
      data.version !== 1 ||
      data.token !== scope.token ||
      data.generation !== scope.generation ||
      !/^[-a-zA-Z0-9]{1,80}$/.test(data.requestId || '')
    )
      return;
    if (data.type === 'cancel') {
      const item = requests.get(data.requestId);
      if (item) item.cancelled = true;
      requests.delete(data.requestId);
      return;
    }
    if (!scope.native) return;
    if (data.type === 'native-cue') {
      scope.native.cue(data.enabled === true);
      return;
    }
    if (data.type === 'native-stop') {
      scope.reading = null;
      scope.native.stop().catch(() => {});
      return;
    }
    // The interactions' pointer on its own, as the page sees it: no reply, never queued behind
    // a frame request (which waits for the engine's next frame).
    if (data.type === 'native-pointer') {
      const p = data.pointer;
      if (
        p &&
        typeof p === 'object' &&
        (p.cancel === true || [p.u, p.v].every(n => Number.isFinite(n) && n >= 0 && n <= 1))
      )
        scope.native.pointer?.({
          u: p.u,
          v: p.v,
          active: p.active === true,
          click: p.click === true,
          ...(p.down === true && !p.click && !p.cancel ? { down: true } : {}),
          cancel: p.cancel === true
        });
      return;
    }
    if (data.type !== 'native-frame' || requests.size) return;
    const item = { id: data.requestId, scope, cancelled: false };
    requests.set(item.id, item);
    // The size the page shows the frame at (scene-timing.js sceneTransferSize).
    const output =
      Number.isInteger(data.outWidth) &&
      Number.isInteger(data.outHeight) &&
      data.outWidth >= 16 &&
      data.outHeight >= 16 &&
      data.outWidth <= data.width &&
      data.outHeight <= data.height
        ? { width: data.outWidth, height: data.outHeight }
        : null;
    if (
      output &&
      data.local === true &&
      Number.isInteger(data.fullWidth) &&
      Number.isInteger(data.fullHeight) &&
      data.fullWidth >= output.width &&
      data.fullWidth <= data.width &&
      data.fullHeight >= output.height &&
      data.fullHeight <= data.height &&
      (data.fullWidth === output.width || data.fullHeight === output.height) &&
      (data.fullWidth - output.width) % 2 === 0 &&
      (data.fullHeight - output.height) % 2 === 0
    ) {
      output.fullWidth = data.fullWidth;
      output.fullHeight = data.fullHeight;
    }
    // The request is done once its frame has been read. The page may ask for the next
    // frame as soon as this reply reaches it, before the reply's own round trip ends.
    const done = () => {
      if (requests.get(item.id) === item) requests.delete(item.id);
    };
    // Cancelling a page request releases the page immediately. The capture
    // process still owns its pending command; serialize its next actual read.
    const previous = scope.reading;
    const read = async () => {
      if (previous) await previous.catch(() => {});
      if (!valid(item)) return null;
      return scope.native.frame(data.width, data.height, data.local === true && !!nativeURL, data.pointer, output);
    };
    const reading = (scope.reading = read());
    reading
      .then(result => {
        done();
        if (!result) return;
        return reply(
          item,
          result.path ? { nativeURL: nativeURL(result.path) } : { nativeFrame: result.toString('base64') }
        );
      })
      .catch(e => {
        done();
        return reply(item, { error: { message: e.message } });
      })
      .catch(() => {})
      .finally(() => {
        done();
        if (scope.reading === reading) scope.reading = null;
      });
  }
  function valid(item) {
    return !closed && !item.cancelled && current === item.scope;
  }
  async function reply(item, part) {
    if (!valid(item)) return false;
    const packet = { version: 1, requestId: item.id, generation: item.scope.generation, sessionId, ...part };
    const result = await client.call(
      'Runtime.evaluate',
      {
        contextId,
        expression: `globalThis.__zlPreludeWindowsExtension?.receiveSceneAsset(${JSON.stringify(packet)})`,
        returnByValue: true
      },
      10000
    );
    return result.result?.value === true;
  }
  async function detach() {
    ++connectionGeneration;
    attaching = null;
    cancelAll();
    for (const remove of removeEvents) remove();
    removeEvents.length = 0;
    contexts.clear();
    const previous = client,
      wasBound = bound;
    bound = false;
    contextId = undefined;
    client = null;
    if (wasBound && !previous?.closed) {
      try {
        await previous.call('Runtime.removeBinding', { name: binding }, 1500);
      } catch {}
    }
  }
  async function close() {
    if (closed) return;
    closed = true;
    clearTimeout(parkTimer);
    parkTimer = null;
    retireNative(current?.native);
    await Promise.all([...retiringNative]);
    await detach();
    current = null;
  }
  return {
    select,
    attach,
    detach,
    pageLost,
    close,
    status: () => ({ pending: requests.size, bound, generation: serial })
  };
}

// Self-contained: serialized into the parent realm alongside the media host.
export function createSceneAssetLoader(owner, descriptor) {
  const pending = new Map();
  let disposed = false;
  function error(message, code = 'SCENE_RESOURCE_BLOCKED') {
    return Object.assign(new Error(message), { code });
  }
  function finish(id, cause, value) {
    const task = pending.get(id);
    if (!task) return;
    pending.delete(id);
    owner.clearTimeout(task.timer);
    task.signal?.removeEventListener('abort', task.abort);
    if (cause) task.reject(cause);
    else task.resolve(value);
  }
  function cancel(id, cause = error('场景加载已取消。', 'IMPORT_CANCELLED')) {
    try {
      owner[descriptor.binding]?.(
        JSON.stringify({
          version: 1,
          type: 'cancel',
          requestId: id,
          token: descriptor.token,
          generation: descriptor.generation
        })
      );
    } catch {}
    finish(id, cause);
  }
  function receive(packet) {
    if (
      disposed ||
      !descriptor ||
      packet?.sessionId !== descriptor.sessionId ||
      packet.generation !== descriptor.generation
    )
      return false;
    const task = pending.get(packet.requestId);
    if (!task) return false;
    if (packet.error) {
      finish(packet.requestId, error(packet.error.message, packet.error.code));
      return true;
    }
    if (task.native && task.local && typeof packet.nativeURL === 'string') {
      finish(packet.requestId, null, { url: packet.nativeURL });
      return true;
    }
    if (task.native && typeof packet.nativeFrame === 'string') {
      const raw = packet.nativeFrame;
      if (raw.length > Math.ceil((task.width * task.height * 4 + 65536) / 3) * 4) return false;
      try {
        // 没有原生解码接口时使用 atob。
        const typed = /** @type {Uint8ArrayConstructor & {fromBase64?:(s:string)=>Uint8Array}} */ (Uint8Array);
        const bytes =
          typeof typed.fromBase64 === 'function'
            ? typed.fromBase64(raw)
            : Uint8Array.from(owner.atob(raw), c => c.charCodeAt(0));
        finish(packet.requestId, null, new owner.Blob([bytes], { type: 'image/png' }));
      } catch (cause) {
        finish(packet.requestId, cause);
      }
      return true;
    }
    return false;
  }
  function dispose() {
    if (disposed) return;
    for (const id of [...pending.keys()]) cancel(id);
    disposed = true;
  }
  // output: { width, height } the frame is shown at (local frames are area-averaged to it).
  /**
   * @param {{width?:number,height?:number,local?:boolean,output?:{width:number,height:number,fullWidth?:number,fullHeight?:number},signal?:AbortSignal,pointer?:object,stop?:boolean,enabled?:boolean}} request
   */
  function nativeFrame({ width = 0, height = 0, stop = false, local = false, pointer, enabled, output, signal }) {
    if (disposed || !descriptor || typeof owner[descriptor.binding] !== 'function')
      return Promise.reject(error('原版播放连接不可用。'));
    const id = owner.crypto.randomUUID();
    const message = {
      version: 1,
      type: typeof enabled === 'boolean' ? 'native-cue' : stop ? 'native-stop' : 'native-frame',
      enabled,
      requestId: id,
      width,
      height,
      outWidth: output?.width,
      outHeight: output?.height,
      fullWidth: output?.fullWidth,
      fullHeight: output?.fullHeight,
      local,
      pointer,
      token: descriptor.token,
      generation: descriptor.generation
    };
    if (stop || typeof enabled === 'boolean') {
      owner[descriptor.binding](JSON.stringify(message));
      return Promise.resolve();
    }
    if (signal?.aborted) return Promise.reject(error('场景取帧已取消。', 'IMPORT_CANCELLED'));
    return new Promise((resolve, reject) => {
      const task = { native: true, width, height, local, resolve, reject, signal, abort: () => cancel(id) };
      task.timer = owner.setTimeout(() => cancel(id, error('原版壁纸首帧超时。')), 40000);
      pending.set(id, task);
      signal?.addEventListener('abort', task.abort, { once: true });
      try {
        owner[descriptor.binding](JSON.stringify(message));
      } catch (e) {
        finish(id, e);
      }
    });
  }
  // The interactions' pointer, sent as soon as the page has it (no reply). Frame requests
  // still carry it for pages that do not send it on its own.
  function nativePointer(pointer) {
    if (disposed || !descriptor || typeof owner[descriptor.binding] !== 'function' || !pointer) return false;
    try {
      owner[descriptor.binding](
        JSON.stringify({
          version: 1,
          type: 'native-pointer',
          requestId: owner.crypto.randomUUID(),
          pointer: {
            u: pointer.u,
            v: pointer.v,
            active: pointer.active === true,
            click: pointer.click === true,
            ...(pointer.down === true && !pointer.click && !pointer.cancel ? { down: true } : {}),
            cancel: pointer.cancel === true
          },
          token: descriptor.token,
          generation: descriptor.generation
        })
      );
      return true;
    } catch {
      return false;
    }
  }
  return { nativeFrame, nativePointer, receive, dispose };
}
