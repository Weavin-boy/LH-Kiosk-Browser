const { app, BrowserWindow, Notification, nativeImage, session, ipcMain, dialog, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const https = require('https');
const { runUpdateCheck } = require('./updater');

if (app.isPackaged) {
  const portableDir = path.dirname(process.execPath);
  const dataDir = path.join(portableDir, 'data');
  try {
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    app.setPath('userData', dataDir);
    app.setPath('sessionData', path.join(dataDir, 'session'));
    app.setPath('logs', path.join(dataDir, 'logs'));
    app.setPath('crashDumps', path.join(dataDir, 'crashDumps'));
  } catch (e) {
    console.error('Could not set portable data paths:', e);
  }
}

let mainWindow;
let lockedUrl = 'https://lasthavens.com/play';
let windowTitle = 'Lasthavens';
let allowExternalNavigation = false;
let checkForUpdates = true;
let addonsDir;
let injectionScript = null;
let setCursorPos = null;
let updatesScheduled = false;

function getAddonsDir() {
  if (app.isPackaged) {
    return path.join(path.dirname(process.execPath), 'addons');
  }
  return path.join(__dirname, 'addons');
}

function ensureAddonsDir() {
  addonsDir = getAddonsDir();
  if (!fs.existsSync(addonsDir)) {
    fs.mkdirSync(addonsDir, { recursive: true });
  }
  return addonsDir;
}

function scanAddons() {
  const dir = ensureAddonsDir();
  const addons = [];
  if (!fs.existsSync(dir)) return addons;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const folder = entry.name;
    const folderPath = path.join(dir, folder);
    const tocPath = path.join(folderPath, folder + '.toc');
    if (!fs.existsSync(tocPath)) continue;

    const files = {};
    function walk(current, relative = '') {
      const items = fs.readdirSync(current, { withFileTypes: true });
      for (const item of items) {
        const rel = relative ? relative + '/' + item.name : item.name;
        const full = path.join(current, item.name);
        if (item.isDirectory()) {
          walk(full, rel);
        } else {
          const buf = fs.readFileSync(full);
          files[rel] = buf.toString('base64');
        }
      }
    }
    walk(folderPath);

    addons.push({ folder, files });
  }
  console.log(`Found ${addons.length} local addon(s) in ${dir}`);
  return addons;
}

function buildInjectionScript(addons) {
  const injectDir = path.join(__dirname, 'inject');
  const pointer = fs.readFileSync(path.join(injectDir, 'pointer.js'), 'utf8');
  if (!addons.length) return pointer;
  const runtimeCore = fs.readFileSync(path.join(injectDir, 'runtime-core.js'), 'utf8');
  const loader = fs.readFileSync(path.join(injectDir, 'loader.js'), 'utf8');
  return pointer + '\nwindow.__LH_PAYLOAD = ' + JSON.stringify({ addons }) + ';\n' + runtimeCore + '\n' + loader;
}

function validateAddons(addons) {
  const errors = [];
  for (const addon of addons) {
    const tocName = addon.folder + '.toc';
    const tocKey = Object.keys(addon.files).find(function (key) {
      return key.toLowerCase() === tocName.toLowerCase();
    });
    if (!tocKey) {
      errors.push(addon.folder + ': missing ' + tocName);
      continue;
    }
    const text = Buffer.from(addon.files[tocKey], 'base64').toString('utf8');
    if (!text.trim()) errors.push(addon.folder + ': TOC is empty');
  }
  return errors;
}

function errorPage(lines) {
  const body = lines.map(function (line) {
    return String(line)
      .replace(/&/g, '&' + 'amp;')
      .replace(/</g, '&' + 'lt;')
      .replace(/>/g, '&' + 'gt;');
  }).join('<br>');
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(
    '<!DOCTYPE html><html><body style="margin:0;background:#12110e;color:#f3efe6;font:16px/1.45 Segoe UI,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center;padding:32px">' +
    '<div><strong>Addons did not load correctly.</strong><p>' + body + '</p></div></body></html>'
  );
}

function loadCursorControl() {
  if (process.platform !== 'win32') return;
  try {
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    setCursorPos = user32.func('bool __stdcall SetCursorPos(int x, int y)');
  } catch (err) {
    console.error('Cursor position restore is unavailable:', err.message);
  }
}

function restoreCursor(dipX, dipY) {
  if (!setCursorPos) return;
  if (!Number.isFinite(dipX) || !Number.isFinite(dipY)) return;
  if (dipX < -20000 || dipX > 20000 || dipY < -20000 || dipY > 20000) return;
  const point = screen.dipToScreenPoint({ x: Math.round(dipX), y: Math.round(dipY) });
  try {
    setCursorPos(point.x, point.y);
  } catch (err) {
    console.error('SetCursorPos failed:', err.message);
  }
}

