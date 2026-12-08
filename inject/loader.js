// Injected after runtime-core.js. Expects window.__LH_PAYLOAD = { addons: [{ folder, files: { relPath: base64 } }] }
(function () {
  if (window.__lhAddonsInjected) return;
  window.__lhAddonsInjected = true;

  const payload = window.__LH_PAYLOAD || { addons: [] };
  if (!payload.addons.length) return;

  const install = globalThis.LHInstallOverlay;
  const NativeWorker = Worker;

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  let resolveReady;
  const ready = new Promise((r) => (resolveReady = r));

  async function prepare() {
    const files = {};
    const folders = (payload.addons || []).map((a) => a.folder);

    for (const a of payload.addons || []) {
      for (const [rel, b64] of Object.entries(a.files)) {
        const bytes = base64ToBytes(b64);
        const virtual = "Interface/AddOns/" + a.folder + "/" + rel;
        files[virtual] = {
          size: bytes.length,
          url: URL.createObjectURL(new Blob([bytes])),
        };
      }
    }

    // Manifest conflict check
    try {
      const original = await (await fetch("/game-manifest.txt")).text();
      for (const folder of folders) {
        if (original.toLowerCase().includes("interface/addons/" + folder.toLowerCase() + "/")) {
          throw new Error("Built-in addon folder conflict: " + folder);
        }
      }
    } catch (e) {
      if (e.message && e.message.startsWith("Built-in")) throw e;
    }

    // blocks.idx masking spans
    const spans = [];
    try {
      const root = await navigator.storage.getDirectory();
      const text = await (await (await root.getFileHandle("blocks.idx")).getFile()).text();
      let offset = 0;
      for (const line of text.split("\n")) {
        const cols = line.split("\t");
        if (
          cols.length === 5 &&
          folders.some((f) =>
            cols[4].toLowerCase().startsWith("interface/addons/" + f.toLowerCase() + "/")
          )
        ) {
          const h = line.indexOf("\t") + 1;
          spans.push([offset + h, cols[1].length, 48]);
          const pathAt = line.lastIndexOf("\t") + 1;
          spans.push([offset + pathAt, 1, 35]);
        }
        offset += new TextEncoder().encode(line + "\n").length;
      }
    } catch (e) {
      if (e.name !== "NotFoundError") console.warn("[LH] blocks.idx mask skipped:", e);
    }

    install(files, location.href);
    console.log("[LH] Local addons prepared:", folders);
    return { files, spans };
  }

  // Worker patch
  window.Worker = class extends NativeWorker {
    constructor(url, options) {
      if (!options || options.name !== "em-pthread") {
        super(url, options);
        return;
      }
      const original = new URL(String(url), location.href).href;
      const source =
        "const queue=[];function boot(e){if(!e.data||!e.data.__lhBoot){queue.push(e);return}" +
        "removeEventListener('message',boot);(" + install.toString() + ")(e.data.files," +
        JSON.stringify(original) + ");importScripts(" + JSON.stringify(original) +
        ");const assign=assignWasmImports;assignWasmImports=function(){assign();const io=wasmImports.WebVfsStoreIo;wasmImports.WebVfsStoreIo=function(file,write,ptr,count,at){const got=io(file,write,ptr,count,at);if(file===1&&!write&&got>0){for(const [start,len,value]of e.data.spans){const lo=Math.max(start,at),hi=Math.min(start+len,at+got);if(hi>lo)HEAPU8.fill(value,ptr+lo-at,ptr+hi-at)}}return got}};for(const event of queue)dispatchEvent(new MessageEvent('message',{data:event.data}));}" +
        "addEventListener('message',boot);";

      super(URL.createObjectURL(new Blob([source], { type: "application/javascript" })), options);
      ready.then((data) => this.postMessage({ __lhBoot: true, ...data }));
    }
  };

  prepare()
    .then(resolveReady)
    .catch((err) => {
      console.error("[LH] Addon prepare failed:", err);
      resolveReady({ files: {}, spans: [] });
    });
})();
