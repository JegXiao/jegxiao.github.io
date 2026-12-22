/* ============================================================
   几何光学：CPU 侧光路计算
   - 用真实的两片球面 + 折射率 1.5 求透镜焦距
   - 从光屏每个纹素反向追踪到灯板，得到屏上的像（光照图）
   ============================================================ */
window.LSOPT = (function () {
  'use strict';

  const L = window.LSC.LENS;
  const N_GLASS = 1.5;

  const sub  = (a, b) => [a[0]-b[0], a[1]-b[1], a[2]-b[2]];
  const add  = (a, b) => [a[0]+b[0], a[1]+b[1], a[2]+b[2]];
  const mul  = (a, k) => [a[0]*k, a[1]*k, a[2]*k];
  const dot  = (a, b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
  const len  = a => Math.hypot(a[0], a[1], a[2]);
  const neg  = a => [-a[0], -a[1], -a[2]];
  const norm = a => { const l = len(a) || 1; return [a[0]/l, a[1]/l, a[2]/l]; };

  function refract(I, N, eta) {
    const cosI = -dot(N, I);
    const k = 1 - eta*eta*(1 - cosI*cosI);
    if (k < 0) return null;
    const f = eta*cosI - Math.sqrt(k);
    return norm([eta*I[0] + f*N[0], eta*I[1] + f*N[1], eta*I[2] + f*N[2]]);
  }

  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  /* 一条从 +x 侧射入的光线穿过整块镜片；返回出射点与出射方向 */
  function throughLens(p, dir, sph) {
    let nA = norm(sub(p, sph.A));
    if (dot(nA, dir) > 0) nA = neg(nA);
    const d1 = refract(dir, nA, 1 / N_GLASS);
    if (!d1) return null;

    const oc = sub(p, sph.B);
    const b  = dot(oc, d1);
    const cc = dot(oc, oc) - L.R * L.R;
    const hh = b*b - cc;
    if (hh < 0) return null;
    const t = -b + Math.sqrt(hh);            // 起点在球内，取正根
    if (!(t > 0)) return null;

    const q = add(p, mul(d1, t));
    if (Math.abs(q[0] - (sph.B[0] - L.R)) > L.TC) return null;
    if (Math.hypot(q[1] - L.Y, q[2]) > L.AP) return null;

    let nB = norm(sub(q, sph.B));
    if (dot(nB, d1) > 0) nB = neg(nB);
    const d2 = refract(d1, nB, N_GLASS);
    if (!d2) return null;
    return { q, dir: d2 };
  }

  /* 近轴焦距：平行于光轴入射，求出射光线与光轴的交点 */
  function focalLength(lensX) {
    const sph = window.LSC.lensSpheres(lensX);
    const h = 0.0015;
    const p = [sph.A[0] + Math.sqrt(L.R*L.R - h*h), L.Y + h, 0];
    const r = throughLens(p, [-1, 0, 0], sph);
    if (!r) return NaN;
    if (Math.abs(r.dir[1]) < 1e-9) return NaN;
    const t = (L.Y - r.q[1]) / r.dir[1];
    // 光线沿 -x 传播，聚焦点在镜片物的另一侧；取绝对值得到会聚焦距
    return Math.abs((r.q[0] + r.dir[0] * t) - lensX);
  }

  /* 光屏光照图：屏上每一点 → 右表面折射 → 玻璃内 → 左表面折射 → 灯板
     拆成「建上下文 / 逐行推进 / 打包」三步，可以分帧算，避免一次性长任务卡顿。 */
  function mapContext(st, MW, MH, N, ledCols, reuse) {
    const sph = window.LSC.lensSpheres(st.lensX);
    const S = window.LSC.SCR;
    const AX = sph.A[0], BX = sph.B[0];
    const LY = L.Y, R = L.R, AP = L.AP, TC = L.TC;
    const R2 = R * R, AP2 = AP * AP;

    let ctx = reuse;
    if (!ctx || ctx.W !== MW || ctx.H !== MH) {
      ctx = { W: MW, H: MH,
              er: new Float32Array(MW * MH),
              eg: new Float32Array(MW * MH),
              eb: new Float32Array(MW * MH) };
    } else {
      ctx.er.fill(0); ctx.eg.fill(0); ctx.eb.fill(0);
    }

    ctx.N = N; ctx.row = 0; ctx.maxE = 0;
    ctx.AX = AX; ctx.BX = BX; ctx.LY = LY; ctx.R = R; ctx.AP = AP; ctx.TC = TC;
    ctx.R2 = R2;
    ctx.etaIn = 1 / N_GLASS; ctx.etaOut = N_GLASS;
    ctx.ledX = st.ledX; ctx.scrX = st.scrX;
    ctx.LEDL = window.LSC.LED.L;
    ctx.apArea = Math.PI * AP2;
    ctx.COL = ledCols || [];
    ctx.S = S;

    const ys = [], zs = [];
    for (let k = 0; k < window.LSC.fShape.length; k++) {
      ys.push(window.LSC.ledY[window.LSC.fShape[k][0]]);
      zs.push(window.LSC.ledZ[window.LSC.fShape[k][1]]);
    }
    ctx.ys = ys; ctx.zs = zs;

    /* 灯珠网格：行/列间距均匀，命中测试可以 O(1) 定位到格点，
       不用逐颗比较（间距 10 mm > 半径 3 mm，最近格点就是唯一可能的灯珠） */
    const GY = window.LSC.ledY, GZ = window.LSC.ledZ;
    ctx.gy0 = GY[0]; ctx.gyStep = GY[1] - GY[0];
    ctx.gz0 = GZ[0]; ctx.gzStep = GZ[1] - GZ[0];
    ctx.gRows = GY.length; ctx.gCols = GZ.length;
    const ledIdx = new Int8Array(GY.length * GZ.length).fill(-1);
    for (let k = 0; k < window.LSC.fShape.length; k++) {
      ledIdx[window.LSC.fShape[k][0] * GZ.length + window.LSC.fShape[k][1]] = k;
    }
    ctx.ledIdx = ledIdx;

    // 采样点预计算：径向等面积分层 + Halton(2) 方位角（确定性求积，无逐样本三角函数）
    // 右表面的法线只跟采样点有关，一并算好，省掉每条光线的三次除法
    const PX = new Float32Array(N), PY = new Float32Array(N), PZ = new Float32Array(N);
    const NX = new Float32Array(N), NY = new Float32Array(N), NZ = new Float32Array(N);
    for (let s = 0; s < N; s++) {
      const rr = Math.sqrt((s + 0.5) / N) * AP * 0.985;
      let q = s + 1, f = 1, u2 = 0;
      while (q > 0) { f /= 2; u2 += f * (q % 2); q = Math.floor(q / 2); }
      const th = u2 * Math.PI * 2;
      const px = AX + Math.sqrt(R2 - rr * rr);
      const py = LY + rr * Math.cos(th);
      const pz = rr * Math.sin(th);
      PX[s] = px; PY[s] = py; PZ[s] = pz;
      NX[s] = (px - AX) / R; NY[s] = (py - LY) / R; NZ[s] = pz / R;
    }
    ctx.PX = PX; ctx.PY = PY; ctx.PZ = PZ;
    ctx.NX = NX; ctx.NY = NY; ctx.NZ = NZ;

    /* 交给 Worker 的"精简参数包"：只含算图需要的东西，不含结果数组，
       结构克隆每帧只有几百字节 */
    ctx.K = {
      W: MW, H: MH, N: N, S: S,
      scrX: st.scrX, ledX: st.ledX, LEDL: ctx.LEDL, apArea: ctx.apArea,
      AX: AX, BX: BX, LY: LY, R: R, TC: TC, AP: AP, R2: R2,
      etaIn: ctx.etaIn, etaOut: ctx.etaOut,
      PX: PX, PY: PY, PZ: PZ, NX: NX, NY: NY, NZ: NZ,
      ys: ys, zs: zs,
      gy0: ctx.gy0, gyStep: ctx.gyStep, gz0: ctx.gz0, gzStep: ctx.gzStep,
      gRows: ctx.gRows, gCols: ctx.gCols, ledIdx: ledIdx,
      COL: ctx.COL
    };
    return ctx;
  }

  /* 算若干整行（row0..row1）。这个函数不引用模块作用域，所以既能主线程直接调用，
     也能 toString() 后作为 Worker 源码——只有一份物理实现，不会两边跑偏。 */
  function rowBand(K, row0, row1) {
    const W = K.W, H = K.H, N = K.N, S = K.S;
    const BX = K.BX, LY = K.LY, R = K.R, TC = K.TC, AP = K.AP, R2 = K.R2;
    const etaIn = K.etaIn, etaOut = K.etaOut, apArea = K.apArea, LEDL = K.LEDL;
    const PX = K.PX, PY = K.PY, PZ = K.PZ, ys = K.ys, zs = K.zs;
    const NX = K.NX, NY = K.NY, NZ = K.NZ;
    const gy0 = K.gy0, gyStep = K.gyStep, gz0 = K.gz0, gzStep = K.gzStep;
    const gRows = K.gRows, gCols = K.gCols, ledIdx = K.ledIdx;
    const COL = K.COL, scrX = K.scrX, ledX = K.ledX;

    const rows = row1 - row0;
    const er3 = new Float32Array(rows * W);
    const eg3 = new Float32Array(rows * W);
    const eb3 = new Float32Array(rows * W);
    let maxE = 0;

    for (let jj = 0; jj < rows; jj++) {
      const j = row0 + jj;
      const sy = S.y0 + (j + 0.5) / H * (S.y1 - S.y0);
      for (let i = 0; i < W; i++) {
        const sz = S.z0 + (i + 0.5) / W * (S.z1 - S.z0);
        const sx = scrX;
        let er = 0, eg = 0, eb = 0;

        for (let s = 0; s < N; s++) {
          const px = PX[s], py = PY[s], pz = PZ[s];

          let dx = px - sx, dy = py - sy, dz = pz - sz;
          const dist = Math.sqrt(dx*dx + dy*dy + dz*dz) || 1;
          dx /= dist; dy /= dist; dz /= dist;

          let nx = NX[s], ny = NY[s], nz = NZ[s];
          if (nx*dx + ny*dy + nz*dz > 0) { nx = -nx; ny = -ny; nz = -nz; }
          let cosI = -(nx*dx + ny*dy + nz*dz);
          let kk = 1 - etaIn*etaIn*(1 - cosI*cosI);
          if (kk < 0) continue;
          let ff = etaIn*cosI - Math.sqrt(kk);
          const gx = etaIn*dx + ff*nx;
          const gy = etaIn*dy + ff*ny;
          const gz = etaIn*dz + ff*nz;

          const ox = px - BX, oy = py - LY, oz = pz;
          const b = ox*gx + oy*gy + oz*gz;
          const cc = ox*ox + oy*oy + oz*oz - R2;
          const hh = b*b - cc;
          if (hh < 0) continue;
          const te = -b + Math.sqrt(hh);
          if (te <= 1e-9) continue;

          const qx = px + gx*te, qy = py + gy*te, qz = pz + gz*te;
          if (Math.abs(qx - (BX - R)) > TC) continue;
          const rh = Math.sqrt((qy - LY)*(qy - LY) + qz*qz);
          if (rh > AP) continue;

          let mx = (qx - BX) / R, my = (qy - LY) / R, mz = qz / R;
          if (mx*gx + my*gy + mz*gz > 0) { mx = -mx; my = -my; mz = -mz; }
          cosI = -(mx*gx + my*gy + mz*gz);
          kk = 1 - etaOut*etaOut*(1 - cosI*cosI);
          if (kk < 0) continue;
          ff = etaOut*cosI - Math.sqrt(kk);
          const ex = etaOut*gx + ff*mx;
          const ey = etaOut*gy + ff*my;
          const ez = etaOut*gz + ff*mz;
          if (ex >= -1e-9) continue;

          const tLED = (ledX - qx) / ex;
          if (tLED <= 0) continue;
          const hy = qy + ey*tLED, hz = qz + ez*tLED;

          let hitId = -1;
          const ri = ((hy - gy0) / gyStep + 0.5) | 0;
          const ci = ((hz - gz0) / gzStep + 0.5) | 0;
          if (ri >= 0 && ri < gRows && ci >= 0 && ci < gCols) {
            const id2 = ledIdx[ri * gCols + ci];
            if (id2 >= 0) {
              const ddy = hy - ys[id2], ddz = hz - zs[id2];
              if (ddy * ddy + ddz * ddz <= 9e-6) hitId = id2;
            }
          }
          if (hitId < 0) continue;

          const cosS = -dx > 0 ? -dx : 0;
          const cosL = -ex > 0 ? -ex : 0;
          const w = LEDL * cosS * cosL * apArea / (dist * dist) / N;
          const c = COL[hitId] || [1, 1, 1];
          er += w * c[0]; eg += w * c[1]; eb += w * c[2];
        }

        const id = jj * W + i;
        er3[id] = er; eg3[id] = eg; eb3[id] = eb;
        if (er > maxE) maxE = er;
        if (eg > maxE) maxE = eg;
        if (eb > maxE) maxE = eb;
      }
    }
    return { er: er3, eg: eg3, eb: eb3, maxE: maxE };
  }

  /* 按时间预算逐行推进（主线程路径）；返回是否全部算完 */
  function mapRows(ctx, budgetMs) {
    if (ctx.row >= ctx.H) return true;
    const t0 = performance.now();
    const W = ctx.W, MH = ctx.H, K = ctx.K;
    // 横带行数按"每行光线数"折算，重设置下也只是一小段，免得一次超预算太多
    const band = Math.max(1, Math.min(8, Math.round(60000 / Math.max(1, W * ctx.N))));
    while (ctx.row < MH) {
      const r0 = ctx.row, r1 = Math.min(MH, r0 + band);
      const b = rowBand(K, r0, r1);
      ctx.er.set(b.er, r0 * W);
      ctx.eg.set(b.eg, r0 * W);
      ctx.eb.set(b.eb, r0 * W);
      if (b.maxE > ctx.maxE) ctx.maxE = b.maxE;
      ctx.row = r1;
      if (performance.now() - t0 >= budgetMs) break;
    }
    return ctx.row >= MH;
  }

  /* Worker 源码：和上面同一份 rowBand，一条消息算一条横带 */
  function workerSource() {
    return 'self.onmessage=function(ev){var d=ev.data;' +
           'var b=(' + rowBand.toString() + ')(d.K,d.row0,d.row1);' +
           'self.postMessage(b,[b.er.buffer,b.eg.buffer,b.eb.buffer]);};';
  }

  function mapPack(ctx) {
    const MW = ctx.W, MH = ctx.H, maxE = ctx.maxE;
    const ER = ctx.er, EG = ctx.eg, EB = ctx.eb;
    let data = ctx.packed;                       // 复用同一条缓冲，别每帧丢 480 KB
    if (!data || data.length !== MW * MH * 4) data = ctx.packed = new Uint8Array(MW * MH * 4);
    const s2 = maxE > 0 ? 255 / maxE : 0;
    for (let k = 0; k < ER.length; k++) {
      data[k*4]   = Math.round(ER[k] * s2);
      data[k*4+1] = Math.round(EG[k] * s2);
      data[k*4+2] = Math.round(EB[k] * s2);
      data[k*4+3] = 255;
    }
    return { data, w: MW, h: MH, maxE };
  }

  /* 一次性算完（轻量设置时用） */
  function lightMap(st, MW, MH, N, cols, reuse) {
    const ctx = mapContext(st, MW, MH, N, cols, reuse);
    mapRows(ctx, 1e9);
    return mapPack(ctx);
  }

  /* 给定光源 a、光屏 b 与焦距 f，解出两个能成像的透镜位置
     1/f = 1/(L−a) + 1/(b−L)  ⇒  t² − S t + f S = 0,  t = L − a */
  function lensPositions(a, b, f) {
    const S = b - a;
    if (!(S > 0)) return [];
    const disc = S * S - 4 * f * S;
    if (disc < 0) return [];
    const r = Math.sqrt(disc);
    return [a + (S - r) / 2, a + (S + r) / 2];
  }

  return { focalLength, lightMap, mapContext, mapRows, mapPack, workerSource,
           throughLens, refract, lensPositions };
})();