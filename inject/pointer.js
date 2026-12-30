// Runs in the page before site scripts. Pointer lock stays on for the
// whole fullscreen session. Outside fullscreen it stays on only while a
// mouse button is held, and the OS cursor is put back at the press point.
(function () {
  if (window.__lhPointerInstalled) return;
  window.__lhPointerInstalled = true;
  if (location.protocol !== 'https:') return;

  const buttonsDown = { 0: false, 1: false, 2: false };
  let anchor = null;
  let suppressUntil = 0;
  let swallowUntil = 0;
  let windowFullscreen = false;
  let fullscreenToken = 0;

  function anyDown() {
    return buttonsDown[0] || buttonsDown[1] || buttonsDown[2];
  }

  function armSwallow(ms) {
    const until = performance.now() + ms;
    if (until > swallowUntil) swallowUntil = until;
  }

  function requestLock() {
    if (document.pointerLockElement) return;
    const target = document.body || document.documentElement;
    if (!target || !target.requestPointerLock) return;
    if (anyDown()) armSwallow(40);
    try {
      const pending = target.requestPointerLock();
      if (pending && typeof pending.catch === 'function') pending.catch(function () {});
    } catch (err) {}
  }

  function exitLock() {
    if (document.pointerLockElement) document.exitPointerLock();
  }

  function restoreAnchor() {
    if (windowFullscreen) return;
    if (!anchor || !window.lhHost || typeof window.lhHost.restoreCursor !== 'function') return;
    window.lhHost.restoreCursor(anchor.x, anchor.y);
  }

  window.__lhSetWindowFullscreen = function (on) {
    windowFullscreen = !!on;
    fullscreenToken += 1;
    const token = fullscreenToken;
    if (!windowFullscreen) {
      if (!anyDown()) exitLock();
      return;
    }
    function attempt(delay) {
      setTimeout(function () {
        if (token !== fullscreenToken || !windowFullscreen) return;
        requestLock();
      }, delay);
    }
    requestLock();
    attempt(50);
    attempt(200);
    attempt(500);
  };

  window.addEventListener('pointerlockchange', function () {
    suppressUntil = performance.now() + 40;
    if (document.pointerLockElement) {
      if (anyDown()) armSwallow(40);
      return;
    }
    restoreAnchor();
    setTimeout(restoreAnchor, 60);
    if (windowFullscreen) {
      setTimeout(function () {
        if (windowFullscreen && !document.pointerLockElement) requestLock();
      }, 0);
    }
  }, true);

  window.addEventListener('pointerlockerror', function () {
    if (!windowFullscreen) return;
    setTimeout(function () {
      if (windowFullscreen && !document.pointerLockElement) requestLock();
    }, 100);
  }, true);

  window.addEventListener('mousemove', function (e) {
    if (performance.now() >= suppressUntil) return;
    e.stopImmediatePropagation();
    e.preventDefault();
  }, true);

  window.addEventListener('mousedown', function (e) {
    if (window.__lhPointerSuspended) return;
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    const first = !anyDown();
    buttonsDown[e.button] = true;
    if (first) anchor = { x: e.screenX, y: e.screenY };
    e.preventDefault();
    requestLock();
  }, true);

  // Entering pointer lock makes Chromium emit mouseup for every button
  // that was down. Drop that burst so a left+right chord stays held.
  window.addEventListener('mouseup', function (e) {
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    if (!buttonsDown[e.button]) return;
    if (performance.now() < swallowUntil) {
      e.stopImmediatePropagation();
      e.preventDefault();
      return;
    }
    buttonsDown[e.button] = false;
    if (!anyDown() && !windowFullscreen) exitLock();
  }, true);

  window.addEventListener('contextmenu', function (e) {
    e.preventDefault();
  }, true);

  window.addEventListener('blur', function () {
    if (windowFullscreen) return;
    buttonsDown[0] = false;
    buttonsDown[1] = false;
    buttonsDown[2] = false;
    exitLock();
  });

  if (window.__lockedBrowserGamepad) return;
  window.__lockedBrowserGamepad = true;

  let lastButtons = [];
  function pollGamepad() {
    const gamepads = navigator.getGamepads ? navigator.getGamepads() : [];
    for (const gp of gamepads) {
      if (!gp) continue;
      const buttons = gp.buttons.map(function (b) { return b.pressed; });
      if (buttons[0] && !lastButtons[0]) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F12', keyCode: 123, bubbles: true }));
      }
      if ((buttons[1] || buttons[9]) && !(lastButtons[1] || lastButtons[9])) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11', keyCode: 122, bubbles: true }));
      }
      lastButtons = buttons;
    }
    requestAnimationFrame(pollGamepad);
  }
  window.addEventListener('gamepadconnected', function () {
    console.log('Gamepad connected');
  });
  pollGamepad();
})();
