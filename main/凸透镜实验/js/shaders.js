/* ============================================================
   GLSL：全屏三角形 + 路径追踪（直接光 + 可选反射/漫反射弹射）
   弹射次数、超采样、曝光都是 uniform，可在设置面板里实时调。
   ============================================================ */
window.LSSHADER = {
  build(NB) {
    const L = window.LSC.LENS, S = window.LSC.SCR, B = window.LSC.BENCH, D = window.LSC.LED;
    const CFG = window.LSCFG || {};
    const C = CFG.color || {};
    const v3 = (c, def) => 'vec3(' + window.LSC.srgb(c || def).map(x => (+x).toFixed(5)).join(', ') + ')';

    const vs = `#version 300 es
in vec2 aPos;
void main(){ gl_Position = vec4(aPos, 0.0, 1.0); }
`;

    const fs = `#version 300 es
precision highp float;
out vec4 outColor;

uniform vec2  uRes;
uniform vec3  uEye, uCamR, uCamU, uCamF;
uniform vec3  uBMin[${NB}];
uniform vec3  uBMax[${NB}];
uniform int   uBMat[${NB}];
uniform vec3  uLeds[9];
uniform vec3  uLedCol[9];   // 每颗灯珠的颜色（已按等亮度归一）
uniform vec3  uLensA, uLensB, uLensC;
uniform int   uSel;
uniform sampler2D uMap;
uniform sampler2D uRuler;
uniform sampler2D uRulerB;
uniform sampler2D uMark;
uniform sampler2D uMarkB;
uniform float uMapMax;
uniform int   uRefl;      // 反射弹射（0/1）
uniform float uExp;       // 曝光

const float LED_L    = ${D.L.toFixed(1)};
const float LED_VIEW = ${D.VIEW.toFixed(1)};
const float LED_R    = 0.003;   // 灯珠半径（圆形）

const float LENS_R   = ${L.R};
const float LENS_AP  = ${L.AP};
const float LENS_TC  = ${L.TC};
const float LENS_Y   = ${L.Y};

const float SCR_Y0 = ${S.y0};
const float SCR_Y1 = ${S.y1};
const float SCR_Z0 = ${S.z0};
const float SCR_Z1 = ${S.z1};

const float BENCH_X0   = ${B.x0};
const float BENCH_LEN  = ${(B.x1 - B.x0).toFixed(3)};
const float BENCH_Y0   = ${B.y0};
const float BENCH_Y1   = ${B.y1};
const float CARRIER_Y1 = 0.078;
const float RAIL_V0    = 0.814815;   // 纹理中导轨面占的比例（176/216）

const float PI = 3.14159265;

/* —— 材质配色：全部来自 js/config.js 的 color —— */
const vec3 C_TABLE    = ${v3(C.table,      '#957e69')};
const vec3 C_METAL    = ${v3(C.metal,      '#8b8c90')};
const vec3 C_RAIL     = ${v3(C.rail,       '#8a8b8f')};
const vec3 C_CARRIER  = ${v3(C.carrier,    '#8f9195')};
const vec3 C_HOUSING  = ${v3(C.housing,    '#4b4b50')};
const vec3 C_SCREEN   = ${v3(C.screen,     '#f6f4ef')};
const vec3 C_SCR_BACK = ${v3(C.screenBack, '#e3e2df')};
const vec3 C_RIM      = ${v3(C.rim,        '#9d9d9f')};
const vec3 C_INK      = ${v3(C.ink,        '#ecf0f6')};
const vec3 C_SEL      = ${v3(C.selGlow,    '#9d7635')};

struct Hit { float t; vec3 p; vec3 n; int mat; };

bool hitBox(vec3 ro, vec3 rd, vec3 bmin, vec3 bmax, inout Hit h, int mat){
  vec3 inv = 1.0 / rd;
  vec3 t0 = (bmin - ro) * inv;
  vec3 t1 = (bmax - ro) * inv;
  vec3 ts = min(t0, t1);
  vec3 tb = max(t0, t1);
  float tn = max(max(ts.x, ts.y), ts.z);
  float tf = min(min(tb.x, tb.y), tb.z);
  if (tn > tf || tf < 1e-4) return false;
  float t = tn > 1e-4 ? tn : tf;
  if (t >= h.t) return false;
  vec3 p = ro + rd * t;
  vec3 c  = (bmin + bmax) * 0.5;
  vec3 hs = (bmax - bmin) * 0.5;
  vec3 d  = (p - c) / hs;
  vec3 ad = abs(d);
  vec3 n;
  if (ad.x >= ad.y && ad.x >= ad.z) n = vec3(sign(d.x), 0.0, 0.0);
  else if (ad.y >= ad.z)           n = vec3(0.0, sign(d.y), 0.0);
  else                             n = vec3(0.0, 0.0, sign(d.z));
  h.t = t; h.p = p; h.n = n; h.mat = mat;
  return true;
}

/* 两片球面镜冠 + 一圈磨边 */
bool hitLens(vec3 ro, vec3 rd, float tmax, inout Hit h){
  float best = tmax;
  vec3 bp = vec3(0.0), bn = vec3(0.0);
  bool found = false;
  int hitMat = 4;

  for (int side = 0; side < 2; side++){
    vec3 c = side == 0 ? uLensA : uLensB;
    float apex = side == 0 ? (uLensA.x + LENS_R) : (uLensB.x - LENS_R);
    vec3 oc = ro - c;
    float b  = dot(oc, rd);
    float cc = dot(oc, oc) - LENS_R * LENS_R;
    float hh = b*b - cc;
    if (hh < 0.0) continue;
    float s = sqrt(hh);
    for (int k = 0; k < 2; k++){
      float t = k == 0 ? -b - s : -b + s;
      if (t <= 1e-4 || t >= best) continue;
      vec3 p = ro + rd * t;
      if (abs(p.x - apex) > LENS_TC) continue;
      if (length(p.yz - vec2(LENS_Y, 0.0)) > LENS_AP) continue;
      best = t; bp = p; bn = normalize(p - c); found = true; hitMat = 4; break;
    }
  }

  vec2 d2 = rd.yz;
  float a2 = dot(d2, d2);
  if (a2 > 1e-9){
    vec2 o2 = ro.yz - uLensC.yz;
    float b2 = dot(o2, d2);
    float c2 = dot(o2, o2) - LENS_AP * LENS_AP;
    float h2 = b2*b2 - a2*c2;
    if (h2 >= 0.0){
      float t2 = (-b2 - sqrt(h2)) / a2;
      if (t2 > 1e-4 && t2 < best){
        vec3 p = ro + rd * t2;
        if (abs(p.x - uLensC.x) <= LENS_TC * 0.5){
          best = t2; bp = p;
          bn = normalize(vec3(0.0, p.y - uLensC.y, p.z - uLensC.z));
          found = true; hitMat = 5;
        }
      }
    }
  }

  if (found){ h.t = best; h.p = bp; h.n = bn; h.mat = hitMat; }
  return found;
}

bool raycast(vec3 ro, vec3 rd, bool withLens, out Hit h){
  h.t = 1e9; h.mat = -1;
  if (abs(rd.y) > 1e-6){
    float t = -ro.y / rd.y;
    if (t > 1e-4 && t < h.t){ h.t = t; h.p = ro + rd*t; h.n = vec3(0,1,0); h.mat = 0; }
  }
  for (int i = 0; i < ${NB}; i++) hitBox(ro, rd, uBMin[i], uBMax[i], h, uBMat[i]);
  if (withLens) hitLens(ro, rd, h.t, h);
  return h.mat >= 0;
}

bool occluded(vec3 ro, vec3 rd, float maxT){
  Hit h;
  // 透镜也算遮挡：穿过镜片的光被折射汇聚成实像，不再直射到屏上
  return raycast(ro, rd, true, h) && h.t < maxT;
}

vec3 directLight(vec3 p, vec3 n, vec3 alb){
  vec3 sum = vec3(0.0);
  for (int i = 0; i < 9; i++){
    vec3 d = uLeds[i] - p;
    float d2 = dot(d, d);
    if (d2 < 1e-6) continue;
    float dist = sqrt(d2);
    vec3 l = d / dist;
    float cosP = dot(n, l);
    if (cosP <= 0.0) continue;
    float cosL = max(-l.x, 0.0);
    if (cosL <= 0.0) continue;
    if (occluded(p + n * 1e-4, l, dist - 3e-4)) continue;
    sum += uLedCol[i] * LED_L * (0.006 * 0.006) * cosP * cosL / d2;
  }
  return alb * sum / PI;
}

/* 导轨：两条长侧面各有一条刻度尺，前后方向互为镜像 */
vec3 shadeRail(Hit h){
  vec3 base = directLight(h.p, h.n, C_RAIL);
  if (abs(h.n.z) > 0.5){
    bool front = h.p.z > 0.0;
    float u = (h.p.x - BENCH_X0) / BENCH_LEN;
    if (!front) u = 1.0 - u;
    float v = (h.p.y - BENCH_Y0) / (BENCH_Y1 - BENCH_Y0) * RAIL_V0;
    vec2 uv = vec2(clamp(u, 0.0, 1.0), clamp(v, 0.0, 1.0));
    float ink = front ? texture(uRuler, uv).r : texture(uRulerB, uv).r;
    base = mix(base, C_INK * 0.40, ink * 0.85);
    vec4 mk = front ? texture(uMark, uv) : texture(uMarkB, uv);
    base = mix(base, mk.rgb, mk.a);
  }
  return base;
}

vec3 shadeSurface(Hit h, vec3 rd){
  if (h.mat == 3){
    if (h.n.x < -0.5){
      vec2 uv = vec2((h.p.z - SCR_Z0) / (SCR_Z1 - SCR_Z0),
                     (h.p.y - SCR_Y0) / (SCR_Y1 - SCR_Y0));
      vec3 e = texture(uMap, uv).rgb * uMapMax;   // 光照图本身带颜色
      // 光屏正面 = 灯珠的直接照射（不经过透镜的那部分光）+ 透镜汇聚成的像
      return directLight(h.p, h.n, C_SCREEN) + C_SCREEN / PI * e;
    }
    return directLight(h.p, h.n, C_SCR_BACK);
  }
  if (h.mat == 2){
    if (h.n.x > 0.5){
      for (int i = 0; i < 9; i++){
        if (length(h.p.yz - uLeds[i].yz) <= LED_R)      // 圆形灯珠
          return uLedCol[i] * LED_VIEW;
      }
    }
    return directLight(h.p, h.n, C_HOUSING);
  }
  if (h.mat == 6) return shadeRail(h);
  if (h.mat >= 7 && h.mat <= 9){
    vec3 base = directLight(h.p, h.n, C_CARRIER);
    if (h.mat == uSel) base += C_SEL * (0.45 + 0.55 * max(h.n.y, 0.0));
    if (abs(h.n.z) > 0.5){                       // 滑块侧面：坐标条
      bool front = h.p.z > 0.0;
      float u = (h.p.x - BENCH_X0) / BENCH_LEN;
      if (!front) u = 1.0 - u;
      float v = RAIL_V0 + (h.p.y - BENCH_Y1) / (CARRIER_Y1 - BENCH_Y1) * (1.0 - RAIL_V0);
      vec4 lab = front ? texture(uMark, vec2(u, v)) : texture(uMarkB, vec2(u, v));
      base = mix(base, lab.rgb, lab.a);
    }
    return base;
  }
  if (h.mat == 1) return directLight(h.p, h.n, C_METAL);
  return directLight(h.p, h.n, C_TABLE);
}

/* 玻璃：只算透射部分，反射交给弹射循环继续追 */
vec3 glassTransmit(Hit h, vec3 rd, vec3 n){
  vec3 inDir = refract(rd, n, 1.0 / 1.5);
  if (dot(inDir, inDir) < 0.5) return vec3(0.0);

  float apexA = uLensA.x + LENS_R;         // 右表面（凸向 +x）顶点
  float apexB = uLensB.x - LENS_R;         // 左表面（凸向 -x）顶点
  bool onA = abs(h.p.x - apexA) < abs(h.p.x - apexB);
  vec3 cOut = onA ? uLensB : uLensA;       // 从另一片球面射出
  vec3 oc = h.p - cOut;
  float b  = dot(oc, inDir);
  float cc = dot(oc, oc) - LENS_R * LENS_R;
  float hh = b*b - cc;
  if (hh < 0.0) return vec3(0.0);
  float t = -b + sqrt(hh);
  if (t <= 1e-6) return vec3(0.0);
  vec3 p2 = h.p + inDir * t;
  float apex2 = onA ? apexB : apexA;
  if (abs(p2.x - apex2) > LENS_TC) return vec3(0.0);
  if (length(p2.yz - vec2(LENS_Y, 0.0)) > LENS_AP) return vec3(0.0);

  vec3 n2 = normalize(p2 - cOut);
  if (dot(n2, inDir) > 0.0) n2 = -n2;
  vec3 outDir = refract(inDir, n2, 1.5);
  if (dot(outDir, outDir) < 0.5) return vec3(0.0);

  Hit h2;
  if (raycast(p2 + outDir * 2e-4, outDir, false, h2)) return shadeSurface(h2, outDir) * 0.96;
  return vec3(0.0);
}

vec3 shadeRim(Hit h, vec3 rd){
  vec3 n = h.n;
  if (dot(n, rd) > 0.0) n = -n;
  float cosT = clamp(dot(-rd, n), 0.0, 1.0);
  float fres = 0.06 + 0.94 * pow(1.0 - cosT, 4.0);
  vec3 refl = vec3(0.0);
  vec3 rr = reflect(rd, n);
  Hit hr;
  if (raycast(h.p + n * 1e-4, rr, false, hr)) refl = shadeSurface(hr, rr);
  vec3 body = directLight(h.p, n, C_RIM);
  return refl * (0.35 + 0.65 * fres) + body * 0.8;
}

/* ================= 路径追踪（直接光 + 玻璃反射链） ================= */
vec3 tracePath(vec3 ro, vec3 rd){
  vec3 acc = vec3(0.0);
  vec3 thr = vec3(1.0);
  int reflLeft = uRefl;

  for (int i = 0; i < 6; i++){
    Hit h;
    if (!raycast(ro, rd, true, h)) break;

    if (h.mat == 4){                       // 玻璃：菲涅耳拆分
      vec3 n = h.n;
      if (dot(n, rd) > 0.0) n = -n;
      float cosT = clamp(dot(-rd, n), 0.0, 1.0);
      float fres = 0.04 + 0.96 * pow(1.0 - cosT, 5.0);

      acc += thr * glassTransmit(h, rd, n) * (1.0 - fres);

      if (reflLeft <= 0) break;
      thr *= fres;
      ro = h.p + n * 1e-4;
      rd = reflect(rd, n);
      reflLeft--;
      continue;
    }

    if (h.mat == 5){ acc += thr * shadeRim(h, rd); break; }

    acc += thr * shadeSurface(h, rd);
    break;
  }
  return acc;
}

void main(){
  // 每像素一条光线（不做抗锯齿）；画面精度由光屏光路图的网格决定
  vec2 p = (2.0 * gl_FragCoord.xy - uRes) / uRes.y;
  vec3 rd = normalize(uCamF + uCamR * p.x + uCamU * p.y);
  vec3 acc = tracePath(uEye, rd);
  acc *= uExp;
  vec3 x = clamp((acc * (2.51 * acc + 0.03)) / (acc * (2.43 * acc + 0.59) + 0.14), 0.0, 1.0);
  outColor = vec4(pow(x, vec3(1.0 / 2.2)), 1.0);
}
`;

    return { vs, fs };
  },

  /* ------------------------------------------------------------
     光屏光路图（GPU 版）
     把屏幕每个纹素"经透镜汇聚后落到该点的灯珠光"算成能量值。
     公式与 js/optics.js 的 rowBand 逐项对应（采样点用同样的径向分层 + Halton(2)），
     输出 RGBA16F 原始能量，主着色器按 uMapMax = 1 直接用，不再做归一化。
     ------------------------------------------------------------ */
  buildMap() {
    const L = window.LSC.LENS, S = window.LSC.SCR, D = window.LSC.LED;

    const vs = `#version 300 es
in vec2 aPos;
void main(){ gl_Position = vec4(aPos, 0.0, 1.0); }
`;

    const fs = `#version 300 es
precision highp float;
out vec4 outColor;

uniform vec2  uRes;          // 光路图尺寸 W × H
uniform vec3  uLensA, uLensB;
uniform float uScrX, uLedX;
uniform int   uSamples;
uniform vec3  uLeds[9];
uniform vec3  uLedCol[9];

const float LENS_R  = ${L.R};
const float LENS_AP = ${L.AP};
const float LENS_TC = ${L.TC};
const float LENS_Y  = ${L.Y};

const float SCR_Y0 = ${S.y0};
const float SCR_Y1 = ${S.y1};
const float SCR_Z0 = ${S.z0};
const float SCR_Z1 = ${S.z1};

const float LED_L  = ${D.L.toFixed(1)};
const float LED_R  = 0.003;
const float PI     = 3.14159265;
const float ETA_IN  = 1.0 / 1.5;   // 空气 → 玻璃
const float ETA_OUT = 1.5;         // 玻璃 → 空气

/* Halton(base 2)：与 CPU 的位循环同序列 */
float halton2(int i){
  float f = 0.5, r = 0.0;
  for (int k = 0; k < 16; k++){
    if (i <= 0) break;
    r += f * float(i - (i / 2) * 2);
    i /= 2;
    f *= 0.5;
  }
  return r;
}

void main(){
  float sz = SCR_Z0 + (gl_FragCoord.x / uRes.x) * (SCR_Z1 - SCR_Z0);
  float sy = SCR_Y0 + (gl_FragCoord.y / uRes.y) * (SCR_Y1 - SCR_Y0);
  vec3 sp = vec3(uScrX, sy, sz);

  float N = float(uSamples);
  float apArea = PI * LENS_AP * LENS_AP;
  vec3 acc = vec3(0.0);

  for (int k = 0; k < 128; k++){
    if (k >= uSamples) break;

    float rr = sqrt((float(k) + 0.5) / N) * LENS_AP * 0.985;
    float th = halton2(k + 1) * (2.0 * PI);
    vec3 p = vec3(uLensA.x + sqrt(LENS_R * LENS_R - rr * rr),
                  LENS_Y + rr * cos(th),
                  rr * sin(th));

    vec3 dv = p - sp;
    float dist = length(dv);
    if (dist < 1e-9) continue;
    vec3 d = dv / dist;

    /* 右表面（靠光屏一侧）折射进玻璃 */
    vec3 nA = normalize(p - uLensA);
    if (dot(nA, d) > 0.0) nA = -nA;
    float cosI = -dot(nA, d);
    float kk = 1.0 - ETA_IN * ETA_IN * (1.0 - cosI * cosI);
    if (kk < 0.0) continue;
    float ff = ETA_IN * cosI - sqrt(kk);
    vec3 g = ETA_IN * d + ff * nA;

    /* 在玻璃里走到左表面 */
    vec3 oc = p - uLensB;
    float b = dot(oc, g);
    float cc = dot(oc, oc) - LENS_R * LENS_R;
    float hh = b * b - cc;
    if (hh < 0.0) continue;
    float te = -b + sqrt(hh);
    if (te <= 1e-9) continue;
    vec3 q = p + g * te;
    if (abs(q.x - (uLensB.x - LENS_R)) > LENS_TC) continue;
    if (length(q.yz - vec2(LENS_Y, 0.0)) > LENS_AP) continue;

    /* 左表面折射出玻璃 */
    vec3 nB = normalize(q - uLensB);
    if (dot(nB, g) > 0.0) nB = -nB;
    cosI = -dot(nB, g);
    kk = 1.0 - ETA_OUT * ETA_OUT * (1.0 - cosI * cosI);
    if (kk < 0.0) continue;
    ff = ETA_OUT * cosI - sqrt(kk);
    vec3 e = ETA_OUT * g + ff * nB;
    if (e.x >= -1e-9) continue;

    /* 落到灯板上，命中的圆灯珠才发光 */
    float tLED = (uLedX - q.x) / e.x;
    if (tLED <= 0.0) continue;
    vec3 hp = q + e * tLED;

    for (int i = 0; i < 9; i++){
      vec2 dd = hp.yz - uLeds[i].yz;
      if (dot(dd, dd) <= LED_R * LED_R){
        float cosS = max(-d.x, 0.0);
        float cosL = max(-e.x, 0.0);
        acc += uLedCol[i] * (LED_L * cosS * cosL * apArea / (dist * dist) / N);
        break;
      }
    }
  }

  outColor = vec4(acc, 1.0);
}
`;

    return { vs, fs };
  }
};