function scheduleUpdates() {
  if (updatesScheduled || !mainWindow) return;
  updatesScheduled = true;
  runUpdateCheck({
    enabled: checkForUpdates,
    packaged: app.isPackaged,
    currentVersion: app.getVersion(),
    stateFile: path.join(app.getPath('userData'), 'update-state.json'),
    window: mainWindow,
    appDir: path.dirname(process.execPath),
    exeName: 'LH-Kiosk-Browser.exe',
  }).catch(function (err) {
    console.error('[LH] Update check failed:', err);
  });
}

function waitForAddonStatus(timeoutMs) {
  return new Promise(function (resolve) {
    let settled = false;
    function finish(status) {
      if (settled) return;
      settled = true;
      ipcMain.removeListener('lh-addon-status', onStatus);
      resolve(status);
    }
    function onStatus(event, status) {
      if (!mainWindow || event.sender !== mainWindow.webContents) return;
      finish(status && typeof status === 'object' ? status : { ok: false, message: 'Addon verification returned no status.' });
    }
    ipcMain.on('lh-addon-status', onStatus);
    setTimeout(function () {
      finish({ ok: false, message: 'Addon verification timed out.' });
    }, timeoutMs);
  });
}

function isValidHttpsUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:';
  } catch {
    return false;
  }
}

