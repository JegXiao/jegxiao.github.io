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
     内层用标量运算，避免逐样本分配数组（这是整页最耗时的部分）。 */
  function lightMap(st, MW, MH, N, ledCols) {
    const sph = window.LSC.lensSpheres(st.lensX);
    const S = window.LSC.SCR;
    const AX = sph.A[0], BX = sph.B[0];
    const LY = L.Y, R = L.R, AP = L.AP, TC = L.TC;
    const R2 = R * R, AP2 = AP * AP;
    const etaIn = 1 / N_GLASS, etaOut = N_GLASS;

    const ys = [], zs = [];
    for (let k = 0; k < window.LSC.fShape.length; k++) {
      ys.push(window.LSC.ledY[window.LSC.fShape[k][0]]);
      zs.push(window.LSC.ledZ[window.LSC.fShape[k][1]]);
    }
    const ledX = st.ledX, LEDL = window.LSC.LED.L;
    const apArea = Math.PI * AP2;

    const ER = new Float32Array(MW * MH);
    const EG = new Float32Array(MW * MH);
    const EB = new Float32Array(MW * MH);
    const COL = ledCols || [];
    let maxE = 0;

    // 采样点直接预计算：径向等面积分层 + Halton(2) 方位角。
    // 每个纹素用同一组镜面采样点 —— 确定性求积，画面平滑且省掉逐样本的三角函数。
    const PX = new Float32Array(N), PY = new Float32Array(N), PZ = new Float32Array(N);
    for (let s = 0; s < N; s++) {
      const rr = Math.sqrt((s + 0.5) / N) * AP * 0.985;
      let q = s + 1, f = 1, u2 = 0;
      while (q > 0) { f /= 2; u2 += f * (q % 2); q = Math.floor(q / 2); }
      const th = u2 * Math.PI * 2;
      PX[s] = AX + Math.sqrt(R2 - rr * rr);
      PY[s] = LY + rr * Math.cos(th);
      PZ[s] = rr * Math.sin(th);
    }

    for (let j = 0; j < MH; j++) {
      const sy = S.y0 + (j + 0.5) / MH * (S.y1 - S.y0);
      for (let i = 0; i < MW; i++) {
        const sz = S.z0 + (i + 0.5) / MW * (S.z1 - S.z0);
        const sx = st.scrX;
        let er = 0, eg = 0, eb = 0;

        for (let s = 0; s < N; s++) {
          const px = PX[s], py = PY[s], pz = PZ[s];

          let dx = px - sx, dy = py - sy, dz = pz - sz;
          const dist = Math.sqrt(dx*dx + dy*dy + dz*dz) || 1;
          dx /= dist; dy /= dist; dz /= dist;

          let nx = (px - AX) / R, ny = (py - LY) / R, nz = pz / R;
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
          for (let k = 0; k < ys.length; k++) {
            const ddy = hy - ys[k], ddz = hz - zs[k];
            if (ddy * ddy + ddz * ddz <= 0.003 * 0.003) { hitId = k; break; }  // 圆形灯珠
          }
          if (hitId < 0) continue;

          const cosS = -dx > 0 ? -dx : 0;
          const cosL = -ex > 0 ? -ex : 0;
          const w = LEDL * cosS * cosL * apArea / (dist * dist) / N;
          const c = COL[hitId] || [1, 1, 1];
          er += w * c[0]; eg += w * c[1]; eb += w * c[2];
        }

        const id = j * MW + i;
        ER[id] = er; EG[id] = eg; EB[id] = eb;
        if (er > maxE) maxE = er;
        if (eg > maxE) maxE = eg;
        if (eb > maxE) maxE = eb;
      }
    }

    const data = new Uint8Array(MW * MH * 4);
    for (let k = 0; k < ER.length; k++) {
      const s2 = maxE > 0 ? 255 / maxE : 0;
      data[k*4]   = Math.round(ER[k] * s2);
      data[k*4+1] = Math.round(EG[k] * s2);
      data[k*4+2] = Math.round(EB[k] * s2);
      data[k*4+3] = 255;
    }
    return { data, w: MW, h: MH, maxE };
  }

  /* 给定光源 a、光屏 b 与焦距 f，解出两个能成像的透镜位置
   1/f = 1/(L−a) + 1/(b−L)  ⇒  t² − S t + f S = 0,  t = L − a      */
  function lensPositions(a, b, f) {
    const S = b - a;
    if (!(S > 0)) return [];
    const disc = S * S - 4 * f * S;
    if (disc < 0) return [];
    const r = Math.sqrt(disc);
    return [a + (S - r) / 2, a + (S + r) / 2];
  }

  return { focalLength, lightMap, throughLens, refract, lensPositions };
})();