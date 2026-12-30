// Runs in the page before site scripts. Holds the OS cursor at the
// press point for the whole time a mouse button is down, and drops the
// warp events Chromium emits when pointer lock turns on or off.
(function () {
  if (window.__lhPointerInstalled) return;
  window.__lhPointerInstalled = true;
  if (location.protocol !== 'https:') return;

  const buttonsDown = { 0: false, 1: false, 2: false };
  let anchor = null;
  let suppressUntil = 0;
  let lockedAt = 0;
  let swallowedRelease = false;

  function anyDown() {
    return buttonsDown[0] || buttonsDown[1] || buttonsDown[2];
  }

  function requestLock() {
    if (document.pointerLockElement) return;
    const target = document.body || document.documentElement;
    if (!target || !target.requestPointerLock) return;
    let pending = null;
    try {
      pending = target.requestPointerLock({ unadjustedMovement: true });
    } catch (err) {
      pending = null;
    }
    if (pending && typeof pending.catch === 'function') {
      pending.catch(function () {
        target.requestPointerLock().catch(function () {});
      });
    } else {
      try {
        target.requestPointerLock();
      } catch (err) {}
    }
  }

  function exitLock() {
    if (document.pointerLockElement) document.exitPointerLock();
  }

  function restoreAnchor() {
    if (!anchor || !window.lhHost || typeof window.lhHost.restoreCursor !== 'function') return;
    window.lhHost.restoreCursor(anchor.x, anchor.y);
  }

  window.__lhReleasePointerLock = function () {
    if (!anyDown()) exitLock();
  };

  window.addEventListener('pointerlockchange', function () {
    suppressUntil = performance.now() + 40;
    if (document.pointerLockElement) {
      lockedAt = performance.now();
      swallowedRelease = false;
      return;
    }
    restoreAnchor();
    setTimeout(restoreAnchor, 60);
  }, true);

  window.addEventListener('mousemove', function (e) {
    if (performance.now() >= suppressUntil) return;
    e.stopImmediatePropagation();
    e.preventDefault();
  }, true);

  window.addEventListener('pointerdown', function (e) {
    if (window.__lhPointerSuspended) return;
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    if (e.target && e.target.setPointerCapture) {
      try {
        e.target.setPointerCapture(e.pointerId);
      } catch (err) {}
    }
  }, true);

  window.addEventListener('mousedown', function (e) {
    if (window.__lhPointerSuspended) return;
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    const first = !anyDown();
    buttonsDown[e.button] = true;
    if (first) anchor = { x: e.screenX, y: e.screenY };
    setTimeout(function () {
      if (anyDown()) requestLock();
    }, 0);
  }, true);

  // Chromium can emit a mouseup while it engages pointer lock, before the
  // physical button is released. Swallow that single event.
  window.addEventListener('mouseup', function (e) {
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    const synthetic = document.pointerLockElement
      && !swallowedRelease
      && performance.now() - lockedAt < 30;
    if (synthetic) {
      swallowedRelease = true;
      e.stopImmediatePropagation();
      e.preventDefault();
      return;
    }
    buttonsDown[e.button] = false;
    if (!anyDown()) exitLock();
  }, true);

  window.addEventListener('contextmenu', function (e) {
    e.preventDefault();
  }, true);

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
