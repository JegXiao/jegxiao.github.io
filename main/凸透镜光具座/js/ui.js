/* ============================================================
   读数面板：坐标、物距/像距、理想位置与成像公式
   ============================================================ */
window.LSUI = (function () {
  'use strict';

  const $ = id => document.getElementById(id);
  const cm = x => x * 100;

  /* 坐标即世界 x：0 在导轨中心，物侧为负、像侧为正 */
  function sign(x, n) {
    const v = cm(x);
    const s = v > 0.05 ? '+' : '';
    return s + v.toFixed(n);
  }
  function dist(x, n) {
    if (!isFinite(x)) return '∞';
    return cm(x).toFixed(n);
  }

  function readings(st, f) {
    const u = st.lensX - st.ledX;
    const v = Math.abs(f - u) < 1e-9 ? Infinity : 1 / (1 / f - 1 / u);
    const imgX = st.lensX + v;
    const d = st.scrX - st.lensX;
    const uIdeal = Math.abs(f - d) < 1e-9 ? Infinity : 1 / (1 / f - 1 / d);
    const ledIdeal = st.lensX - uIdeal;
    return { u, v, imgX, d, uIdeal, ledIdeal };
  }

  function frac(n, d) {
    return '<span class="frac"><span class="num">' + n + '</span>' +
           '<span class="den">' + d + '</span></span>';
  }

  function update(st, f) {
    const r = readings(st, f);

    $('v-xo').textContent = sign(st.ledX, 2) + ' cm';
    $('v-xl').textContent = sign(st.lensX, 2) + ' cm';
    $('v-xs').textContent = sign(st.scrX, 2) + ' cm';

    $('v-u').textContent = dist(r.u, 1) + ' cm';
    $('v-f').textContent = cm(f).toFixed(2) + ' cm';
    $('v-d').textContent = dist(r.d, 1) + ' cm';

    $('v-v').textContent = r.v > 0 ? dist(r.v, 1) + ' cm'
                          : (isFinite(r.v) ? '虚像 ' + dist(r.v, 1) + ' cm' : '∞');
    $('v-ui').textContent = (isFinite(r.uIdeal) && r.uIdeal > 0) ? dist(r.uIdeal, 1) + ' cm' : '不存在';

    // 1/f = 1/u + 1/v（分数用分数线排版）
    $('eq-sym').innerHTML = frac(1, 'f') + ' = ' + frac(1, 'u') + ' + ' + frac(1, 'v');
    const fTxt = cm(f).toFixed(2);
    const num = isFinite(r.v) && r.v > 0
      ? frac(1, fTxt) + ' = ' + frac(1, dist(r.u, 2)) + ' + ' + frac(1, dist(r.v, 2))
      : frac(1, fTxt) + ' = ' + frac(1, dist(r.u, 2)) + ' + ' + frac(1, 'v');
    $('eq-num').innerHTML = num;
  }

  /* 相机位置与三方向角 */
  function updateCam(cam) {
    const p = cam.pos;
    const m = v => (v >= 0 ? '+' : '') + v.toFixed(2);
    const el = $('v-campos');
    if (el) el.textContent = m(p[0]) + ', ' + p[1].toFixed(2) + ', ' + m(p[2]) + ' m';
    const deg = r => r * 180 / Math.PI;
    let yaw = deg(cam.yaw);
    yaw = ((yaw + 180) % 360 + 360) % 360 - 180;
    const a2 = $('v-camang');
    if (a2) a2.textContent = yaw.toFixed(1) + '° / ' + deg(cam.pitch).toFixed(1) + '° / 0.0°';
  }

  function setSel(i) {
    const chips = document.querySelectorAll('#chips .chip');
    for (let k = 0; k < chips.length; k++) {
      chips[k].className = 'chip' + (k === i ? ' on' : '');
    }
  }

  return { update, updateCam, setSel, readings };
})();