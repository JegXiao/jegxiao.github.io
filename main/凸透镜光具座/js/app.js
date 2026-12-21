/* ============================================================
   组装：状态、移动限制、光路/标记重算节奏、主循环、状态持久化
   ============================================================ */
(function () {
  'use strict';

  const LSC = window.LSC;
  const st = { ledX: LSC.INIT.ledX, lensX: LSC.INIT.lensX, scrX: LSC.INIT.scrX };

  let sel = 1;                       // 0 光源 · 1 凸透镜 · 2 光屏
  const SEL_MAT = [LSC.MAT.CAR_LED, LSC.MAT.CAR_LENS, LSC.MAT.CAR_SCR];
  const CFG = window.LSCFG || {};
  const MK = CFG.mark || {};
  const MOVE_SPEEDS = Array.isArray(CFG.moveSpeed) ? CFG.moveSpeed : [0.005, 0.1, 0.3];
  let devLevel = 1;                     // 元件速度档 0/1/2（Z / X / C）

  // 光路图：移动中和停手后用同一档精度，避免出现"松手后才变清晰"的降档感
  // 光路图网格与每格光线数都由设置面板给出（三者耦合，光线数 = 网格 × 每格）
  function mapDims() { return window.LSET.grid(); }
  function mapSamples() { return window.LSET.samples(); }

  // 灯珠颜色：转线性并按亮度归一，保证每颗亮度一致（换颜色不改亮度）
  const LED_Y = 0.24;
  function ledLinear() {
    return window.LSET.leds().map(function (hex) {
      const c = LSC.srgb(hex);
      const Y = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
      const k = Y > 1e-5 ? LED_Y / Y : 0;
      return [c[0] * k, c[1] * k, c[2] * k];
    });
  }

  let mapDirty = true, marksDirty = true;
  let markSig = '';
  let lastT = performance.now();

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  const canvas = document.getElementById('cv');
  window.LSGL.init(canvas);
  window.LSGL.uploadRuler(LSC.rulerCanvas(false));
  window.LSGL.uploadRulerB(LSC.rulerCanvas(true));

  const f = window.LSOPT.focalLength(st.lensX);   // 透镜焦距（与位置无关）

  /* ---------- 状态持久化：刷新后元件/透镜/视角都还在 ---------- */
  const SKEY = 'lensBench.state.v1';
  let lastSave = 0;

  function saveState() {
    if (window.__noSave) return;          // 重置场景时不要把旧状态写回去
    try {
      const cam = window.LSCTRL.cam;
      localStorage.setItem(SKEY, JSON.stringify({
        ledX: st.ledX, lensX: st.lensX, scrX: st.scrX,
        cam: { pos: cam.pos, yaw: cam.yaw, pitch: cam.pitch },
        devLevel: devLevel,
        camLevel: window.LSCTRL.camLevel()
      }));
    } catch (e) { /* 存储不可用就算了 */ }
  }
  function touchSave(force) {
    const now = performance.now();
    if (!force && now - lastSave < 400) return;
    lastSave = now;
    saveState();
  }
  function restoreState() {
    try {
      const s = JSON.parse(localStorage.getItem(SKEY) || 'null');
      if (!s) return;
      if (typeof s.ledX === 'number')  st.ledX  = s.ledX;
      if (typeof s.lensX === 'number') st.lensX = s.lensX;
      if (typeof s.scrX === 'number')  st.scrX  = s.scrX;
      st.ledX  = clamp(st.ledX,  LSC.BOUND.min, st.lensX - LSC.GAP);
      st.lensX = clamp(st.lensX, st.ledX + LSC.GAP, st.scrX - LSC.GAP);
      st.scrX  = clamp(st.scrX,  st.lensX + LSC.GAP, LSC.BOUND.max);
      const c = s.cam;
      if (c && Array.isArray(c.pos) && c.pos.length === 3) {
        const cam = window.LSCTRL.cam;
        cam.pos = [+c.pos[0], +c.pos[1], +c.pos[2]];
        if (isFinite(c.yaw))   cam.yaw = c.yaw;
        if (isFinite(c.pitch)) cam.pitch = clamp(c.pitch, -1.35, 1.35);
      }
      if (s.devLevel === 0 || s.devLevel === 1 || s.devLevel === 2) devLevel = s.devLevel;
      if (s.camLevel === 0 || s.camLevel === 1 || s.camLevel === 2) {
        window.LSCTRL.setCamLevel(s.camLevel);
      }
      syncSpeedChips();
    } catch (e) {}
  }

  /* 刻度值即世界 x：0 在中心，物侧为负、像侧为正 */
  function fmtCoord(x) {
    const v = x * 100;
    return (v > 0.05 ? '+' : '') + v.toFixed(1);
  }

  function buildMarks() {
    const marks = [];
    const u = st.lensX - st.ledX;
    const d = st.scrX - st.lensX;
    const v = Math.abs(f - u) < 1e-9 ? Infinity : 1 / (1 / f - 1 / u);
    const uIdeal = Math.abs(f - d) < 1e-9 ? Infinity : 1 / (1 / f - 1 / d);

    if (isFinite(v) && v > 0) {
      const x = st.lensX + v;
      marks.push({ x, css: MK.image || '#3fd6ff', side: 'right', text: '理论像 ' + fmtCoord(x) });
    }
    if (isFinite(uIdeal) && uIdeal > 0) {
      const x = st.lensX - uIdeal;
      marks.push({ x, css: MK.object || '#79f2a0', side: 'left', text: '理想物 ' + fmtCoord(x) });
    }
    const lp = window.LSOPT.lensPositions(st.ledX, st.scrX, f);
    if (lp.length === 2) {
      marks.push({ x: lp[0], css: MK.lens || '#ff6ad5', side: 'left',  text: '透镜位① ' + fmtCoord(lp[0]) });
      marks.push({ x: lp[1], css: MK.lens || '#ff6ad5', side: 'right', text: '透镜位② ' + fmtCoord(lp[1]) });
    }

    marks.sort((a, b) => a.x - b.x);
    marks.forEach((m, i) => { m.row = i % 2; });
    return marks;
  }

  function uploadMarks(now) {
    const marks = buildMarks();
    const sig = marks.map(m => m.text + '|' + m.x.toFixed(4)).join(';');
    marksDirty = false;
    if (sig === markSig) return;
    markSig = sig;
    window.LSGL.uploadMark(LSC.markerCanvas(marks, false, st, SEL_MAT[sel]));
    window.LSGL.uploadMarkB(LSC.markerCanvas(marks, true, st, SEL_MAT[sel]));
  }

  function applyMove(dir, dt) {
    const step = dir * (MOVE_SPEEDS[devLevel] || MOVE_SPEEDS[1]) * dt;
    const before = [st.ledX, st.lensX, st.scrX];
    if (sel === 0) {
      st.ledX = clamp(st.ledX + step, LSC.BOUND.min, st.lensX - LSC.GAP);
    } else if (sel === 1) {
      st.lensX = clamp(st.lensX + step, st.ledX + LSC.GAP, st.scrX - LSC.GAP);
    } else {
      st.scrX = clamp(st.scrX + step, st.lensX + LSC.GAP, LSC.BOUND.max);
    }
    if (before[0] === st.ledX && before[1] === st.lensX && before[2] === st.scrX) return;
    window.LSGL.setScene(st);
    window.LSUI.update(st, f);
    mapDirty = true;
    marksDirty = true;
  }

  /* 速度档位：用芯片高亮显示当前 ZXC / BNM 档 */
  function syncSpeedChips() {
    const dev = document.querySelectorAll('#chips-dev .chip');
    const cam = document.querySelectorAll('#chips-cam .chip');
    const cl = window.LSCTRL.camLevel();
    for (let i = 0; i < dev.length; i++) dev[i].className = 'chip' + (i === devLevel ? ' on' : '');
    for (let i = 0; i < cam.length; i++) cam[i].className = 'chip' + (i === cl ? ' on' : '');
  }

  window.LSCTRL.init(canvas, {
    onSelect: function (i) {
      sel = i;
      window.LSGL.setSelect(SEL_MAT[i]);
      window.LSUI.setSel(i);
      marksDirty = true;
      window.LSGL.render(window.LSCTRL.cam);
    },
    onDeviceLevel: function (i) { devLevel = i; syncSpeedChips(); touchSave(true); },
    onCamLevel: function () { syncSpeedChips(); touchSave(true); },
    onActivity: function () { /* 渲染由移动本身驱动，无需标记 */ },
    onRecenter: function () {
      window.LSUI.updateCam(window.LSCTRL.cam);
      window.LSGL.render(window.LSCTRL.cam);
      touchSave(true);
    },
    onMenuOpen:   function () { window.LSET.setOpen(true);  touchSave(true); },
    onMenuClose:  function () { window.LSET.setOpen(false); },
    onMenuToggle: function () {
      if (window.LSET.isOpen()) { window.LSET.setOpen(false); window.LSCTRL.relock(); }
      else window.LSET.setOpen(true);
    },
    isMenuOpen:   function () { return window.LSET.isOpen(); }
  });
  syncSpeedChips();

  /* 恢复上次的元件位置与视角（在首帧之前） */
  restoreState();

  window.LSGL.setScene(st);
  window.LSGL.setSelect(SEL_MAT[sel]);
  window.LSUI.setSel(sel);
  window.LSUI.update(st, f);

  /* 画质设置：打开面板即时生效 */
  window.LSET.init({
    onChange: function (q) {
      window.LSGL.setQuality(q);
      window.LSCTRL.setLookScale(q.sens);
      window.LSGL.setLedColors(ledLinear());   // 颜色变了要重算光路图
      window.LSGL.uploadMap(window.LSOPT.lightMap(st, ...mapDims(), mapSamples(), ledLinear()));
      mapDirty = false;
      window.LSGL.render(window.LSCTRL.cam);
    }
  });
  (function applyQuality() {
    const q = window.LSET.get();
    window.LSGL.setQuality(q);
    window.LSCTRL.setLookScale(q.sens);
  })();

  window.LSGL.setLedColors(ledLinear());
  window.LSUI.updateCam(window.LSCTRL.cam);

  /* 首帧 */
  uploadMarks(performance.now());
  window.LSGL.uploadMap(window.LSOPT.lightMap(st, ...mapDims(), mapSamples(), ledLinear()));
  mapDirty = false;
  window.LSGL.render(window.LSCTRL.cam);

  window.addEventListener('pagehide', saveState);
  window.addEventListener('beforeunload', saveState);

  function tick() {
    const now = performance.now();
    const dt = Math.min(0.05, (now - lastT) / 1000);
    lastT = now;

    const r = window.LSCTRL.step(dt);
    const look = window.LSCTRL.consumeLook();

    if (r.nudge) applyMove(r.nudge, dt);

    if (r.moved || look || r.nudge) {
      // 这一帧就把光路图和标注全部算到当前状态，画完即止；松手后不再补帧
      if (mapDirty) {
        window.LSGL.uploadMap(window.LSOPT.lightMap(st, ...mapDims(), mapSamples(), ledLinear()));
        mapDirty = false;
      }
      if (marksDirty) uploadMarks(now);
      window.LSUI.updateCam(window.LSCTRL.cam);
      window.LSGL.render(window.LSCTRL.cam);
      touchSave(false);
    }

    requestAnimationFrame(tick);
  }

  requestAnimationFrame(tick);
})();