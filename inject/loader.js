// Injected after runtime-core.js. Expects window.__LH_PAYLOAD = { addons: [{ folder, files: { relPath: base64 } }] }
// The game stays gated until every local addon file is readable and the overlay is installed.
(function () {
  if (window.__lhAddonsInjected) return;
  window.__lhAddonsInjected = true;
  window.__lhPointerSuspended = true;

  const payload = window.__LH_PAYLOAD || { addons: [] };
  if (!payload.addons || !payload.addons.length) {
    window.__lhPointerSuspended = false;
    return;
  }
  if (location.protocol !== 'https:') return;

  const install = globalThis.LHInstallOverlay;
  const NativeWorker = window.Worker;
  const nativeFetch = globalThis.fetch.bind(globalThis);

  let open = false;
  let releaseGate;
  const gate = new Promise(function (resolve) { releaseGate = resolve; });
  function waitGate() {
    return open ? Promise.resolve() : gate;
  }

  const overlay = document.createElement('div');
  overlay.id = 'lh-addon-gate';
  overlay.textContent = 'Verifying addons…';
  overlay.setAttribute('style', [
    'position:fixed',
    'inset:0',
    'z-index:2147483647',
    'background:#12110e',
    'color:#f3efe6',
    'display:flex',
    'align-items:center',
    'justify-content:center',
    'font:16px/1.45 Segoe UI,sans-serif',
    'text-align:center',
    'padding:32px',
    'white-space:pre-wrap',
  ].join(';'));
  function mountOverlay() {
    const parent = document.body || document.documentElement;
    if (parent && !overlay.isConnected) parent.appendChild(overlay);
  }
  mountOverlay();
  document.addEventListener('DOMContentLoaded', mountOverlay);

  function report(status) {
    if (window.lhHost && typeof window.lhHost.addonStatus === 'function') {
      window.lhHost.addonStatus(status);
    }
  }

  function fail(message) {
    overlay.textContent = message;
    report({ ok: false, message: message });
  }

  function succeed(info) {
    open = true;
    releaseGate();
    window.__lhPointerSuspended = false;
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    report(info);
  }

  if (typeof install !== 'function') {
    fail('Addons did not load correctly.\nAddon overlay is missing.');
    return;
  }

  const realInstantiate = WebAssembly.instantiate.bind(WebAssembly);
  WebAssembly.instantiate = function () {
    const args = arguments;
    return waitGate().then(function () {
      return realInstantiate.apply(WebAssembly, args);
    });
  };
  if (typeof WebAssembly.instantiateStreaming === 'function') {
    const realStreaming = WebAssembly.instantiateStreaming.bind(WebAssembly);
    WebAssembly.instantiateStreaming = function () {
      const args = arguments;
      return waitGate().then(function () {
        return realStreaming.apply(WebAssembly, args);
      });
    };
  }

  let resolveReady;
  const ready = new Promise(function (resolve) { resolveReady = resolve; });

  window.Worker = class extends NativeWorker {
    constructor(url, options) {
      if (options && options.type === 'module') {
        super(url, options);
        return;
      }
      const original = new URL(String(url), location.href).href;
      const pthread = !!(options && options.name === 'em-pthread');
      const source = pthread
        ? "const queue=[];function boot(e){if(!e.data||!e.data.__lhBoot){queue.push(e);return}" +
          "removeEventListener('message',boot);(" + install.toString() + ")(e.data.files," +
          JSON.stringify(original) + ");importScripts(" + JSON.stringify(original) +
          ");const assign=assignWasmImports;assignWasmImports=function(){assign();const io=wasmImports.WebVfsStoreIo;wasmImports.WebVfsStoreIo=function(file,write,ptr,count,at){const got=io(file,write,ptr,count,at);if(file===1&&!write&&got>0){for(const [start,len,value]of e.data.spans){const lo=Math.max(start,at),hi=Math.min(start+len,at+got);if(hi>lo)HEAPU8.fill(value,ptr+lo-at,ptr+hi-at)}}return got}};for(const event of queue)dispatchEvent(new MessageEvent('message',{data:event.data}));}" +
          "addEventListener('message',boot);"
        : "const queue=[];function boot(e){if(!e.data||!e.data.__lhGo){queue.push(e);return}" +
          "removeEventListener('message',boot);importScripts(" + JSON.stringify(original) +
          ");for(const event of queue)dispatchEvent(new MessageEvent('message',{data:event.data}));}" +
          "addEventListener('message',boot);";
      super(URL.createObjectURL(new Blob([source], { type: 'application/javascript' })), options);
      const worker = this;
      waitGate().then(function () { return ready; }).then(function (data) {
        if (pthread) worker.postMessage({ __lhBoot: true, files: data.files, spans: data.spans });
        else worker.postMessage({ __lhGo: true });
      });
    }
  };

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  async function verify() {
    const files = {};
    const folders = payload.addons.map(function (addon) { return addon.folder; });
    let fileCount = 0;

    for (const addon of payload.addons) {
      const entries = Object.entries(addon.files || {});
      if (!entries.length) throw new Error(addon.folder + ': addon folder is empty.');
      let toc = '';
      for (const [rel, b64] of entries) {
        const bytes = base64ToBytes(b64);
        const virtual = 'Interface/AddOns/' + addon.folder + '/' + rel;
        files[virtual] = {
          size: bytes.length,
          url: URL.createObjectURL(new Blob([bytes])),
        };
        fileCount += 1;
        if (rel.toLowerCase() === (addon.folder + '.toc').toLowerCase()) {
          toc = new TextDecoder().decode(bytes);
        }
      }
      if (!toc.trim()) throw new Error(addon.folder + ': TOC is missing or empty.');
    }

    install(files, location.href);
    const blockFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = function (input, options) {
      const raw = input instanceof Request ? input.url : String(input);
      if (raw.startsWith('blob:')) return nativeFetch(input, options);
      return waitGate().then(function () {
        return blockFetch(input, options);
      });
    };

    for (const virtual of Object.keys(files)) {
      const checked = await nativeFetch(files[virtual].url);
      const readBack = await checked.arrayBuffer();
      if (readBack.byteLength !== files[virtual].size) {
        throw new Error(virtual + ': injected file size does not match.');
      }
    }

    try {
      const manifestRes = await nativeFetch('/game-manifest.txt', { signal: AbortSignal.timeout(8000) });
      if (manifestRes.ok) {
        const original = (await manifestRes.text()).toLowerCase();
        for (const folder of folders) {
          if (original.includes('interface/addons/' + folder.toLowerCase() + '/')) {
            throw new Error('Built-in addon folder conflict: ' + folder);
          }
        }
      }
    } catch (err) {
      if (err && err.message && err.message.indexOf('Built-in addon folder conflict:') === 0) throw err;
      console.warn('[LH] Manifest check skipped:', err);
    }

    const spans = [];
    try {
      const root = await navigator.storage.getDirectory();
      const text = await (await (await root.getFileHandle('blocks.idx')).getFile()).text();
      let offset = 0;
      for (const line of text.split('\n')) {
        const cols = line.split('\t');
        if (
          cols.length === 5 &&
          folders.some(function (folder) {
            return cols[4].toLowerCase().startsWith('interface/addons/' + folder.toLowerCase() + '/');
          })
        ) {
          const headerAt = line.indexOf('\t') + 1;
          spans.push([offset + headerAt, cols[1].length, 48]);
          const pathAt = line.lastIndexOf('\t') + 1;
          spans.push([offset + pathAt, 1, 35]);
        }
        offset += new TextEncoder().encode(line + '\n').length;
      }
    } catch (err) {
      if (!err || err.name !== 'NotFoundError') console.warn('[LH] blocks.idx mask skipped:', err);
    }

    console.log('[LH] Local addons verified:', folders.join(', '), '(' + fileCount + ' files)');
    return { files: files, spans: spans, folders: folders, fileCount: fileCount };
  }

  verify().then(function (data) {
    resolveReady(data);
    succeed({
      ok: true,
      message: 'Addons verified.',
      folders: data.folders,
      fileCount: data.fileCount,
    });
  }).catch(function (err) {
    const message = err && err.message ? err.message : String(err);
    console.error('[LH] Addon verification failed:', err);
    fail('Addons did not load correctly.\n' + message);
  });
})();
