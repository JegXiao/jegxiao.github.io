/* ============================================================
   WebGL2 渲染器：程序、uniform、纹理、相机、绘制
   ============================================================ */
window.LSGL = (function () {
  'use strict';

  /* 画质由设置面板控制（分辨率比例 / 超采样 / 弹射次数 / 曝光），移动时也按同一套参数渲染 */
  const MAX_W = 2400;
  const QUA = { refl: 1, exp: 0.45 };
  let baseW = 0, baseH = 0;
  const TAN_HALF = Math.tan(30 * Math.PI / 180);

  let canvas = null, gl = null, prog = null, U = {};
  let mapTex = null, mapW = 0, mapH = 0;
  let rulerTex = null, rulerTexB = null, markTex = null, markTexB = null;

  /* GPU 光路图：离屏 RGBA16F 纹理 —— 屏幕着色时直接用能量值（uMapMax = 1） */
  let mapProg = null, MU = {}, mapFbo = null, mapTexF = null, mapFW = 0, mapFH = 0;
  let gpuMap = false, gpuTried = false;
  let ledColsCur = null;

  function fail(msg) {
    const el = document.getElementById('err');
    if (!el) return;
    el.style.display = 'flex';
    el.textContent = msg;
  }

  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(s);
      console.error(log);
      fail('着色器编译失败：' + log);
      throw new Error('shader compile failed');
    }
    return s;
  }

  function init(cv) {
    canvas = cv;
    gl = cv.getContext('webgl2', {
      antialias: false, preserveDrawingBuffer: true, powerPreference: 'high-performance'
    });
    if (!gl) { fail('需要支持 WebGL2 的浏览器'); throw new Error('no webgl2'); }

    const src = window.LSSHADER.build(window.LSC.BOX_COUNT);
    prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, src.vs));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, src.fs));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog);
      console.error(log);
      fail('着色器链接失败：' + log);
      throw new Error('program link failed');
    }
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 3,-1, -1,3]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    ['uRes','uEye','uCamR','uCamU','uCamF','uBMin','uBMax','uBMat','uLeds',
     'uLensA','uLensB','uLensC','uSel','uMap','uRuler','uRulerB','uMark','uMarkB','uMapMax',
     'uRefl','uExp','uLedCol']
      .forEach(k => U[k] = gl.getUniformLocation(prog, k));

    gl.uniform1i(U.uMap, 0);
    gl.uniform1i(U.uRuler, 1);
    gl.uniform1i(U.uMark, 2);
    gl.uniform1i(U.uRulerB, 3);
    gl.uniform1i(U.uMarkB, 4);

    // 预热：先画一次 1×1，把驱动的管线编译/链接开销提前吃掉，
    // 免得首帧（在暗色遮罩消失之后）卡住几秒。
    gl.viewport(0, 0, 1, 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.viewport(0, 0, cv.width, cv.height);
  }

  /* 场景几何：盒体、灯珠、镜片球心、选中高亮 */
  function setScene(st) {
    const boxes = window.LSC.boxes(st);
    gl.uniform3fv(U.uBMin, new Float32Array(boxes.flatMap(b => b.bmin)));
    gl.uniform3fv(U.uBMax, new Float32Array(boxes.flatMap(b => b.bmax)));
    gl.uniform1iv(U.uBMat, new Int32Array(boxes.map(b => b.mat)));
    gl.uniform3fv(U.uLeds, new Float32Array(window.LSC.leds(st.ledX).flat()));

    const sph = window.LSC.lensSpheres(st.lensX);
    gl.uniform3fv(U.uLensA, new Float32Array(sph.A));
    gl.uniform3fv(U.uLensB, new Float32Array(sph.B));
    gl.uniform3fv(U.uLensC, new Float32Array([st.lensX, window.LSC.LENS.Y, 0]));
  }

  function setSelect(mat) { gl.uniform1i(U.uSel, mat); }

  /* 每颗灯珠的颜色（线性 RGB，已按等亮度归一） */
  function setLedColors(cols) {
    ledColsCur = cols.slice();
    gl.uniform3fv(U.uLedCol, new Float32Array(cols.flat()));
  }

  /* ---------- GPU 光路图（离屏 RGBA16F） ---------- */
  function compileQuiet(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      console.error('[map shader] ' + gl.getShaderInfoLog(s));
      return null;
    }
    return s;
  }

  function ensureGpuMap() {
    if (gpuTried) return gpuMap;
    gpuTried = true;
    try {
      const ext = gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float');
      if (!ext) return false;                       // 设备不支持浮点渲染目标，留在 CPU
      const src = window.LSSHADER.buildMap();
      const p = gl.createProgram();
      const vsh = compileQuiet(gl.VERTEX_SHADER, src.vs);
      const fsh = compileQuiet(gl.FRAGMENT_SHADER, src.fs);
      if (!vsh || !fsh) return false;
      gl.attachShader(p, vsh);
      gl.attachShader(p, fsh);
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        console.error('[map link] ' + gl.getProgramInfoLog(p));
        return false;
      }
      const aPos = gl.getAttribLocation(p, 'aPos');
      if (aPos >= 0) {
        gl.enableVertexAttribArray(aPos);
        gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
      }
      mapProg = p;
      ['uRes', 'uLensA', 'uLensB', 'uScrX', 'uLedX', 'uSamples', 'uLeds', 'uLedCol']
        .forEach(function (k) { MU[k] = gl.getUniformLocation(p, k); });
      mapFbo = gl.createFramebuffer();
      gpuMap = true;
    } catch (e) {
      console.error('GPU 光路图不可用：' + (e && e.message ? e.message : e));
      gpuMap = false;
    }
    return gpuMap;
  }

  function ensureMapTarget(w, h) {
    if (mapTexF && mapFW === w && mapFH === h) return true;
    if (!mapTexF) mapTexF = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, mapTexF);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, mapFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, mapTexF, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!ok) {
      console.error('光路图渲染目标不完整，退回 CPU');
      gpuMap = false;
      mapTexF = null; mapFW = mapFH = 0;
      return false;
    }
    mapFW = w; mapFH = h;
    return true;
  }

  /* 用显卡算一张光屏光路图（同步，当帧可用） */
  function renderGpuMap(st, w, h, samples) {
    if (!ensureGpuMap() || !ledColsCur) return false;
    if (!ensureMapTarget(w, h)) return false;
    const sph = window.LSC.lensSpheres(st.lensX);
    gl.useProgram(mapProg);
    gl.uniform2f(MU.uRes, w, h);
    gl.uniform3fv(MU.uLensA, new Float32Array(sph.A));
    gl.uniform3fv(MU.uLensB, new Float32Array(sph.B));
    gl.uniform1f(MU.uScrX, st.scrX);
    gl.uniform1f(MU.uLedX, st.ledX);
    gl.uniform1i(MU.uSamples, samples | 0);
    gl.uniform3fv(MU.uLeds, new Float32Array(window.LSC.leds(st.ledX).flat()));
    gl.uniform3fv(MU.uLedCol, new Float32Array(ledColsCur.flat()));

    gl.bindFramebuffer(gl.FRAMEBUFFER, mapFbo);
    gl.viewport(0, 0, w, h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    gl.useProgram(prog);
    gl.viewport(0, 0, baseW, baseH);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, mapTexF);
    gl.uniform1f(U.uMapMax, 1.0);                   // 浮点图存的就是能量
    return true;
  }

  function uploadMap(m) {
    if (!mapTex) mapTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, mapTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, m.w, m.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, m.data);
    if (m.w !== mapW || m.h !== mapH) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      mapW = m.w; mapH = m.h;
    }
    gl.uniform1f(U.uMapMax, m.maxE);
  }

  function uploadRuler(cv2d) {
    if (!rulerTex) rulerTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, rulerTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cv2d);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  function uploadRulerB(cv2d) {
    if (!rulerTexB) rulerTexB = gl.createTexture();
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, rulerTexB);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cv2d);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  function uploadMark(cv2d) {
    if (!markTex) markTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, markTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cv2d);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  function uploadMarkB(cv2d) {
    if (!markTexB) markTexB = gl.createTexture();
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, markTexB);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cv2d);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  function setCamera(pos, yaw, pitch) {
    const cp = Math.cos(pitch);
    const f = [Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp];
    const right = [0, 0, 0];
    const rl = Math.hypot(f[2], f[0]) || 1;
    right[0] = -f[2] / rl; right[2] = f[0] / rl;
    const up = [
      right[1]*f[2] - right[2]*f[1],
      right[2]*f[0] - right[0]*f[2],
      right[0]*f[1] - right[1]*f[0]
    ];
    const ul = Math.hypot(up[0], up[1], up[2]) || 1;
    gl.uniform3fv(U.uEye, new Float32Array(pos));
    gl.uniform3fv(U.uCamF, new Float32Array(f));
    gl.uniform3fv(U.uCamR, new Float32Array([right[0]*TAN_HALF, 0, right[2]*TAN_HALF]));
    gl.uniform3fv(U.uCamU, new Float32Array([up[0]/ul*TAN_HALF, up[1]/ul*TAN_HALF, up[2]/ul*TAN_HALF]));
  }

  function resizeBase() {
    const cap = Math.min(1, MAX_W / Math.max(1, innerWidth));
    const w = Math.max(2, Math.floor(innerWidth * cap));
    const h = Math.max(2, Math.floor(innerHeight * cap));
    if (w !== baseW || h !== baseH) {
      baseW = w; baseH = h;
      canvas.width = w; canvas.height = h;
      gl.viewport(0, 0, w, h);
    }
  }

  /* 设置面板调用：改完立即生效（下一帧就用新参数） */
  function setQuality(q) {
    if (q.refl != null) QUA.refl = q.refl ? 1 : 0;
    if (q.exp != null) QUA.exp = q.exp;
  }
  function getQuality() { return Object.assign({}, QUA); }

  function render(cam) {
    resizeBase();
    gl.uniform2f(U.uRes, baseW, baseH);
    gl.uniform1i(U.uRefl, QUA.refl | 0);
    gl.uniform1f(U.uExp, QUA.exp);
    setCamera(cam.pos, cam.yaw, cam.pitch);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  return { init, setScene, setSelect, setLedColors, uploadMap, uploadRuler, uploadRulerB, uploadMark, uploadMarkB,
           render, setQuality, getQuality, fail,
           gpuMapOk: ensureGpuMap, renderGpuMap };
})();