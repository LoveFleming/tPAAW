// studio-art-vision.mjs — v5 真視覺審查（可降級）
//
// 2026-12-28 v5：My Studio 的即興創作不再「只看 JSON 猜像不像」。
//   1) 用伺服器端最小 SVG builder（重用 validator 之後的資料）把作品畫成 640×400 SVG
//   2) Playwright（devDependency 已有）在獨立 context 截 PNG：全圖 / 128px 縮圖 / 黑色剪影
//   3) 用 OpenAI 相容 vision 內容（messages[].content = [text, image_url]）打 callProjectLLM
//   4) 拿不到或被環境關掉 → 回 { ok:false, vision:"unavailable" }，route 會退回 v4 文字自我審查，
//      並且在 meta 裡明講，不冒充做過。
//
// 安全邊界不變：這裡只讀「清理後的資料」（basic shapes + procedural 參數），
// 不對模型輸出的任何字串做 eval / new Function / innerHTML 以外的解讀。
import { contentToText, getVisionModel, isVisionModel } from "./vision-content.mjs";
import { callProjectLLM } from "../routes/coding-helpers.mjs";

// ── 環境旋鈕 ────────────────────────────────────────────────────
export const visionEnabled = () => process.env.PAAW_STUDIO_ART_VISION !== "0";
const RENDER_TIMEOUT_MS = (() => {
  const v = Number(process.env.PAAW_STUDIO_ART_VISION_RENDER_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 25_000;
})();
const VISION_TIMEOUT_MS = (() => {
  const v = Number(process.env.PAAW_STUDIO_ART_VISION_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 60_000;
})();

// ── 幾何小工具（與 UI 的 studioArt.tsx 同一組公式）─────────────────
const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const mul = (a, s) => [a[0] * s, a[1] * s];
const lerpP = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const lenV = (a) => Math.hypot(a[0], a[1]) || 1e-6;
const norm = (a) => mul(a, 1 / lenV(a));
export function cubicAt(p0, c1, c2, p3, u) {
  const m = 1 - u;
  const a = m * m * m, b = 3 * m * m * u, c = 3 * m * u * u, d = u * u * u;
  return [
    a * p0[0] + b * c1[0] + c * c2[0] + d * p3[0],
    a * p0[1] + b * c1[1] + c * c2[1] + d * p3[1],
  ];
}
const n2 = (v) => Math.round(v * 100) / 100;

/** v5.1：沿身體中線取點（依累積長度等比例）＋切線方向 — 與 UI studioArt.tsx 同一組公式 */
export function spineSample(spine, t) {
  if (!spine || spine.length < 2) return { p: [0, 0], tan: [1, 0] };
  const seg = [];
  let total = 0;
  for (let i = 1; i < spine.length; i++) {
    const L = Math.hypot(spine[i][0] - spine[i - 1][0], spine[i][1] - spine[i - 1][1]);
    seg.push(L); total += L;
  }
  const tt = Math.min(1, Math.max(0, t)) * total;
  let acc = 0;
  for (let i = 0; i < seg.length; i++) {
    if (acc + seg[i] >= tt || i === seg.length - 1) {
      const L = seg[i] || 1;
      const u = Math.min(1, Math.max(0, (tt - acc) / L));
      const p0 = spine[i], p1 = spine[i + 1];
      return { p: [p0[0] + (p1[0] - p0[0]) * u, p0[1] + (p1[1] - p0[1]) * u], tan: [(p1[0] - p0[0]) / L, (p1[1] - p0[1]) / L] };
    }
    acc += seg[i];
  }
  return { p: spine[spine.length - 1], tan: [1, 0] };
}

/** v5.1：作品「質量中心」— 取所有非鰭元素的 bbox 中心（鰭根保底吸附用），與 UI 同一組公式 */
export function artMass(shapes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const feed = (xs, ys) => {
    for (const v of xs) { if (v < x0) x0 = v; if (v > x1) x1 = v; }
    for (const v of ys) { if (v < y0) y0 = v; if (v > y1) y1 = v; }
  };
  const walk = (list) => {
    for (const s of list) {
      if (!s || s.k === "fin" || s.k === "petals" || s.k === "chain") continue;
      if (s.k === "g") { walk(s.children || []); continue; }
      if (s.k === "circle" || s.k === "ellipse") {
        const rx = s.r ?? s.rx ?? 0, ry = s.r ?? s.ry ?? 0;
        feed([s.cx - rx, s.cx + rx], [s.cy - ry, s.cy + ry]);
      } else if (s.k === "rect") {
        feed([s.x, s.x + s.w], [s.y, s.y + s.h]);
      } else if (s.k === "line") {
        feed([s.x1, s.x2], [s.y1, s.y2]);
      } else if (typeof s.pts === "string") {
        const nums = (s.pts.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
        const xs = [], ys = [];
        for (let i = 0; i + 1 < nums.length; i += 2) { xs.push(nums[i]); ys.push(nums[i + 1]); }
        feed(xs, ys);
      } else if (typeof s.d === "string") {
        const nums = (s.d.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
        const xs = [], ys = [];
        for (let i = 0; i + 1 < nums.length; i += 2) { xs.push(nums[i]); ys.push(nums[i + 1]); }
        feed(xs, ys);
      }
    }
  };
  walk(shapes || []);
  if (!Number.isFinite(x0) || !Number.isFinite(y0)) return undefined;
  return [(x0 + x1) / 2, (y0 + y1) / 2];
}

/** 一片鰭：base（基部線段）+ a/b 兩條三次貝茲 → 主瓣 path + 鰭條（rays） */
export function finGeometry(shape, spine, mass) {
  const a = shape.a.slice(), b = shape.b.slice();
  let root = shape.root;
  if (spine && spine.length >= 2 && shape.attach !== undefined) {
    const { p, tan } = spineSample(spine, shape.attach);
    const off = shape.off ?? 0;
    root = [p[0] - tan[1] * off, p[1] + tan[0] * off];
  } else if (mass) {
    root = lerpP(root, mass, 0.45);
  }
  if ((shape.attach ?? 0) >= 0.9 && (shape.off ?? 0) !== 0) {
    root = [root[0], root[1] + shape.off * 2.6];
  }
  const tipMid = [(a[4] + b[4]) / 2, (a[5] + b[5]) / 2];
  // v5.1：鰭要「後掠」才像鰭 — 依 spine 切線把鰭往尾端掃，腹鰭/背鰭尤其明顯
  let sweepDeg = 0;
  if (spine && spine.length >= 2 && shape.attach !== undefined) {
    const off = shape.off ?? 0;
    if (off > 2) sweepDeg = 32;        // 腹側鰭：往後掃，不然會變成垂在底下的腿
    else if (off < -2) sweepDeg = 26;  // 背鰭
  }
  if (sweepDeg) {
    const { tan } = spineSample(spine, shape.attach);
    const phi = Math.atan2(tipMid[1] - root[1], tipMid[0] - root[0]);
    const th = Math.atan2(tan[1], tan[0]);
    let d = th - phi;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    const ang = (d >= 0 ? 1 : -1) * (sweepDeg * Math.PI) / 180;
    const rot = (arr) => {
      for (let i = 0; i + 1 < 6; i += 2) {
        const dx = arr[i] - root[0], dy = arr[i + 1] - root[1];
        arr[i] = root[0] + dx * Math.cos(ang) - dy * Math.sin(ang);
        arr[i + 1] = root[1] + dx * Math.sin(ang) + dy * Math.cos(ang);
      }
    };
    rot(a); rot(b);
  }
  // 長度上限：腹鰭 46、背鰭 62、尾鰭 95、其他 60 — 避免細長「腿狀」鰭
  const maxLen = (shape.attach ?? 0) >= 0.92 ? ((shape.off ?? 0) > 0 ? 74 : 98) : (shape.off ?? 0) > 2 ? 46 : (shape.off ?? 0) < -2 ? 62 : 60;
  const tipLen = Math.max(Math.hypot(a[4] - root[0], a[5] - root[1]), Math.hypot(b[4] - root[0], b[5] - root[1])) || 1;
  if (tipLen > maxLen) {
    const k = maxLen / tipLen;
    const scale = (arr) => {
      for (let i = 0; i + 1 < 6; i += 2) { arr[i] = root[0] + (arr[i] - root[0]) * k; arr[i + 1] = root[1] + (arr[i + 1] - root[1]) * k; }
    };
    scale(a); scale(b);
  }

  const axX = tipMid[0] - root[0], axY = tipMid[1] - root[1];
  const axL = Math.hypot(axX, axY) || 1;
  const half = Math.max(5, Math.min(44, (shape.base ?? 22) / 2));
  const px = (-axY / axL) * half, py = (axX / axL) * half;
  const rootA = [root[0] + px, root[1] + py];
  const rootB = [root[0] - px, root[1] - py];
  const ae = [a[4], a[5]], be = [b[4], b[5]];
  const mid = lerpP(ae, be, 0.5);
  const lobe = [
    `M ${n2(rootA[0])} ${n2(rootA[1])}`,
    `C ${n2(a[0])} ${n2(a[1])} ${n2(a[2])} ${n2(a[3])} ${n2(ae[0])} ${n2(ae[1])}`,
    `Q ${n2(mid[0])} ${n2(mid[1])} ${n2(be[0])} ${n2(be[1])}`,
    `C ${n2(b[2])} ${n2(b[3])} ${n2(b[0])} ${n2(b[1])} ${n2(rootB[0])} ${n2(rootB[1])}`,
    `L ${n2(rootA[0])} ${n2(rootA[1])} Z`,
  ].join(" ");
  const rays = shape.rays | 0;
  const out = [];
  for (let i = 0; i < rays; i++) {
    const t = rays === 1 ? 0.5 : (i + 0.5) / rays;
    const endA = cubicAt(root, [a[0], a[1]], [a[2], a[3]], ae, 0.92);
    const endB = cubicAt(root, [b[0], b[1]], [b[2], b[3]], be, 0.92);
    let end = lerpP(endA, endB, t);
    end = lerpP(end, root, 0.07); // 末端往內縮，不會戳出主瓣
    const ctrlA = cubicAt(root, [a[0], a[1]], [a[2], a[3]], ae, 0.45);
    const ctrlB = cubicAt(root, [b[0], b[1]], [b[2], b[3]], be, 0.45);
    const ctrl = lerpP(ctrlA, ctrlB, t);
    const from = lerpP(rootA, rootB, t);
    out.push({
      t,
      d: `M ${n2(from[0])} ${n2(from[1])} Q ${n2(ctrl[0])} ${n2(ctrl[1])} ${n2(end[0])} ${n2(end[1])}`,
      w: (shape.width || 0.7) * (i % 2 === 0 ? 1.15 : 0.62),
    });
  }
  return { lobe, rays: out };
}

/** 一片花瓣（葉形貝茲）：以 (cx,cy) 為圓心，angle 徑度、長 len、寬 wide */
export function petalPath(cx, cy, angle, len, wide) {
  const dx = Math.cos(angle), dy = Math.sin(angle);
  const px = -dy, py = dx;
  const tip = [cx + dx * len, cy + dy * len];
  const w = wide * 0.5;
  const c1 = [cx + dx * len * 0.35 + px * w, cy + dy * len * 0.35 + py * w];
  const c2 = [cx + dx * len * 0.78 + px * w * 0.75, cy + dy * len * 0.78 + py * w * 0.75];
  const c3 = [cx + dx * len * 0.78 - px * w * 0.75, cy + dy * len * 0.78 - py * w * 0.75];
  const c4 = [cx + dx * len * 0.35 - px * w, cy + dy * len * 0.35 - py * w];
  return `M ${n2(cx)} ${n2(cy)} C ${n2(c1[0])} ${n2(c1[1])} ${n2(c2[0])} ${n2(c2[1])} ${n2(tip[0])} ${n2(tip[1])} C ${n2(c3[0])} ${n2(c3[1])} ${n2(c4[0])} ${n2(c4[1])} ${n2(cx)} ${n2(cy)} Z`;
}

/** 分段鏈（尾巴／藤蔓／鬍鬚）：rest pose = 一直線的漸細緞帶 */
export function chainGeometry(shape) {
  const { from, to, segs } = shape;
  const dir = sub(to, from);
  const L = lenV(dir);
  const u = norm(dir);
  const p = [-u[1], u[0]];
  const w0 = (shape.width || 4) * 0.5;
  const left = [], right = [];
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const c = add(from, mul(dir, t));
    const w = w0 * (1 - t * 0.8);
    left.push(add(c, mul(p, w)));
    right.push(add(c, mul(p, -w)));
  }
  const pts = [...left, ...right.reverse()];
  const d = `M ${pts.map(q => `${n2(q[0])} ${n2(q[1])}`).join(" L ")} Z`;
  const spine = `M ${n2(from[0])} ${n2(from[1])} L ${n2(to[0])} ${n2(to[1])}`;
  return { d, spine, length: L };
}

// ── 伺服器端最小 SVG builder（只讀清理後的資料）────────────────────
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const paintAttrs = (s, gradIds, patIds, mode) => {
  if (mode === "silhouette") {
    const strokeOnly = (!s.fill || s.fill === "none") && s.stroke && s.stroke !== "none";
    return strokeOnly
      ? `fill="none" stroke="#000" stroke-width="${n2((s.width || 1.6) * 1.5)}" stroke-linecap="round"`
      : `fill="#000" stroke="none"`;
  }
  const fill = s.fill && s.fill !== "none" ? s.fill.replace(/url\(#([A-Za-z0-9_-]+)\)/, "url(#$1)") : "none";
  const stroke = s.stroke && s.stroke !== "none" ? s.stroke : "none";
  const extra = [
    s.op !== undefined && s.op !== 1 ? `opacity="${s.op}"` : "",
    s.filter === "glow" ? `filter="url(#glow)"` : "",
  ].filter(Boolean).join(" ");
  return [
    `fill="${esc(fill)}"`,
    `stroke="${esc(stroke)}"`,
    `stroke-width="${n2(s.width || 1.6)}"`,
    `stroke-linecap="${s.cap || "round"}"`,
    `stroke-linejoin="round"`,
    extra,
  ].filter(Boolean).join(" ");
};

let __spine = null;
let __mass = null;
function buildShape(s, gradIds, patIds, mode) {
  const idAttr = s.id ? ` id="${esc(s.id)}"` : "";
  if (s.k === "g") {
    const tf = s.xf
      ? ` transform="translate(${s.xf.tx || 0} ${s.xf.ty || 0}) rotate(${s.xf.rot || 0}) scale(${s.xf.scale || 1})"`
      : "";
    const clip = s.clip ? ` clip-path="url(#clip_${s.clip})"` : "";
    const kids = (s.children || []).map(c => buildShape(c, gradIds, patIds, mode)).join("");
    return `<g${idAttr}${tf}${clip}${s.op !== undefined && s.op !== 1 ? ` opacity="${s.op}"` : ""}>${kids}</g>`;
  }
  const paint = paintAttrs(s, gradIds, patIds, mode);
  switch (s.k) {
    case "path":
      return `<path${idAttr} d="${esc(s.d)}" ${paint}/>`;
    case "circle":
      return `<circle${idAttr} cx="${s.cx}" cy="${s.cy}" r="${s.r}" ${paint}/>`;
    case "ellipse":
      return `<ellipse${idAttr} cx="${s.cx}" cy="${s.cy}" rx="${s.rx}" ry="${s.ry}" ${paint}/>`;
    case "rect":
      return `<rect${idAttr} x="${s.x}" y="${s.y}" width="${s.w}" height="${s.h}" rx="${s.rx ?? 3}" ${paint}/>`;
    case "line":
      return `<line${idAttr} x1="${s.x1}" y1="${s.y1}" x2="${s.x2}" y2="${s.y2}" ${paint}/>`;
    case "polygon":
      return `<polygon${idAttr} points="${esc(s.pts)}" ${paint}/>`;
    case "polyline":
      return `<polyline${idAttr} points="${esc(s.pts)}" ${paint}/>`;
    case "fin": {
      const g = finGeometry(s, __spine, __mass);
      const filled = !!(s.fill && s.fill !== "none");
      const membrane = mode === "silhouette"
        ? paint
        : (filled ? paint : `fill="${esc(s.stroke && s.stroke !== "none" ? s.stroke : "#333")}" fill-opacity="0.3" stroke="${esc(s.stroke || "none")}" stroke-width="${n2(s.width || 1)}" stroke-linejoin="round"`);
      const outer = `<path${idAttr} d="${esc(g.lobe)}" ${membrane}/>`;
      const rayPaint = mode === "silhouette"
        ? `fill="none" stroke="#000" stroke-width="0.8"`
        : `fill="none" stroke="${esc(s.stroke && s.stroke !== "none" ? s.stroke : "#333")}" stroke-linecap="round" opacity="${s.op ?? 1}"`;
      const rays = g.rays.map(r => `<path d="${esc(r.d)}" ${rayPaint} stroke-width="${n2(r.w * (filled ? 0.8 : 1))}"/>`).join("");
      return `<g${idAttr}>${outer}${rays}</g>`;
    }
    case "petals": {
      const parts = [];
      const ring = (count, l, w, start, op) => {
        for (let i = 0; i < count; i++) {
          const ang = (start + (i * 360) / count) * (Math.PI / 180);
          parts.push(`<path d="${esc(petalPath(s.cx, s.cy, ang, l, w))}" ${paint}${op !== 1 ? ` opacity="${op}"` : ""}/>`);
        }
      };
      const rot = s.rot || 0;
      if (s.inner && s.inner.count) {
        ring(Math.max(2, Math.min(16, s.inner.count)), s.len * (s.inner.scale || 0.6), s.wide * (s.inner.scale || 0.6), rot + 180 / Math.max(2, s.inner.count), 1);
      }
      ring(s.count, s.len, s.wide, rot, 1);
      return `<g${idAttr}>${parts.join("")}</g>`;
    }
    case "chain": {
      const g = chainGeometry(s);
      return `<g${idAttr}><path d="${esc(g.d)}" ${paint}/></g>`;
    }
    default:
      return "";
  }
}

/** 作品（清理後 v5 資料）→ 靜態 SVG 字串。size=[w,h]（預設 640×400） */
export function buildSvg(art, { mode = "normal", size = [640, 400] } = {}) {
  const grads = Array.isArray(art.grads) ? art.grads : [];
  const pats = Array.isArray(art.patterns) ? art.patterns : [];
  const gradIds = new Set(grads.map(g => g.id));
  const patIds = new Set(pats.map(p => `pat_${p.id}`));
  const isLegacy = (art.version || 4) < 5;
  const defs = [];
  for (const g of grads) {
    const stops = (g.stops || []).map(st => `<stop offset="${(st.o ?? 0) * 100}%" stop-color="${st.c}" stop-opacity="${st.op ?? 1}"/>`).join("");
    if (g.kind === "radial") {
      defs.push(`<radialGradient id="${g.id}" cx="${g.x1 ?? 0.5}" cy="${g.y1 ?? 0.5}" r="${Math.max(0.05, g.x2 ?? 0.5)}" fx="${g.x1 ?? 0.5}" fy="${g.y1 ?? 0.5}">${stops}</radialGradient>`);
    } else {
      defs.push(`<linearGradient id="${g.id}" x1="${g.x1 ?? 0}" y1="${g.y1 ?? 0}" x2="${g.x2 ?? 1}" y2="${g.y2 ?? 0}">${stops}</linearGradient>`);
    }
  }
  for (const p of pats) {
    defs.push(`<pattern id="pat_${p.id}" width="${p.w}" height="${p.h}" patternUnits="userSpaceOnUse"><path d="${esc(p.d)}" fill="none" stroke="${p.stroke || "#000"}" stroke-width="${p.width ?? 1}" opacity="${p.op ?? 1}"/></pattern>`);
  }
  defs.push(`<filter id="glow" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="1.8" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>`);
  // g.clip：把花紋限制在身體輪廓內（只允許用基本幾何形狀當 clip 來源）
  const byId = new Map();
  const indexAll = (s) => { if (s.id) byId.set(s.id, s); if (s.k === "g" && Array.isArray(s.children)) s.children.forEach(indexAll); };
  (art.shapes || []).forEach(indexAll);
  const clipGeom = (s) => {
    if (!s) return "";
    if (s.k === "path") return `<path d="${esc(s.d)}"/>`;
    if (s.k === "circle") return `<circle cx="${s.cx}" cy="${s.cy}" r="${s.r}"/>`;
    if (s.k === "ellipse") return `<ellipse cx="${s.cx}" cy="${s.cy}" rx="${s.rx}" ry="${s.ry}"/>`;
    if (s.k === "rect") return `<rect x="${s.x}" y="${s.y}" width="${s.w}" height="${s.h}" rx="${s.rx ?? 0}"/>`;
    return "";
  };
  const clipIds = new Set();
  const findClips = (s) => {
    if (s.k === "g") { if (s.clip) clipIds.add(s.clip); (s.children || []).forEach(findClips); }
  };
  (art.shapes || []).forEach(findClips);
  for (const cid of clipIds) {
    const g = clipGeom(byId.get(cid));
    if (g) defs.push(`<clipPath id="clip_${esc(cid)}">${g}</clipPath>`);
  }
  __spine = Array.isArray(art.spine) ? art.spine : null;
  __mass = artMass(art.shapes || []);
  const allShapes = art.shapes || [];
  const body = [
    ...allShapes.filter(s => s.k === "fin"),
    ...allShapes.filter(s => s.k !== "fin"),
  ].map(s => buildShape(s, gradIds, patIds, mode)).join("");
  __spine = null;
  const inner = isLegacy ? `<g transform="scale(2)">${body}</g>` : body;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size[0]}" height="${size[1]}" viewBox="0 0 320 200">${`<defs>${defs.join("")}</defs>`}${inner}</svg>`;
}

// ── Playwright 截圖（獨立 context，用完必關）────────────────────────
/**
 * @returns {Promise<{ok:true, full:Buffer, thumb:Buffer, silhouette:Buffer}|{ok:false, error:string}>}
 */
export async function renderArtImages(art) {
  let browser = null;
  const timer = setTimeout(() => { try { browser?.close(); } catch {} }, RENDER_TIMEOUT_MS + 2000);
  try {
    const { chromium } = await import("playwright");
    browser = await chromium.launch({ args: ["--disable-dev-shm-usage"] });
    const shoot = async (svg, w, h) => {
      const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
      const page = await ctx.newPage();
      try {
        await page.setContent(`<!doctype html><html><body style="margin:0;background:#ffffff">${svg}</body></html>`, { timeout: 8000 });
        const buf = await page.screenshot({ timeout: 8000 });
        return buf;
      } finally {
        await ctx.close().catch(() => {});
      }
    };
    const full = await shoot(buildSvg(art, { mode: "normal", size: [640, 400] }), 640, 400);
    const silhouette = await shoot(buildSvg(art, { mode: "silhouette", size: [640, 400] }), 640, 400);
    const thumb = await shoot(buildSvg(art, { mode: "normal", size: [128, 80] }), 128, 80);
    return { ok: true, full, silhouette, thumb };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 200) };
  } finally {
    clearTimeout(timer);
    try { await browser?.close(); } catch {}
  }
}

// ── Vision 評分 ─────────────────────────────────────────────────
const VISION_PROMPT = `你是嚴格的美術審查員（Art Critic）。你面前有兩張圖：第一張是作品全圖，第二張是同一件作品的黑色剪影。
先用一句話說出「你看到什麼」（recognized），再判斷它符不符合需求（requirement）。
評分規則：
- 先描述形狀，再評分；不要因為努力而加分。
- 剪影認不出主體、部位分離脫落（例如翅膀懸空、花瓣散開）、物體跨出畫布或被切掉、線條粗糙糊成一團 → 扣分。
- **寫意／極簡是合法風格**：主體選擇寫意簡化（例如魚不畫細鰭、只留剪影與神韻）不算結構錯誤，不要因為「鰭不夠多/不夠細」扣解剖分——只要整體剪影看得出是那個主體即可。部位「分離脫落」才扣分，部位「簡化省略」不扣。
- confidence 0–100：圖上一眼看得出需求說的主體、結構合理、有層次（漸層／花紋／明暗）才給 ≥ 70。
- anatomyIssues：結構錯誤（身體比例、部位位置、接合處）。artIssues：美感問題（配色、線條、構圖、層次）。
- approved：confidence ≥ 70 且沒有重大 anatomyIssues 才 true。
只輸出嚴格 JSON：{"recognized":"≤40字你看到什麼","confidence":0,"anatomyIssues":["≤60字"],"artIssues":["≤60字"],"approved":false}`;

function parseVisionJson(content) {
  const raw = String(content || "").trim().replace(/^```(?:json)?/i, "").replace(/```$/, "");
  const s = raw.indexOf("{"), e = raw.lastIndexOf("}");
  if (s < 0 || e <= s) return null;
  try {
    const o = JSON.parse(raw.slice(s, e + 1));
    if (!o || typeof o !== "object") return null;
    const arr = (v) => (Array.isArray(v) ? v : []).map(x => String(x || "").slice(0, 120)).filter(Boolean).slice(0, 6);
    return {
      recognized: String(o.recognized || "").slice(0, 80),
      confidence: Math.max(0, Math.min(100, Math.round(Number(o.confidence) || 0))),
      anatomyIssues: arr(o.anatomyIssues),
      artIssues: arr(o.artIssues),
      approved: o.approved === true,
    };
  } catch { return null; }
}

export function visionModelId() {
  const env = process.env.PAAW_STUDIO_ART_VISION_MODEL;
  if (env && env.trim()) return env.trim();
  return getVisionModel() || null;
}

/** 用真圖做評分；拿不到就回 { ok:false, vision:"unavailable" }（route 會降級） */
export async function reviewArtWithVision(art, { requirement, model, signal } = {}) {
  if (!visionEnabled()) return { ok: false, vision: "unavailable", error: "disabled" };
  const vm = model || visionModelId();
  if (!vm) return { ok: false, vision: "unavailable", error: "no_vision_model" };
  const imgs = await renderArtImages(art);
  if (!imgs.ok) return { ok: false, vision: "unavailable", error: `render:${imgs.error}` };
  const dataUrl = (b) => `data:image/png;base64,${b.toString("base64")}`;
  try {
    const r = await callProjectLLM({
      messages: [
        { role: "system", content: VISION_PROMPT },
        {
          role: "user",
          content: [
            { type: "text", text: `需求（requirement）：${requirement}\n上面第一張是全圖，第二張是黑色剪影。請先說你看到什麼，再給評分 JSON。` },
            { type: "image_url", image_url: { url: dataUrl(imgs.full) } },
            { type: "image_url", image_url: { url: dataUrl(imgs.silhouette) } },
          ],
        },
      ],
      temperature: 0.1,
      maxTokens: 700,
      thinking: "off",
      disableThinking: true,
      model: vm,
    }, { caller: "studio-art-vision", agentId: "studio-art-vision", maxRetries: 1, timeoutMs: VISION_TIMEOUT_MS, signal });
    if (!r || r.content == null) return { ok: false, vision: "unavailable", error: "model_unavailable", model: vm };
    const j = parseVisionJson(r.content);
    if (!j) return { ok: false, vision: "unavailable", error: "bad_json", model: vm, raw: String(r.content).slice(0, 200) };
    return { ok: true, vision: "vision", model: r.model || vm, ...j, images: { full: imgs.full, thumb: imgs.thumb, silhouette: imgs.silhouette } };
  } catch (e) {
    return { ok: false, vision: "unavailable", error: String(e?.message || e).slice(0, 160) };
  }
}

/** 只截圖（驗收／除錯用） */
export async function renderArtPngs(art) {
  return renderArtImages(art);
}

export { contentToText, isVisionModel };
