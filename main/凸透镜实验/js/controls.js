/* ============================================================
   输入与相机：指针锁定视角、WASD 移动、1/2/3 选器件、Q/E 沿导轨移动
   ============================================================ */
window.LSCTRL = (function () {
  'use strict';

  const CFG = window.LSCFG || {};
  const CAM_SPEEDS = Array.isArray(CFG.camSpeed) ? CFG.camSpeed : [0.25, 0.55, 1.1];
  const LOOK_BASE = CFG.lookSens != null ? CFG.lookSens : 0.0017;    // 见 js/config.js
  let camLevel = 1;                                                  // 相机速度档 0/1/2
  const LOOK_MIN = 0.4, LOOK_MAX = 3;
  const EYE = [0.06, 0.28, 0.46];
  const TGT = [0.00, 0.130, 0.00];

  const d0 = [TGT[0]-EYE[0], TGT[1]-EYE[1], TGT[2]-EYE[2]];
  const cam = {
    pos: EYE.slice(),
    yaw: Math.atan2(d0[0], -d0[2]),
    pitch: Math.asin(d0[1] / Math.hypot(d0[0], d0[1], d0[2]))
  };

  const keys = new Set();
  let lookDirty = false;
  let lookScale = 1;
  let skipMove = false;      // 刚锁定指针的那一帧会带一个大位移，丢掉
  let hooks = { onSelect: null, onActivity: null, onFineToggle: null,
                onMenuOpen: null, onMenuClose: null, onMenuToggle: null, isMenuOpen: null };
  let wasLocked = false;
  let started = false;      // 点过一次画面后才允许用键盘移动

  let canvas = null;

  const HANDLED = ['w','a','s','d',' ','shift','q','e','1','2','3','z','x','c','b','n','m','o','g','[',']'];

  function activity() {
    if (hooks.onActivity) hooks.onActivity();
  }

  function showSens() {
    const el = document.getElementById('sens');
    if (el) el.textContent = lookScale.toFixed(2) + '×';
  }

  function init(cv, h) {
    canvas = cv;
    hooks = h || {};

    window.addEventListener('keydown', function (e) {
      const k = e.key.toLowerCase();
      if (k === 'escape') {
        if (document.pointerLockElement !== canvas && hooks.onMenuToggle) hooks.onMenuToggle();
        return;
      }
      if (HANDLED.indexOf(k) >= 0) e.preventDefault();
      if (k === '1' || k === '2' || k === '3') {
        if (hooks.onSelect) hooks.onSelect(+k - 1);
        return;
      }
      if (k === 'z' || k === 'x' || k === 'c') {         // 元件速度三档
        if (hooks.onDeviceLevel) hooks.onDeviceLevel({ z: 0, x: 1, c: 2 }[k]);
        return;
      }
      if (k === 'b' || k === 'n' || k === 'm') {         // 相机速度三档
        camLevel = { b: 0, n: 1, m: 2 }[k];
        if (hooks.onCamLevel) hooks.onCamLevel(camLevel);
        activity();
        return;
      }
      if (k === 'o') {                                   // 找回视角：对准导轨 0 点
        recenter();
        return;
      }
      if (k === 'g') {                                   // 光路图 CPU / GPU 切换
        if (hooks.onMapMode) hooks.onMapMode();
        return;
      }
      if (k === '[' || k === ']') {
        lookScale = Math.max(LOOK_MIN, Math.min(LOOK_MAX, lookScale * (k === ']' ? 1.2 : 1 / 1.2)));
        showSens();
        return;
      }
      keys.add(k);
      activity();
    });
    window.addEventListener('keyup', function (e) {
      keys.delete(e.key.toLowerCase());
      activity();
    });
    window.addEventListener('blur', function () {
      keys.clear();
      activity();
    });

    /* 指针锁定：点一下画面，鼠标直接控制视角 */
    document.addEventListener('pointerlockchange', function () {
      const locked = document.pointerLockElement === canvas;
      if (locked) started = true;
      if (!locked) keys.clear();
      skipMove = locked;
      if (locked) {
        if (hooks.onMenuClose) hooks.onMenuClose();
      } else if (wasLocked) {
        if (hooks.onMenuOpen) hooks.onMenuOpen();     // 按 Esc 退出指针后直接出设置
      }
      wasLocked = locked;
      activity();
    });
    canvas.addEventListener('click', function () {
      if (hooks.isMenuOpen && hooks.isMenuOpen()) return;   // 设置面板里点击不恢复
      if (document.pointerLockElement === canvas) return;
      try {
        const p = canvas.requestPointerLock();
        if (p && typeof p.catch === 'function') p.catch(function () {});
      } catch (err) { /* 受限 iframe 内不支持指针锁定 */ }
    });
    document.addEventListener('mousemove', function (e) {
      if (document.pointerLockElement !== canvas) return;
      if (skipMove) { skipMove = false; return; }
      const mx = e.movementX || 0, my = e.movementY || 0;
      if (!mx && !my) return;
      const s = LOOK_BASE * lookScale;
      cam.yaw += mx * s;
      cam.pitch = Math.max(-1.35, Math.min(1.35, cam.pitch - my * s));
      lookDirty = true;
      activity();
    });

    // 未锁定时，任意按键/点击都尝试重新锁定（Esc 除外，它不算用户激活）
    window.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') return;
      if (!started) return;
      if (hooks.isMenuOpen && hooks.isMenuOpen()) return;
      tryLock();
    }, true);
    window.addEventListener('mousedown', function () {
      if (!started) return;
      if (hooks.isMenuOpen && hooks.isMenuOpen()) return;
      tryLock();
    }, true);

    window.addEventListener('resize', activity);
    showSens();
  }

  /* 找回视角：镜头转向导轨 0 点（若离得太近，先退回默认机位再对准） */
  function recenter() {
    const tx = 0, ty = 0.14, tz = 0;
    let d = [tx - cam.pos[0], ty - cam.pos[1], tz - cam.pos[2]];
    if (Math.hypot(d[0], d[1], d[2]) < 0.25) {
      cam.pos = [0.06, 0.28, 0.46];
      d = [tx - cam.pos[0], ty - cam.pos[1], tz - cam.pos[2]];
    }
    const L = Math.hypot(d[0], d[1], d[2]) || 1;
    cam.yaw = Math.atan2(d[0], -d[2]);
    cam.pitch = Math.max(-1.35, Math.min(1.35, Math.asin(d[1] / L)));
    if (hooks.onRecenter) hooks.onRecenter();
    activity();
  }

  function forward() {
    const cp = Math.cos(cam.pitch);
    return [Math.sin(cam.yaw) * cp, Math.sin(cam.pitch), -Math.cos(cam.yaw) * cp];
  }

  /* 每帧调用：处理平移与 Q/E，返回本帧的变化 */
  function step(dt) {
    let moved = false;
    let nudge = 0;

    // 还没点过画面时不响应移动键；面板打开时键盘仍然可用（只有鼠标变回真鼠标）
    if (!started) { keys.clear(); return { moved: false, nudge: 0 }; }

    const f = forward();
    const fl = Math.hypot(f[0], f[2]) || 1;
    const fx = f[0] / fl, fz = f[2] / fl;
    const rx = -fz, rz = fx;
    const d = (CAM_SPEEDS[camLevel] || CAM_SPEEDS[1]) * dt;

    if (keys.has('w')) { cam.pos[0] += fx*d; cam.pos[2] += fz*d; moved = true; }
    if (keys.has('s')) { cam.pos[0] -= fx*d; cam.pos[2] -= fz*d; moved = true; }
    if (keys.has('d')) { cam.pos[0] += rx*d; cam.pos[2] += rz*d; moved = true; }
    if (keys.has('a')) { cam.pos[0] -= rx*d; cam.pos[2] -= rz*d; moved = true; }
    if (keys.has(' '))     { cam.pos[1] += d; moved = true; }
    if (keys.has('shift')) { cam.pos[1] -= d; moved = true; }
    if (cam.pos[1] < 0.02) cam.pos[1] = 0.02;

    if (keys.has('q')) nudge = -1;
    else if (keys.has('e')) nudge = 1;

    return { moved, nudge };
  }

  /* 从设置面板恢复运行：重试请求指针锁定。
     浏览器在用户按 Esc 退出后会有约 1 秒的冷却，所以隔一段时间分几次重试，
     期间面板保持关闭；只有全部失败才退回面板。 */
  function tryLock() {
    if (!canvas || document.pointerLockElement === canvas) return;
    try {
      const p = canvas.requestPointerLock();
      if (p && typeof p.catch === 'function') p.catch(function () {});
    } catch (e) {}
  }

  /* 恢复运行：先请求一次。浏览器不把 Esc 当成"用户激活"，
     所以 Esc 本身锁不上；只要之后按任意键或点一下，就会立刻锁定。 */
  function relock() { tryLock(); }

  /* 外部设置相机速度档（缓存恢复用） */
  function setCamLevel(i) {
    const v = Math.max(0, Math.min(2, i | 0));
    if (v === camLevel) return;
    camLevel = v;
    if (hooks.onCamLevel) hooks.onCamLevel(camLevel);
  }

  function setLookScale(v) {
    lookScale = Math.max(LOOK_MIN, Math.min(LOOK_MAX, v || 1));
    showSens();
  }

  function consumeLook() {
    const v = lookDirty;
    lookDirty = false;
    return v;
  }

  return { init, step, consumeLook, setLookScale, setCamLevel, relock, cam, forward,
           camLevel: function () { return camLevel; } };
})();