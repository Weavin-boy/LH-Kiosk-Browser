// Sandboxed preload. Injects into the page before site scripts.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lhHost', {
  restoreCursor(x, y) {
    ipcRenderer.send('lh-restore-cursor', { x: x, y: y });
  },
  addonStatus(status) {
    ipcRenderer.send('lh-addon-status', status);
  },
});

function inTopFrame() {
  try {
    return window.top === window;
  } catch (err) {
    return false;
  }
}

function injectPageScript(code) {
  if (!code) return;
  const insert = function () {
    const parent = document.documentElement || document.head;
    if (!parent) return false;
    const el = document.createElement('script');
    el.textContent = code;
    parent.appendChild(el);
    el.remove();
    return true;
  };
  if (insert()) return;
  const observer = new MutationObserver(function () {
    if (insert()) observer.disconnect();
  });
  observer.observe(document, { childList: true, subtree: true });
}

if (inTopFrame()) {
  let script = '';
  try {
    script = ipcRenderer.sendSync('lh-get-injection') || '';
  } catch (err) {
    console.error('[LH preload] injection request failed', err);
  }
  try {
    injectPageScript(script);
  } catch (err) {
    console.error('[LH preload] injection failed', err);
  }
}
