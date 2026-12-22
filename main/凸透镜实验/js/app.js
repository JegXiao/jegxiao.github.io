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

  // 光路图网格与每格光线数都由设置面板给出（三者耦合，光线数 = 网格 × 每格）
  function mapDims() { return window.LSET.grid(); }
  function mapSamples() { return window.LSET.samples(); }

  /* ---------- 光路图：精度恒等于设置面板的值，且和画面同一帧算出
     运行中一帧算完（元件跳到哪儿、像就在哪儿）；只有启动时为进度条分帧推进。 ---------- */
  let mapCtx = null, mapStamp = '';

  /* 影响光路图的量：三个位置、网格、每格光线、灯珠配色 */
  function stamp() {
    const g = mapDims();
    return st.ledX.toFixed(6) + '|' + st.lensX.toFixed(6) + '|' + st.scrX.toFixed(6) +
           '|' + g[0] + 'x' + g[1] + 'x' + mapSamples() + '|' + window.LSET.leds().join(',');
  }
  function estMapMs() {
    const g = mapDims();
    return g[0] * g[1] * mapSamples() * 0.5e-4;   // 每条光线约 0.05 µs
  }

  /* ---------- Worker 池：图按横带拆开，多核一起算
     —— 精算公式只有一份（LSOPT.workerSource 里就是主线程那个 rowBand 的源码） */
  const POOL = (function () {
    let ws = null, broken = false;

    function size() {
      const hc = navigator.hardwareConcurrency || 4;
      return Math.max(1, Math.min(12, hc - 1));     // 实测到 12 条线程左右收益饱和
    }
    function build() {
      if (ws || broken) return ws;
      try {
        if (size() < 2) { broken = true; return null; }
        const url = URL.createObjectURL(new Blob([window.LSOPT.workerSource()], { type: 'text/javascript' }));
        const n = size(), arr = [];
        for (let i = 0; i < n; i++) arr.push(new Worker(url));
        ws = arr;
      } catch (e) { broken = true; ws = null; }
      return ws;
    }
    function run(w, K, r0, r1) {
      return new Promise(function (res, rej) {
        w.onmessage = function (ev) { w.onmessage = null; w.onerror = null; res(ev.data); };
        w.onerror = function (e) {
          w.onmessage = null; w.onerror = null;
          rej(e && e.message ? e.message : 'worker error');
        };
        w.postMessage({ K: K, row0: r0, row1: r1 });
      });
    }
    return {
      build: build, run: run, size: size,
      count: function () { return ws ? ws.length : 0; },
      disable: function () { broken = true; ws = null; }
    };
  })();

  /* 并行算一整张图；失败返回 false，调用方退回主线程 */
  async function mapParallel(ctx) {
    const ws = POOL.build();
    if (!ws || ws.length < 2) return false;
    const W = ctx.W, H = ctx.H, n = ws.length;
    const bands = [];
    let r = 0;
    for (let i = 0; i < n; i++) {
      const len = Math.floor(H / n) + (i < H % n ? 1 : 0);
      bands.push([r, r + len]);
      r += len;
    }
    try {
      const outs = await Promise.all(bands.map(function (b, i) {
        return POOL.run(ws[i], ctx.K, b[0], b[1]);
      }));
      for (let i = 0; i < outs.length; i++) {
        const o = outs[i], r0 = bands[i][0];
        ctx.er.set(o.er, r0 * W);
        ctx.eg.set(o.eg, r0 * W);
        ctx.eb.set(o.eb, r0 * W);
        if (o.maxE > ctx.maxE) ctx.maxE = o.maxE;
      }
      ctx.row = H;
      return true;
    } catch (e) {
      POOL.disable();
      return false;
    }
  }

  /* 把当前场景的光路图算完整并换上（同一帧内完成） */
  async function computeMap() {
    const g = mapDims();
    const s = stamp();
    mapCtx = window.LSOPT.mapContext(st, g[0], g[1], mapSamples(), ledLinear(), mapCtx);
    if (!(await mapParallel(mapCtx))) window.LSOPT.mapRows(mapCtx, 1e9);
    window.LSGL.uploadMap(window.LSOPT.mapPack(mapCtx));
    mapStamp = s;
  }

  /* ---------- 屏上的像算在哪儿
     CPU：Worker 池把整张光路图算出来，屏幕着色时采样它
     GPU：显卡离屏算光路图，屏幕着色时采样它
     两边都用同一套设置：光屏分辨率（网格宽×高）× 每格光线；G 键切换，选择记在 localStorage ---------- */
  const MAP_MODE_KEY = 'lensBench.mapMode.v1';
  let mapMode = 'cpu';
  try {
    const m = localStorage.getItem(MAP_MODE_KEY);
    if (m === 'gpu' || m === 'cpu') mapMode = m;
  } catch (e) {}

  /* 光屏分辨率上限：CPU 模式 768，GPU 模式 2048 */
  const GRID_MAX_CPU = 768, GRID_MAX_GPU = 2048;

  function syncMapChips() {
    const el = document.getElementById('chips-map');
    if (!el) return;
    const chips = el.querySelectorAll('.chip');
    if (chips[0]) {
      chips[0].className = 'chip' + (mapMode === 'cpu' ? ' on' : '');
      chips[0].title = 'CPU 用 Worker 池算光屏光路图（G 键切换）';
    }
    if (chips[1]) {
      chips[1].className = 'chip' + (mapMode === 'gpu' ? ' on' : '');
      chips[1].title = 'GPU 用显卡算光屏光路图（G 键切换）';
    }
  }

  /* 切到 CPU 时若分辨率超过 CPU 上限会被收回，先记下来；切回 GPU 时还给你 */
  let gridGpuMemo = 0;
  function applyMapMode() {
    syncMapChips();
    if (!window.LSET || !window.LSET.setGridMax) return;
    if (mapMode === 'gpu') {
      window.LSET.setGridMax(GRID_MAX_GPU);
      if (gridGpuMemo > 0) window.LSET.setGrid(gridGpuMemo);
    } else {
      const cur = window.LSET.grid()[0];
      if (cur > GRID_MAX_CPU) gridGpuMemo = cur;
      window.LSET.setGridMax(GRID_MAX_CPU);
    }
  }

  function setMapMode(m, quiet) {
    mapMode = (m === 'gpu') ? 'gpu' : 'cpu';
    try { localStorage.setItem(MAP_MODE_KEY, mapMode); } catch (e) {}
    mapStamp = '';            // 下一帧按新模式重算并换图
    applyMapMode();
    if (window.LSGL && window.LSCTRL) window.LSGL.render(window.LSCTRL.cam);
  }

  function toggleMapMode() { setMapMode(mapMode === 'cpu' ? 'gpu' : 'cpu'); }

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

  let marksDirty = true;
  let markSig = '';
  let lastT = performance.now();

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  const canvas = document.getElementById('cv');

  /* ---------- 启动进度 ---------- */
  const loadEl = document.getElementById('loading');
  const loadTxt = document.getElementById('load-txt');
  const loadSub = document.getElementById('load-sub');
  const bootT0 = performance.now();
  const loadTimer = setInterval(function () {
    if (loadSub) loadSub.textContent = '已用 ' + ((performance.now() - bootT0) / 1000).toFixed(1) + ' s';
  }, 100);
  /* 等一帧：后台标签页里 rAF 会被限流甚至停摆，加超时兜底，别让启动卡死 */
  function frame() {
    return new Promise(function (r) {
      let done = false;
      const fin = function () { if (!done) { done = true; r(); } };
      requestAnimationFrame(fin);
      setTimeout(fin, 100);
    });
  }
  function loadStep(txt) {
    if (loadTxt) loadTxt.textContent = txt;
    return frame();
  }
  function loadDone() {
    clearInterval(loadTimer);
    if (!loadEl) return;
    if (loadTxt) loadTxt.textContent = '就绪';
    if (loadSub) loadSub.textContent = '总耗时 ' + ((performance.now() - bootT0) / 1000).toFixed(1) + ' s';
    loadEl.className = 'loading done';
    setTimeout(function () { loadEl.style.display = 'none'; }, 450);
  }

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

  async function boot() {
    await loadStep('编译着色器…');
    window.LSGL.init(canvas);

    await loadStep('生成刻度与标注纹理…');
    window.LSGL.uploadRuler(LSC.rulerCanvas(false));
    window.LSGL.uploadRulerB(LSC.rulerCanvas(true));

    await loadStep('准备场景…');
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
      onMapMode: function () { toggleMapMode(); },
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
    restoreState();
    window.LSGL.setScene(st);
    window.LSGL.setSelect(SEL_MAT[sel]);
    window.LSUI.setSel(sel);
    window.LSUI.update(st, f);

    /* 画质设置：打开面板即时生效 */
    if (window.LSET.setGridMax) window.LSET.setGridMax(mapMode === 'gpu' ? GRID_MAX_GPU : GRID_MAX_CPU);
    window.LSET.init({
      onChange: function (q) {
        window.LSGL.setQuality(q);
        window.LSCTRL.setLookScale(q.sens);
        window.LSGL.setLedColors(ledLinear());   // 颜色/精度变了要重算光路图（交给调度器）
        window.LSGL.render(window.LSCTRL.cam);
      }
    });
    const q0 = window.LSET.get();
    window.LSGL.setQuality(q0);
    window.LSCTRL.setLookScale(q0.sens);
    window.LSGL.setLedColors(ledLinear());
    window.LSUI.updateCam(window.LSCTRL.cam);
    uploadMarks(performance.now());

    const dims = mapDims();
    POOL.build();                                  // 提前把 Worker 拉起来，第一次移动不用等
    applyMapMode();                                // GPU 模式在这里只是把直算开关打开
    if (mapMode === 'gpu') {
      if (window.LSGL.renderGpuMap(st, dims[0], dims[1], mapSamples())) mapStamp = stamp();
      else setMapMode('cpu', true);
    }
    if (mapMode === 'cpu') {
      await loadStep('计算光路图 ' + dims[0] + '×' + dims[1] + ' · 每格 ' + mapSamples() + ' 条…');
      if (estMapMs() <= 300 || POOL.count() > 1) {
        await computeMap();                        // 有 Worker 或本身很轻，一次算完
      } else {
        /* 没有 Worker 又很重：分帧推进，启动进度条才有得看 */
        const g = mapDims(), s = stamp();
        mapCtx = window.LSOPT.mapContext(st, g[0], g[1], mapSamples(), ledLinear(), mapCtx);
        while (!window.LSOPT.mapRows(mapCtx, 14)) {
          if (loadTxt) {
            loadTxt.textContent = '计算光路图 ' + mapCtx.W + '×' + mapCtx.H +
              ' … ' + Math.round(100 * mapCtx.row / mapCtx.H) + '%';
          }
          await frame();
        }
        window.LSGL.uploadMap(window.LSOPT.mapPack(mapCtx));
        mapStamp = s;
      }
    }

    await loadStep('首帧渲染（首次编译显卡管线，最慢的一步）…');
    window.LSGL.render(window.LSCTRL.cam);
    loadDone();
    requestAnimationFrame(tick);
  }

  boot().catch(function (e) {
    console.error(e);
    clearInterval(loadTimer);
    if (loadTxt) loadTxt.textContent = '启动失败：' + (e && e.message ? e.message : e);
  });
  window.addEventListener('pagehide', saveState);
  window.addEventListener('beforeunload', saveState);

  let inTick = false;

  function tick() {
    if (inTick) return;                 // 上一帧还在等 Worker，别叠进来
    inTick = true;
    frameBody().then(function () {
      inTick = false;
      requestAnimationFrame(tick);
    }, function (e) {
      inTick = false;
      console.error(e);
      requestAnimationFrame(tick);
    });
  }

  async function frameBody() {
    const now = performance.now();
    // 不人为削时间：这一帧实际过了多久，元件就走多远。帧慢则整帧一起慢，但速度是对的。
    const dt = Math.min(0.2, (now - lastT) / 1000);
    lastT = now;

    const r = window.LSCTRL.step(dt);
    const look = window.LSCTRL.consumeLook();

    if (r.nudge) applyMove(r.nudge, dt);
    const active = r.moved || look || r.nudge;

    /* 光路图与画面同帧、同精度：
       CPU 模式这一帧状态变了就先把整张图算出来（Worker 池），然后再渲染；
       GPU 模式的像在屏幕着色里逐片元现算，不需要在这里准备任何东西。
       没有状态变化就什么都不算——静止时零开销。 */
    let mapUpdated = false;
    const s = stamp();
    if (s !== mapStamp) {
      let done = false;
      if (mapMode === 'gpu') {
        const g = mapDims();
        if (window.LSGL.renderGpuMap(st, g[0], g[1], mapSamples())) { mapStamp = s; done = true; }
        else setMapMode('cpu', true);
      }
      if (!done) await computeMap();
      mapUpdated = true;
    }

    if (active || mapUpdated) {
      if (marksDirty) uploadMarks(now);
      window.LSUI.updateCam(window.LSCTRL.cam);
      window.LSGL.render(window.LSCTRL.cam);
    }
    if (active) touchSave(false);
  }

})();