function getRootDomain(hostname) {
  const parts = hostname.toLowerCase().split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');

  const multiPartTlds = new Set([
    'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
    'com.au', 'net.au', 'org.au',
    'co.jp', 'ne.jp', 'or.jp',
    'com.br', 'net.br', 'org.br',
    'co.nz', 'org.nz',
    'com.mx', 'org.mx',
    'co.za', 'org.za',
    'com.ar', 'org.ar',
    'co.in', 'net.in',
  ]);

  const lastTwo = parts.slice(-2).join('.');
  if (multiPartTlds.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

function isAllowedUrl(url) {
  if (allowExternalNavigation) return true;
  try {
    const target = new URL(url);
    const locked = new URL(lockedUrl);
    if (target.protocol !== 'https:') return false;
    return getRootDomain(target.hostname) === getRootDomain(locked.hostname);
  } catch {
    return false;
  }
}

function loadConfig() {
  try {
    let configPath;
    if (app.isPackaged) {
      configPath = path.join(path.dirname(process.execPath), 'config.json');
    } else {
      configPath = path.join(__dirname, 'config.json');
    }

    if (fs.existsSync(configPath)) {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const candidate = config.url || lockedUrl;
      if (isValidHttpsUrl(candidate)) {
        lockedUrl = candidate;
      } else {
        console.error('config.json url must be a valid https:// URL, using default');
      }
      windowTitle = config.title || windowTitle;
      allowExternalNavigation = config.allowExternalNavigation === true;
      if (config.checkForUpdates === false) checkForUpdates = false;
      console.log('Loaded config from', configPath, { lockedUrl, windowTitle, allowExternalNavigation, checkForUpdates });
    } else {
      console.log('No config.json found at', configPath, '- using defaults');
    }
  } catch (err) {
    console.error('Failed to load config.json, using defaults:', err.message);
  }
}

function downloadFavicon(url) {
  return new Promise((resolve) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:') {
        return resolve(null);
      }
    } catch {
      return resolve(null);
    }

    const req = https.get(url, { timeout: 5000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolve(null);
      }
      const chunks = [];
      let size = 0;
      const maxBytes = 1024 * 1024;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          req.destroy();
          return resolve(null);
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const img = nativeImage.createFromBuffer(Buffer.concat(chunks));
          resolve(img.isEmpty() ? null : img);
        } catch {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

async function takeScreenshot() {
  if (!mainWindow) return;
  try {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();

    await new Promise((r) => setTimeout(r, 150));

    const image = await mainWindow.webContents.capturePage();
    if (image.isEmpty()) {
      throw new Error('Captured image is empty');
    }

    let screenshotsDir;
    if (app.isPackaged) {
      screenshotsDir = path.join(path.dirname(process.execPath), 'screenshots');
    } else {
      screenshotsDir = path.join(__dirname, 'screenshots');
    }
    if (!fs.existsSync(screenshotsDir)) {
      fs.mkdirSync(screenshotsDir, { recursive: true });
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `screenshot-${timestamp}.png`;
    const filePath = path.join(screenshotsDir, filename);

    fs.writeFileSync(filePath, image.toPNG());
    console.log('Screenshot saved to', filePath);

    if (Notification.isSupported()) {
      new Notification({
        title: 'Screenshot saved',
        body: `Saved to:\n${filePath}`,
      }).show();
    }
  } catch (err) {
    console.error('Screenshot failed:', err);
    if (Notification.isSupported()) {
      new Notification({
        title: 'Screenshot failed',
        body: err.message || String(err),
      }).show();
    }
  }
}

function createWindow() {
  const addons = scanAddons();
  const problems = validateAddons(addons);
  injectionScript = buildInjectionScript(addons);

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    title: windowTitle,
    autoHideMenuBar: true,
    menuBarVisible: false,
    frame: true,
    titleBarStyle: 'default',
    closable: true,
    minimizable: true,
    maximizable: true,
    webPreferences: {
      preload: path.join(__dirname, 'inject', 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      devTools: false,
      enableBlinkFeatures: 'Gamepad',
    },
  });

  mainWindow.setMenu(null);

  // The loaded page (Lasthavens / many game sites) often registers a
  // beforeunload handler that cancels the close. Electron honors that by
  // default, which makes the native title-bar X button do nothing.
  // Ignore any such attempt so the window can always be closed.
  mainWindow.webContents.on('will-prevent-unload', (event) => {
    event.preventDefault();
  });

  // Extra safety: if anything still tries to cancel the close, force it.
  mainWindow.on('close', (event) => {
    event.preventDefault();
    mainWindow.destroy();
  });

  // Preload asks for the injection script synchronously, before site scripts run.
  ipcMain.removeAllListeners('lh-get-injection');
  ipcMain.on('lh-get-injection', function (event) {
    event.returnValue = injectionScript || '';
  });
  ipcMain.removeAllListeners('lh-restore-cursor');
  ipcMain.on('lh-restore-cursor', function (event, pos) {
    if (!mainWindow || event.sender !== mainWindow.webContents || !pos) return;
    restoreCursor(Number(pos.x), Number(pos.y));
  });

  mainWindow.webContents.on('page-favicon-updated', async (event, favicons) => {
    if (favicons && favicons.length > 0) {
      const icon = await downloadFavicon(favicons[0]);
      if (icon) {
        mainWindow.setIcon(icon);
        console.log('Set window icon from favicon');
      }
    }
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedUrl(url)) {
      event.preventDefault();
      console.log('Blocked navigation to:', url);
    }
  });

  mainWindow.webContents.on('will-redirect', (event, url) => {
    if (!isAllowedUrl(url)) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.on('will-frame-navigate', (event, url) => {
    if (!isAllowedUrl(url)) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(() => {
    return { action: 'deny' };
  });

  mainWindow.webContents.on('context-menu', (event) => {
    event.preventDefault();
  });

  mainWindow.webContents.on('before-input-event', (event, input) => {
    const { key, control, alt, meta, shift } = input;

    if (key === 'F11') {
      event.preventDefault();
      if (mainWindow) {
        mainWindow.setFullScreen(!mainWindow.isFullScreen());
      }
      return;
    }

    if (key === 'F12') {
      event.preventDefault();
      takeScreenshot();
      return;
    }

    if (key === 'F1' || key === 'F3') {
      return;
    }

    if (control || meta || alt || shift) {
      return;
    }

    const blocked =
      key === 'F5' ||
      key === 'F6' ||
      key === 'F7' ||
      key === 'F8' ||
      key === 'F9' ||
      key === 'F10';

    if (blocked) {
      event.preventDefault();
    }
  });

  if (problems.length) {
    console.error('[LH] Addon validation failed:', problems);
    mainWindow.loadURL(errorPage(problems));
  } else {
    // Electron fullscreen does not set document.fullscreenElement. Ask the
    // page to take pointer lock and hold it until fullscreen ends, so the
    // cursor stays on this window on a dual-monitor desktop.
    mainWindow.on('enter-full-screen', function () {
      if (!mainWindow || !mainWindow.webContents) return;
      mainWindow.webContents.executeJavaScript(
        'window.__lhSetWindowFullscreen && window.__lhSetWindowFullscreen(true)'
      ).catch(function (err) {
        console.error('Failed to lock the pointer on fullscreen:', err);
      });
    });

    mainWindow.on('leave-full-screen', function () {
      if (!mainWindow || !mainWindow.webContents) return;
      mainWindow.webContents.executeJavaScript(
        'window.__lhSetWindowFullscreen && window.__lhSetWindowFullscreen(false)'
      ).catch(function (err) {
        console.error('Failed to release the pointer on leave fullscreen:', err);
      });
    });

    const addonStatus = addons.length ? waitForAddonStatus(20000) : null;
    mainWindow.loadURL(lockedUrl);

    if (!addonStatus) {
      mainWindow.webContents.once('did-finish-load', scheduleUpdates);
    } else {
      addonStatus.then(function (status) {
        if (!mainWindow) return;
        if (!status || status.ok !== true) {
          const detail = status && status.message ? status.message : 'Addon verification failed.';
          console.error('[LH]', detail);
          dialog.showMessageBox(mainWindow, {
            type: 'error',
            title: 'LH-Kiosk-Browser',
            message: 'Addons did not load correctly.',
            detail: detail,
          }).catch(function () {});
          return;
        }
        console.log('[LH] Addons ready:', status.folders, status.fileCount);
        scheduleUpdates();
      });
    }
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  loadConfig();
  ensureAddonsDir();
  loadCursorControl();

  const allowedPermissions = new Set([
    'clipboard-sanitized-write',
    'pointerLock',
    'keyboardLock',
  ]);

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const requestingUrl = details && details.requestingUrl;
    const ok = allowedPermissions.has(permission) && isAllowedUrl(requestingUrl);
    callback(ok);
  });

  session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    return allowedPermissions.has(permission) && isAllowedUrl(requestingOrigin);
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
