const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const SNOOZE_MS = 14 * 24 * 60 * 60 * 1000;
const RELEASES_URL = 'https://api.github.com/repos/Weavin-boy/LH-Kiosk-Browser/releases/latest';
const ASSET_NAME = 'LH-Kiosk-Portable.zip';

function parseVersion(value) {
  const match = String(value || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isNewer(remote, local) {
  const next = parseVersion(remote);
  const current = parseVersion(local);
  if (!next || !current) return false;
  for (let i = 0; i < 3; i++) {
    if (next[i] > current[i]) return true;
    if (next[i] < current[i]) return false;
  }
  return false;
}

function shouldCheck(state, now, enabled) {
  if (enabled === false) return false;
  const saved = state || {};
  const remindAfter = Number(saved.remindAfter) || 0;
  const lastCheck = Number(saved.lastCheck) || 0;
  if (now < remindAfter) return false;
  if (now - lastCheck < WEEK_MS) return false;
  return true;
}

function extractSha256(body) {
  const text = String(body || '');
  const label = text.search(/SHA-?256/i);
  if (label < 0) return null;
  const match = text.slice(label).match(/([a-fA-F0-9]{64})/);
  return match ? match[1].toLowerCase() : null;
}

function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return {};
  }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state));
}

function allowedDownloadHost(hostname) {
  return (
    hostname === 'github.com' ||
    hostname === 'objects.githubusercontent.com' ||
    hostname === 'release-assets.githubusercontent.com' ||
    hostname === 'github-releases.githubusercontent.com'
  );
}

function requestBuffer(url, redirects, headers) {
  return new Promise(function (resolve, reject) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      reject(err);
      return;
    }
    if (parsed.protocol !== 'https:' || !allowedDownloadHost(parsed.hostname)) {
      reject(new Error('Refused download host: ' + parsed.hostname));
      return;
    }
    const req = https.get(url, { headers: headers, timeout: 30000 }, function (res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects >= 5) {
          reject(new Error('Too many redirects'));
          return;
        }
        const next = new URL(res.headers.location, url);
        resolve(requestBuffer(next.href, redirects + 1, headers));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error('Request failed with status ' + res.statusCode));
        return;
      }
      const chunks = [];
      res.on('data', function (chunk) { chunks.push(chunk); });
      res.on('end', function () { resolve(Buffer.concat(chunks)); });
    });
    req.on('error', reject);
    req.on('timeout', function () {
      req.destroy();
      reject(new Error('Request timed out'));
    });
  });
}

function downloadFile(url, dest, redirects) {
  return new Promise(function (resolve, reject) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      reject(err);
      return;
    }
    if (parsed.protocol !== 'https:' || !allowedDownloadHost(parsed.hostname)) {
      reject(new Error('Refused download host: ' + parsed.hostname));
      return;
    }
    const req = https.get(url, {
      headers: {
        'User-Agent': 'LH-Kiosk-Browser',
        Accept: 'application/octet-stream',
      },
      timeout: 120000,
    }, function (res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects >= 5) {
          reject(new Error('Too many redirects'));
          return;
        }
        const next = new URL(res.headers.location, url);
        resolve(downloadFile(next.href, dest, redirects + 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error('Download failed with status ' + res.statusCode));
        return;
      }
      const hash = crypto.createHash('sha256');
      const file = fs.createWriteStream(dest);
      res.on('data', function (chunk) { hash.update(chunk); });
      res.pipe(file);
      file.on('finish', function () {
        file.close(function () { resolve(hash.digest('hex')); });
      });
      file.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', function () {
      req.destroy();
      reject(new Error('Download timed out'));
    });
  });
}

function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function launchUpdate(stageDir, appDir, exeName) {
  const scriptPath = path.join(stageDir, 'apply-update.ps1');
  const sourceDir = path.join(stageDir, 'LH-Kiosk');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Wait-Process -Id ' + process.pid + ' -ErrorAction SilentlyContinue',
    'Start-Sleep -Seconds 1',
    '$src = ' + psQuote(sourceDir),
    '$dest = ' + psQuote(appDir),
    '& robocopy $src $dest /E /XD addons data screenshots /XF config.json /R:5 /W:1 | Out-Null',
    'if ($LASTEXITCODE -ge 8) { exit $LASTEXITCODE }',
    'Start-Process -FilePath ' + psQuote(path.join(appDir, exeName)),
    'Start-Sleep -Seconds 2',
    'Remove-Item -LiteralPath ' + psQuote(stageDir) + ' -Recurse -Force -ErrorAction SilentlyContinue',
  ].join('\r\n');
  fs.writeFileSync(scriptPath, script, 'utf8');
  const child = spawn('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', scriptPath,
  ], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

