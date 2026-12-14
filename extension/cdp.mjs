import { appProfile } from './app-profile.mjs';

// The app's main window page (not its overlays, pop-ups or detached windows).
// One parameter on purpose: it is used as targets.find(pageTarget), which passes
// the array index as a second argument.
export function pageTarget(target) {
  return isPage(target, appProfile.page);
}

// Whether a DevTools target is the page an app-profile "page" section describes.
export function isPage(target, page) {
  try {
    const url = new URL(target.url),
      route = url.searchParams.get('initialRoute') || '/';
    return (
      target.type === 'page' &&
      url.protocol === page.protocol &&
      url.hostname === page.host &&
      url.pathname === page.path &&
      !(page.excludeRoutes && new RegExp(page.excludeRoutes, 'i').test(route))
    );
  } catch {
    return false;
  }
}
export function localSocket(value, port) {
  const url = new URL(value);
  if (
    url.protocol !== 'ws:' ||
    url.hostname !== '127.0.0.1' ||
    Number(url.port) !== port ||
    !url.pathname.startsWith('/devtools/page/') ||
    url.username ||
    url.password
  )
    throw new Error('拒绝非本机页面调试地址');
  return url.href;
}
export async function connect(url, Socket = WebSocket) {
  const socket = new Socket(url),
    pending = new Map(),
    closeHandlers = new Set(),
    eventHandlers = new Map();
  let serial = 0,
    closed = false;
  await new Promise((resolve, reject) => {
    let settled = false;
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeEventListener('open', opened);
      socket.removeEventListener('error', failed);
      socket.removeEventListener('close', ended);
      if (error) {
        try {
          socket.close();
        } catch {}
        reject(error);
      } else resolve();
    }
    const opened = () => finish(),
      failed = () => finish(new Error('调试连接失败')),
      ended = () => finish(new Error('调试连接已关闭'));
    const timer = setTimeout(() => finish(new Error('调试连接超时')), 5000);
    socket.addEventListener('open', opened, { once: true });
    socket.addEventListener('error', failed, { once: true });
    // A page can be replaced between discovery and connection. Retry promptly
    // instead of paying the entire handshake timeout for a closed target.
    socket.addEventListener('close', ended, { once: true });
  });
  socket.addEventListener('message', event => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }
    if (typeof data.method === 'string') {
      for (const fn of eventHandlers.get(data.method) || []) {
        try {
          fn(data.params || {});
        } catch {}
      }
      return;
    }
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    clearTimeout(request.timer);
    data.error ? request.reject(new Error(data.error.message)) : request.resolve(data.result);
  });
  function finishClose() {
    if (closed) return;
    closed = true;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('调试连接已关闭'));
    }
    pending.clear();
    for (const fn of [...closeHandlers]) {
      try {
        fn();
      } catch {}
    }
    closeHandlers.clear();
    eventHandlers.clear();
  }
  socket.addEventListener('close', finishClose);
  return {
    // Used only to reconnect this runtime to the same verified page target.
    targetId: new URL(url).href,
    get closed() {
      return closed;
    },
    call(method, params = {}, timeout = 10000) {
      return new Promise((resolve, reject) => {
        if (closed) {
          reject(new Error('调试连接已关闭'));
          return;
        }
        const id = ++serial,
          timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(method + ' 超时'));
          }, timeout);
        pending.set(id, { resolve, reject, timer });
        try {
          socket.send(JSON.stringify({ id, method, params }));
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error);
        }
      });
    },
    onClose(fn) {
      if (closed) queueMicrotask(fn);
      else closeHandlers.add(fn);
      return () => closeHandlers.delete(fn);
    },
    on(method, fn) {
      if (!eventHandlers.has(method)) eventHandlers.set(method, new Set());
      eventHandlers.get(method).add(fn);
      return () => eventHandlers.get(method)?.delete(fn);
    },
    close() {
      finishClose();
      socket.close();
    }
  };
}
