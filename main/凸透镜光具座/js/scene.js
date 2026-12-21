/* ============================================================
   场景与器件几何（单位：米）
   导轨沿 X 轴，导轨中心为坐标原点：物侧（光源）为负，像侧（光屏）为正。
   ============================================================ */
window.LSC = (function () {
  'use strict';

  const BENCH = {
    x0: -0.70, x1: 0.70,     // 导轨两端
    y0: 0.004, y1: 0.064,    // 导轨底面 / 台面
    halfZ: 0.030             // 导轨半宽
  };

  const CFG = window.LSCFG || {};
  const MC = CFG.mark || {};

  /* '#rrggbb' → 线性 RGB（0~1）。也接受旧的 [r,g,b] 数组。 */
  function srgb(c) {
    if (Array.isArray(c)) return c;
    const m = /^#?([0-9a-f]{6})$/i.exec(String(c || '').trim());
    const n = m ? parseInt(m[1], 16) : 0x808080;
    const ch = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return [ch((n >> 16) & 255), ch((n >> 8) & 255), ch(n & 255)];
  }

  const LENS = { R: 0.10, AP: 0.014, TC: 0.004, Y: 0.140 };   // 光轴：F 中心 / 光心 / 光屏中心
  const LED  = {
    COL: srgb((CFG.color && CFG.color.led) || '#ff351c'),
    L: CFG.ledLight != null ? CFG.ledLight : 1200,
    VIEW: CFG.ledView != null ? CFG.ledView : 2.0
  };
  const SCR  = { y0: 0.078, y1: 0.202, z0: -0.060, z1: 0.060, t: 0.004 };  // 中心 = 0.140

  const CARRIER = { y1: 0.078, hx: 0.021 };   // 滑块：导轨台面 → 0.078
  const GAP = 0.058;                          // 相邻器件中心的最小间距
  const BOUND = { min: BENCH.x0 + 0.035, max: BENCH.x1 - 0.035 };
  const INIT = { ledX: -0.18, lensX: 0.0, scrX: 0.232 };

  // 材质编号
  const MAT = { TABLE: 0, METAL: 1, HOUSING: 2, SCREEN: 3, GLASS: 4, RIM: 5, RAIL: 6,
                CAR_LED: 7, CAR_LENS: 8, CAR_SCR: 9 };

  const ledY = [0.160, 0.150, 0.140, 0.130, 0.120];   // F 字：上 → 下（中间行 = 光轴）
  const ledZ = [0.010, 0.0, -0.010];                  // F 字：柱 → 横
  const fShape = [[0,0],[0,1],[0,2],[1,0],[2,0],[2,1],[2,2],[3,0],[4,0]];

  /* 纹理布局：上方 40 行给滑块（坐标条），下面 176 行给导轨侧面 */
  const TEX_H = 216, TEX_OFF = 40, RAIL_H = 176;
  const RAIL_V = RAIL_H / TEX_H;              // 导轨面占的 v 比例（着色器里也用）

  /* 右表面（凸向 +x）与左表面（凸向 -x）的球心 */
  function lensSpheres(lx) {
    return {
      A: [lx + LENS.TC / 2 - LENS.R, LENS.Y, 0],
      B: [lx - LENS.TC / 2 + LENS.R, LENS.Y, 0],
      apexA: lx + LENS.TC / 2,
      apexB: lx - LENS.TC / 2
    };
  }

  function leds(ledX) {
    return fShape.map(rc => [ledX, ledY[rc[0]], ledZ[rc[1]]]);
  }

  /* 器件盒体：顺序固定，索引用于着色与选择高亮 */
  function boxes(st) {
    const c0 = BENCH.y1, c1 = CARRIER.y1, hx = CARRIER.hx, hz = BENCH.halfZ;
    return [
      { bmin: [BENCH.x0, BENCH.y0, -hz], bmax: [BENCH.x1, BENCH.y1, hz], mat: MAT.RAIL },
      { bmin: [st.ledX  - hx, c0, -hz], bmax: [st.ledX  + hx, c1, hz], mat: MAT.CAR_LED  },
      { bmin: [st.lensX - hx, c0, -hz], bmax: [st.lensX + hx, c1, hz], mat: MAT.CAR_LENS },
      { bmin: [st.scrX  - hx, c0, -hz], bmax: [st.scrX  + hx, c1, hz], mat: MAT.CAR_SCR  },
      { bmin: [st.lensX - 0.006, c1, -0.008], bmax: [st.lensX + 0.006, 0.126, 0.008], mat: MAT.METAL },
      { bmin: [st.ledX - 0.046, c1, -0.032], bmax: [st.ledX - 0.0004, 0.204, 0.032], mat: MAT.HOUSING },
      { bmin: [st.scrX, c1, SCR.z0], bmax: [st.scrX + SCR.t, SCR.y1, SCR.z1], mat: MAT.SCREEN }
    ];
  }

  /* ---------- 标尺纹理 ----------
     4096 × 216：下方 176 行是导轨侧面的刻度（白线为墨迹，着色器取 .r），
     上方 40 行留空给滑块坐标条使用。
     0 在中间，物侧为负、像侧为正；mirror=true 供背面使用（数字换位、字形仍正）。 */
  function rulerCanvas(mirror) {
    const W = 4096;
    const c = document.createElement('canvas');
    c.width = W; c.height = TEX_H;
    const g = c.getContext('2d');
    g.fillStyle = '#000';
    g.fillRect(0, 0, W, TEX_H);
    g.fillStyle = '#fff';

    const px = mm => (mm + 700) / 1400 * W;
    const baseY = TEX_OFF + RAIL_H;          // 导轨面底边

    // 刻度线由底边向上
    for (let mm = -700; mm <= 700; mm += 10) {
      let h = 0.05;
      if (mm % 100 === 0) h = 0.15;
      else if (mm % 50 === 0) h = 0.09;
      const hh = RAIL_H * h;
      g.fillRect(px(mm) - 1.4, baseY - hh, 2.8, hh);
    }

    // 每 10cm 一个数字：0 在中间，物侧为负、像侧为正
    g.font = 'bold 38px Consolas, "Courier New", monospace';
    g.textAlign = 'left';
    g.textBaseline = 'top';
    for (let cm = -70; cm <= 70; cm += 10) {
      const txt = (cm > 0 ? '+' : '') + cm;
      const tw = g.measureText(txt).width;
      // mirror=true 时数字排在镜像位置，字形仍然是正的（背面专用）
      const uu = mirror ? 1 - (cm + 70) / 140 : (cm + 70) / 140;
      let tx = mirror ? uu * W - tw - 8 : uu * W + 8;
      if (tx < 4) tx = 4;
      if (tx + tw > W - 4) tx = W - 4 - tw;
      g.fillText(txt, tx, TEX_OFF + 72);
    }

    const endH = RAIL_H * 0.15;
    g.fillRect(0, baseY - endH, 4, endH);
    g.fillRect(W - 4, baseY - endH, 4, endH);
    return c;
  }

  /* ---------- 动态标记层 ----------
     与标尺同尺寸；透明底。
     - marks：刻度上的竖线标注（理论像 / 理想物 / 透镜位）
     - 滑块坐标条：上方 40 行，写在三个滑块脚下的位置
     - 跨度标注：物距 u（青色）与 透镜→光屏 d（绿色） */
  function markerCanvas(marks, mirror, st, sel) {
    const W = 4096;
    const c = document.createElement('canvas');
    c.width = W; c.height = TEX_H;
    const g = c.getContext('2d');
    g.clearRect(0, 0, W, TEX_H);

    const uOf = x => (x - BENCH.x0) / (BENCH.x1 - BENCH.x0);
    const X = x => { const p = uOf(x) * W; return mirror ? W - p : p; };
    const vToY = v => TEX_OFF + RAIL_H * (1 - v);     // 导轨面内的 v → 画布 y
    const rowY = [TEX_OFF + 3, TEX_OFF + 34];

    /* 1. 刻度上的竖线标注 */
    marks.forEach(function (m) {
      let px = X(m.x);
      if (px < -30 || px > W + 30) return;
      const side = mirror ? (m.side === 'left' ? 'right' : 'left') : m.side;
      g.fillStyle = m.css;
      g.fillRect(px - 3, TEX_OFF, 6, RAIL_H);
      g.beginPath();
      g.moveTo(px - 9, TEX_OFF); g.lineTo(px + 9, TEX_OFF); g.lineTo(px, TEX_OFF + 15);
      g.closePath(); g.fill();

      g.font = 'bold 29px "Microsoft YaHei", "PingFang SC", sans-serif';
      g.textBaseline = 'top';
      const tw = g.measureText(m.text).width;
      let tx = side === 'left' ? px - 11 - tw : px + 11;
      if (tx < 8) tx = px + 11;
      if (tx + tw > W - 8) tx = px - 11 - tw;
      const ty = rowY[m.row || 0];

      g.fillStyle = 'rgba(0,0,0,0.70)';
      g.fillRect(tx - 5, ty - 3, tw + 10, 33);
      g.fillStyle = m.css;
      g.fillText(m.text, tx, ty);
    });

    /* 2. 物距 / 透镜到光屏 的跨度线 */
    function span(x1, x2, css, label) {
      const p1 = X(x1), p2 = X(x2);
      const y = vToY(0.18);
      const a = Math.min(p1, p2), b = Math.max(p1, p2);
      g.fillStyle = css;
      g.fillRect(a, y - 1.5, b - a, 3);
      g.fillRect(a - 1.5, y - 7, 3, 14);
      g.fillRect(b - 1.5, y - 7, 3, 14);

      g.font = 'bold 20px "Microsoft YaHei", "PingFang SC", sans-serif';
      const tw = g.measureText(label).width;
      if (b - a < tw + 16) return;             // 太窄就不压字
      const cx = (a + b) / 2, ty = vToY(0.36);
      g.fillStyle = 'rgba(0,0,0,0.72)';
      g.fillRect(cx - tw / 2 - 6, ty - 3, tw + 12, 26);
      g.fillStyle = css;
      g.fillText(label, cx - tw / 2, ty);
    }

    if (st) {
      const cm = v => (v * 100).toFixed(1);
      const u = st.lensX - st.ledX;
      const d = st.scrX - st.lensX;
      span(st.ledX, st.lensX, MC.image || '#3fd6ff', 'u = ' + cm(u));
      span(st.lensX, st.scrX, MC.object || '#79f2a0', 'd = ' + cm(d));
    }

    /* 3. 滑块坐标条（写在器件脚下） */
    if (st) {
      const halfPx = CARRIER.hx * W / (BENCH.x1 - BENCH.x0);
      const devs = [
        { x: st.ledX,  mat: MAT.CAR_LED  },
        { x: st.lensX, mat: MAT.CAR_LENS },
        { x: st.scrX,  mat: MAT.CAR_SCR  }
      ];
      devs.forEach(function (d) {
        const px = X(d.x);
        const v = d.x * 100;
        const txt = (v > 0.05 ? '+' : '') + v.toFixed(2);
        const active = sel != null && d.mat === sel;

        g.fillStyle = MC.plateBg || 'rgba(8,12,18,0.92)';
        g.fillRect(px - halfPx + 1, 2, halfPx * 2 - 2, 36);
        g.strokeStyle = active ? (MC.plateEdgeOn || '#ffb26b') : (MC.plateEdge || 'rgba(120,150,190,0.55)');
        g.lineWidth = active ? 2.5 : 1.5;
        g.strokeRect(px - halfPx + 1.5, 2.5, halfPx * 2 - 3, 35);
        g.fillStyle = active ? (MC.plateTextOn || '#ffd9a8') : (MC.plateText || '#e8f1ff');
        g.font = 'bold 26px Consolas, "Courier New", monospace';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(txt, px, 21);
      });
      g.textAlign = 'left';
      g.textBaseline = 'top';
    }

    /* 4. 三个元件脚下的细虚线（画在最上层，便于与刻度和其他标注对照） */
    if (st) {
      g.fillStyle = MC.guide || 'rgba(205,225,255,0.45)';
      [st.ledX, st.lensX, st.scrX].forEach(function (x) {
        const px = X(x);
        for (let y = TEX_OFF + 4; y < TEX_OFF + RAIL_H; y += 16) {
          g.fillRect(px - 1.5, y, 3, 10);
        }
      });
    }
    return c;
  }

  return {
    BENCH, LENS, LED, SCR, CARRIER, GAP, BOUND, INIT, MAT,
    ledY, ledZ, fShape, TEX_H, RAIL_V, srgb,
    lensSpheres, leds, boxes, rulerCanvas, markerCanvas,
    BOX_COUNT: 7
  };
})();