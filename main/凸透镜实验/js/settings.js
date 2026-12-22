/* ============================================================
   渲染设置面板：Esc 打开（从指针锁定退出时也会打开）
   参数即时生效并存 localStorage
   ——
   光路图三个量互相耦合：总光线数 = 网格数 × 每格光线数
   三个滑块各带一个"锁定"框：锁定的那个不动，拖另外任意一个，第三个自动跟随；
   点另一个锁定框即把锁切过去（单选，不用手动取消）。
   ============================================================ */
window.LSET = (function () {
  'use strict';

  const KEY = 'lensBench.quality.v5';
  const LED_DEF = (window.LSCFG && window.LSCFG.color && window.LSCFG.color.led) || '#ff351c';
  /* 网格高宽比跟着光屏的真实尺寸走（124 mm × 120 mm ≈ 1.03），
     这样格子是按正方形采样，不再沿用旧的 4:3 */
  const SCR = (window.LSC && window.LSC.SCR) || { y0: 0.078, y1: 0.202, z0: -0.060, z1: 0.060 };
  const ASPECT = (SCR.y1 - SCR.y0) / (SCR.z1 - SCR.z0);
  const R_MIN = 1e4, R_MAX = 1e8;       // 总光线数范围（GPU 模式下这个量级也扛得住）
  const W_MIN = 32;
  let wMax = 768;                       // 光屏分辨率（网格宽）上限：CPU 768 / GPU 2048，按模式切换
  const N_MIN = 1, N_MAX = 128;         // 每格光线数范围

  const DEF_W = 160;                    // 默认网格宽度（≈160×165 个格子）
  const DEF = { rays: DEF_W * Math.round(DEF_W * ASPECT) * 12, gridW: DEF_W, samples: 12, lock: 'rays',
                refl: 1, exp: 0.45, sens: 1.0,
                leds: new Array(9).fill(LED_DEF),
                panelX: 0, panelY: 0 };

  let cur = Object.assign({}, DEF);
  let onChange = null;
  let panel = null;
  let open = false;

  const cellsOf = w => w * Math.round(w * ASPECT);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const rToSlider = r => 100 * Math.log(r / R_MIN) / Math.log(R_MAX / R_MIN);
  const sliderToR = v => R_MIN * Math.pow(R_MAX / R_MIN, v / 100);

  function fmtRays(r) {
    if (r >= 1e6) return (r / 1e6).toFixed(r >= 1e7 ? 1 : 2) + 'M';
    if (r >= 1e3) return Math.round(r / 1e3) + 'k';
    return String(Math.round(r));
  }

  /* 由两个自由量重算全部三个，保持 光线数 = 网格 × 每格 */
  function resolve(changed) {
    const lock = cur.lock;
    let W = Math.round(cur.gridW), N = Math.round(cur.samples), R = cur.rays;

    if (changed === 'grid') {
      W = clamp(W, W_MIN, wMax);
      if (lock === 'rays') {
        N = clamp(Math.round(R / cellsOf(W)), N_MIN, N_MAX);
        R = cellsOf(W) * N;
      } else {
        R = cellsOf(W) * N;
      }
    } else if (changed === 'samples') {
      N = clamp(N, N_MIN, N_MAX);
      if (lock === 'rays') {
        W = clamp(Math.round(Math.sqrt(R / (N * ASPECT))), W_MIN, wMax);
        R = cellsOf(W) * N;
      } else {
        R = cellsOf(W) * N;
      }
    } else {                          // changed === 'rays'
      R = clamp(R, R_MIN, R_MAX);
      if (lock === 'grid') {
        N = clamp(Math.round(R / cellsOf(W)), N_MIN, N_MAX);
        R = cellsOf(W) * N;
      } else if (lock === 'samples') {
        W = clamp(Math.round(Math.sqrt(R / (N * ASPECT))), W_MIN, wMax);
        R = cellsOf(W) * N;
      } else {
        N = clamp(Math.round(R / cellsOf(W)), N_MIN, N_MAX);
        R = cellsOf(W) * N;
      }
    }
    cur.gridW = W; cur.samples = N; cur.rays = R;
  }

  function applyPanelPos() {
    if (!panel) return;
    const p = panel.querySelector('.panel');
    if (!p) return;
    const hw = p.offsetWidth / 2, hh = p.offsetHeight / 2;
    const mx = Math.max(0, (innerWidth - p.offsetWidth) / 2);
    const my = Math.max(0, (innerHeight - p.offsetHeight) / 2);
    cur.panelX = Math.max(-mx, Math.min(mx, cur.panelX));
    cur.panelY = Math.max(-my, Math.min(my, cur.panelY));
    p.style.transform = 'translate(' + cur.panelX + 'px,' + cur.panelY + 'px)';
  }

  function sync() {
    const $ = id => document.getElementById(id);
    const g = $('q-grid'), s = $('q-samples'), r = $('q-rays');
    if (g) { g.max = wMax; g.value = cur.gridW; }
    if (s) s.value = cur.samples;
    if (r) r.value = rToSlider(cur.rays);
    if ($('q-grid-v')) $('q-grid-v').textContent = cur.gridW + ' × ' + Math.round(cur.gridW * ASPECT);
    if ($('q-samples-v')) $('q-samples-v').textContent = cur.samples + ' 条';
    if ($('q-rays-v')) $('q-rays-v').textContent = fmtRays(cellsOf(cur.gridW) * cur.samples);

    [['rays', 'q-rays', 'lock-rays'], ['grid', 'q-grid', 'lock-grid'], ['samples', 'q-samples', 'lock-samples']]
      .forEach(function (it) {
        const box = $(it[2]), sl = $(it[1]);
        const locked = cur.lock === it[0];
        if (box) box.checked = locked;
        if (sl) { sl.disabled = locked; sl.classList.toggle('locked', locked); }
      });

    ['exp', 'sens'].forEach(function (k) {
      const el = $('q-' + k), out = $('q-' + k + '-v');
      if (el) el.value = cur[k];
      if (out) out.textContent = k === 'sens' ? (+cur[k]).toFixed(2) + '×' : (+cur[k]).toFixed(2);
    });
    cur.leds.forEach(function (c, i) {
      const el = $('led-' + i);
      if (el) el.value = c;
    });
    const refl = $('q-refl'), reflV = $('q-refl-v');
    if (refl) refl.checked = cur.refl > 0;
    if (reflV) reflV.textContent = cur.refl > 0 ? '开' : '关';
  }

  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(cur)); } catch (e) {}
  }

  /* 按模式改"光屏分辨率"滑块上限（GPU 模式允许更大）；超出新上限就收回来 */
  function setGridMax(m) {
    m = Math.max(W_MIN, Math.round(m));
    if (m === wMax) return;
    wMax = m;
    if (!panel) return;              // init 之前（读档之前）只记上限，别把默认值写回存档
    const before = cur.gridW;
    cur.gridW = clamp(cur.gridW, W_MIN, wMax);
    resolve('grid');
    sync();
    save();
    if (cur.gridW !== before) emit();
  }

  /* 直接设光屏分辨率（切回 GPU 时恢复用） */
  function setGrid(w) {
    w = clamp(Math.round(w), W_MIN, wMax);
    if (w === cur.gridW) return;
    cur.gridW = w;
    resolve('grid');
    sync();
    save();
    emit();
  }

  function get() { return Object.assign({}, cur); }
  function emit() { if (onChange) onChange(get()); }

  function load() {
    cur = Object.assign({}, DEF);
    try {
      const raw = localStorage.getItem(KEY);
      const s = raw ? JSON.parse(raw) : null;
      if (s) {
        if (typeof s.gridW === 'number') cur.gridW = clamp(Math.round(s.gridW), W_MIN, wMax);
        if (typeof s.samples === 'number') cur.samples = clamp(Math.round(s.samples), N_MIN, N_MAX);
        if (typeof s.rays === 'number') cur.rays = clamp(s.rays, R_MIN, R_MAX);
        if (s.lock === 'rays' || s.lock === 'grid' || s.lock === 'samples') cur.lock = s.lock;
        if (typeof s.refl === 'boolean') cur.refl = s.refl ? 1 : 0;
        if (typeof s.exp === 'number') cur.exp = s.exp;
        if (typeof s.sens === 'number') cur.sens = s.sens;
        if (typeof s.panelX === 'number') cur.panelX = s.panelX;
        if (typeof s.panelY === 'number') cur.panelY = s.panelY;
        if (Array.isArray(s.leds) && s.leds.length === 9) {
          cur.leds = s.leds.map(function (c) {
            return /^#[0-9a-f]{6}$/i.test(String(c)) ? String(c) : LED_DEF;
          });
        }
        /* 从没动过质量档的老存档（旧默认 96×128、每格 12、锁总光线数）
           直接升到新的默认分辨率；自己调过的保持原样 */
        if (cur.gridW === 96 && cur.samples === 12 && Math.round(cur.rays) === 147456) {
          cur.gridW = DEF.gridW; cur.samples = DEF.samples; cur.rays = DEF.rays; cur.lock = DEF.lock;
        }
      }
    } catch (e) {}
  }

  function setOpen(v) {
    open = !!v;
    if (panel) panel.className = 'settings' + (open ? ' on' : '');
    if (open) { sync(); applyPanelPos(); }
  }

  function init(opts) {
    onChange = opts && opts.onChange;
    panel = document.getElementById('settings');
    load();

    [['q-rays', 'rays'], ['q-grid', 'grid'], ['q-samples', 'samples']].forEach(function (it) {
      const el = document.getElementById(it[0]);
      if (!el) return;
      el.addEventListener('input', function () {
        if (it[1] === 'rays') cur.rays = sliderToR(parseFloat(el.value));
        else if (it[1] === 'grid') cur.gridW = parseInt(el.value, 10);
        else cur.samples = parseInt(el.value, 10);
        if (cur.lock === it[1]) return;      // 锁住的那条不该被拖动
        resolve(it[1]);
        sync(); save(); emit();
      });
    });

    // 三个锁定框：单选
    [['lock-rays', 'rays'], ['lock-grid', 'grid'], ['lock-samples', 'samples']].forEach(function (it) {
      const box = document.getElementById(it[0]);
      if (!box) return;
      box.addEventListener('change', function () {
        cur.lock = it[1];
        resolve('grid');
        sync(); save(); emit();
      });
    });

    ['exp', 'sens'].forEach(function (k) {
      const el = document.getElementById('q-' + k);
      if (!el) return;
      el.addEventListener('input', function () {
        cur[k] = parseFloat(el.value);
        sync(); save(); emit();
      });
    });

    const refl = document.getElementById('q-refl');
    if (refl) refl.addEventListener('change', function () {
      cur.refl = refl.checked ? 1 : 0;
      sync(); save(); emit();
    });

    const reset = document.getElementById('q-reset');
    if (reset) reset.addEventListener('click', function () {
      cur = Object.assign({}, DEF);
      save(); sync(); emit();
    });

    const resetScene = document.getElementById('q-reset-scene');
    if (resetScene) resetScene.addEventListener('click', function () {
      window.__noSave = true;
      try { localStorage.removeItem('lensBench.state.v1'); } catch (e) {}
      location.reload();
    });

    // F 光源配色：按灯珠实际排布摆成 F 形
    (function buildLeds() {
      const grid = document.getElementById('ledgrid');
      if (!grid) return;
      const shape = (window.LSC && window.LSC.fShape) || [];
      for (let r = 0; r < 5; r++) {
        for (let c = 0; c < 3; c++) {
          const cell = document.createElement('div');
          cell.className = 'ledcell';
          const idx = shape.findIndex(function (p) { return p[0] === r && p[1] === c; });
          if (idx >= 0) {
            const inp = document.createElement('input');
            inp.type = 'color';
            inp.id = 'led-' + idx;
            inp.value = cur.leds[idx];
            inp.title = '灯珠 #' + (idx + 1);
            inp.addEventListener('input', function () {
              cur.leds[idx] = inp.value;
              save(); emit();
            });
            cell.appendChild(inp);
          }
          grid.appendChild(cell);
        }
      }
    })();

    // 拖动标题栏移动面板，位置记忆
    const bar = panel && panel.querySelector('.hd');
    if (bar) {
      bar.addEventListener('pointerdown', function (e) {
        if (e.button !== 0) return;
        e.preventDefault();
        const p = panel.querySelector('.panel');
        if (!p) return;
        const sx = e.clientX, sy = e.clientY;
        const ox = cur.panelX, oy = cur.panelY;
        try { bar.setPointerCapture(e.pointerId); } catch (err) {}
        const move = function (ev) {
          cur.panelX = ox + (ev.clientX - sx);
          cur.panelY = oy + (ev.clientY - sy);
          applyPanelPos();
        };
        const up = function () {
          bar.removeEventListener('pointermove', move);
          bar.removeEventListener('pointerup', up);
          bar.removeEventListener('pointercancel', up);
          save();
        };
        bar.addEventListener('pointermove', move);
        bar.addEventListener('pointerup', up);
        bar.addEventListener('pointercancel', up);
      });
    }

    resolve('grid');
    sync();
    applyPanelPos();
  }

  return {
    init, get, setOpen, setGridMax, setGrid,
    isOpen: function () { return open; },
    grid: function () { return [cur.gridW, Math.round(cur.gridW * ASPECT)]; },
    samples: function () { return cur.samples; },
    leds: function () { return cur.leds.slice(); }
  };
})();