async function runUpdateCheck(options) {
  const enabled = options.enabled !== false;
  const now = Date.now();
  const state = readState(options.stateFile);
  if (!shouldCheck(state, now, enabled)) {
    console.log('[LH] Update check skipped');
    return;
  }
  if (!options.packaged || process.platform !== 'win32') {
    console.log('[LH] Update check skipped outside the Windows portable build');
    return;
  }

  const { dialog, app } = require('electron');
  let release;
  try {
    const body = await requestBuffer(RELEASES_URL, 0, {
      'User-Agent': 'LH-Kiosk-Browser',
      Accept: 'application/vnd.github+json',
    });
    release = JSON.parse(body.toString('utf8'));
  } catch (err) {
    console.error('[LH] Update check failed:', err);
    return;
  }

  state.lastCheck = now;
  writeState(options.stateFile, state);

  if (!release || release.draft || release.prerelease) return;
  const remote = release.tag_name || '';
  if (!isNewer(remote, options.currentVersion)) {
    console.log('[LH] No newer stable release. Current', options.currentVersion, 'latest', remote);
    return;
  }

  const choice = await dialog.showMessageBox(options.window || undefined, {
    type: 'info',
    buttons: ['Yes', 'No'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
    title: 'LH-Kiosk-Browser',
    message: 'New Version Available, Download now?',
    detail: 'Installed version ' + options.currentVersion + '\nAvailable version ' + remote,
  });

  if (choice.response !== 0) {
    state.remindAfter = now + SNOOZE_MS;
    writeState(options.stateFile, state);
    console.log('[LH] Update snoozed for 14 days');
    return;
  }

  const asset = (release.assets || []).find(function (item) { return item.name === ASSET_NAME; });
  if (!asset || !asset.browser_download_url) {
    await dialog.showMessageBox(options.window || undefined, {
      type: 'error',
      title: 'LH-Kiosk-Browser',
      message: 'The update could not be downloaded.',
      detail: 'The latest release does not include ' + ASSET_NAME + '.',
    });
    return;
  }

  const stageDir = path.join(os.tmpdir(), 'lh-kiosk-update-' + remote.replace(/[^0-9A-Za-z._-]/g, ''));
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  const zipPath = path.join(stageDir, ASSET_NAME);
  const previousTitle = options.window ? options.window.getTitle() : '';
  if (options.window) options.window.setTitle('Downloading update…');

  try {
    const hash = await downloadFile(asset.browser_download_url, zipPath, 0);
    const expected = extractSha256(release.body);
    if (expected && hash !== expected) {
      throw new Error('Downloaded file did not match the published SHA-256.');
    }
    await new Promise(function (resolve, reject) {
      const child = spawn('powershell.exe', [
        '-NoProfile',
        '-Command',
        'Expand-Archive -LiteralPath ' + psQuote(zipPath) + ' -DestinationPath ' + psQuote(stageDir) + ' -Force',
      ], { windowsHide: true });
      let stderr = '';
      child.stderr.on('data', function (chunk) { stderr += chunk.toString(); });
      child.on('error', reject);
      child.on('exit', function (code) {
        if (code === 0) resolve();
        else reject(new Error(stderr.trim() || ('Expand-Archive failed with code ' + code)));
      });
    });
    const unpackedExe = path.join(stageDir, 'LH-Kiosk', options.exeName);
    if (!fs.existsSync(unpackedExe)) {
      throw new Error('The update archive does not contain LH-Kiosk\\' + options.exeName + '.');
    }
    launchUpdate(stageDir, options.appDir, options.exeName);
    app.exit(0);
  } catch (err) {
    console.error('[LH] Update apply failed:', err);
    if (options.window && previousTitle) options.window.setTitle(previousTitle);
    fs.rmSync(stageDir, { recursive: true, force: true });
    await dialog.showMessageBox(options.window || undefined, {
      type: 'error',
      title: 'LH-Kiosk-Browser',
      message: 'The update could not be downloaded.',
      detail: err && err.message ? err.message : String(err),
    });
  }
}

module.exports = {
  WEEK_MS,
  SNOOZE_MS,
  parseVersion,
  isNewer,
  shouldCheck,
  extractSha256,
  readState,
  writeState,
  runUpdateCheck,
};
