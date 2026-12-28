/**
 * StudioArt v4 — My Studio「會動的小作品」渲染器（2026-12-28）
 *
 * Fleming 的要求：作品不是一張靜態圖、也不是跳出新視窗才看得到，
 * 而是直接活在場景畫面上、自己一直動（像 GIF／小程式），並且會回應選擇。
 * v4 升級：即興插畫家（貝茲曲線＋分部位的形狀）＋動畫設計師（複雜動態）＋故事創作者，
 *          所以渲染器要支援 群組／漸層／發光／巢狀 與新的動畫種類。
 *
 * 安全邊界（不變）：模型只給「資料」（基本圖形＋動態種類），
 * 這裡自己組 SVG、自己用 Web Animations API 跑動畫。
 * 不接受 HTML 字串、SVG 標記、內嵌樣式、事件屬性、外部 URL 或任何程式碼。
 *
 * 座標系：v5 起 320 × 200（原點左上）；v2.1/v3/v4 舊作品以 scale(2) 等比放大，照樣重播。
 *
 * v5（2026-12-28）程序化繪圖：fin（鰭）／petals（花瓣）／chain（分段鏈）由資料描述、
 * renderer 自己算幾何；motions 三層：global path（WAAPI offset-path）＋ local/secondary
 * （單一 rAF loop 管 fin／chain／bloom／breath）。全程不執行模型提供的任何程式碼。
 */

import React, { useEffect, useId, useMemo, useRef } from "react";

export type Pt = [number, number];

export interface ArtMotion {
  target?: string;
  kind: "path" | "fin" | "bloom" | "chain" | "breath";
  d?: string;
  dur?: number;
  delay?: number;
  iter?: "loop" | "once";
  speed?: number;
  amp?: number;
  ampX?: number;
  ampY?: number;
  rot?: number;
  lag?: number;
  spread?: number;
}

export interface ArtPattern {
  id: string;
  w: number;
  h: number;
  d: string;
  stroke?: string;
  width?: number;
  op?: number;
}

export type AnimKind =
  | "draw" | "pulse" | "float" | "spin" | "sway" | "drift" | "fade"
  | "flap" | "grow" | "flicker";
export type AnimEasing = "linear" | "ease" | "ease-in-out" | "sine" | "spring";
export type AnimIter = "loop" | "once" | "alternate";
export type AnimOrigin = "l" | "r" | "c" | "t" | "b";

export interface ArtAnim {
  kind: AnimKind;
  dur?: number;
  delay?: number;
  easing?: AnimEasing;
  iter?: AnimIter;
  amp?: number;
  orig?: AnimOrigin;
}

export interface ArtGradStop { o?: number; c: string; op?: number }
export interface ArtGrad {
  id: string;
  kind?: "linear" | "radial";
  x1?: number; y1?: number; x2?: number; y2?: number;
  stops: ArtGradStop[];
}

export type ArtMood = "warm" | "calm" | "bright";
export interface ArtChoice { label: string; result: string; mood?: ArtMood }
export interface ArtStoryBeat { beat: string; at: number }
export interface ArtXf { tx?: number; ty?: number; rot?: number; scale?: number }

interface Paint {
  id?: string;
  op?: number;
  anim?: ArtAnim;
  stroke?: string;
  width?: number;
  fill?: string;
  cap?: "round" | "butt";
  filter?: "glow";
}
/** v3 舊資料用 color 當描邊色；normalizeArt 會轉成 stroke */
interface LegacyPaint { color?: string }

export type ArtShape =
  | ({ k: "fin"; root: Pt; a: number[]; b: number[]; rays: number
      /** v5.1：貼在 spine 的哪一點（0=頭端 1=尾端）；有給就忽略 root */
      attach?: number
      /** v5.1：沿 spine 法線的位移（頭→尾方向右轉為正；魚頭朝右時 + 往下、- 往上） */
      off?: number
      /** v5.1：鰭的基部寬度（預設 22）— 讓鰭「貼著身體長出來」而不是單點插上 */
      base?: number } & Paint)
  | ({ k: "petals"; cx: number; cy: number; count: number; len: number; wide: number; rot?: number; inner?: { count?: number; len?: number; scale?: number } } & Paint)
  | ({ k: "chain"; from: Pt; to: Pt; segs: number } & Paint)
  | ({ k: "path"; d: string } & Paint & LegacyPaint)
  | ({ k: "circle"; cx: number; cy: number; r: number } & Paint & LegacyPaint)
  | ({ k: "ellipse"; cx: number; cy: number; rx: number; ry: number } & Paint & LegacyPaint)
  | ({ k: "rect"; x: number; y: number; w: number; h: number; rx?: number } & Paint & LegacyPaint)
  | ({ k: "line"; x1: number; y1: number; x2: number; y2: number } & Paint & LegacyPaint)
  | ({ k: "polygon" | "polyline"; pts: string } & Paint & LegacyPaint)
  | ({ k: "g"; xf?: ArtXf; clip?: string; children: ArtShape[]; id?: string; op?: number; anim?: ArtAnim });

export interface Art {
  title: string;
  /** v5.1：身體中線（頭端 → 尾端）。鰭用它當依附點，永遠不會浮空 */
  spine?: Pt[];
  /** v5.2：作品在畫面的位置與大小（中心點百分比 + 寬度百分比），由 LLM 決定 */
  place?: { x: number; y: number; w: number };
  note: string;
  shapes: ArtShape[];
  choices: ArtChoice[];
  version?: 3 | 4 | 5;
  story?: ArtStoryBeat[];
  grads?: ArtGrad[];
  patterns?: ArtPattern[];
  motions?: ArtMotion[];
}

/** v5 程序化幾何（與 server 端 lib/studio-art-vision.mjs 同一組公式） */
const n2 = (v: number) => Math.round(v * 100) / 100;
const lerpP = (a: Pt, b: Pt, t: number): Pt => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
export function cubicAt(p0: Pt, c1: Pt, c2: Pt, p3: Pt, u: number): Pt {
  const m = 1 - u;
  const a = m * m * m, b = 3 * m * m * u, c = 3 * m * u * u, d = u * u * u;
  return [a * p0[0] + b * c1[0] + c * c2[0] + d * p3[0], a * p0[1] + b * c1[1] + c * c2[1] + d * p3[1]];
}
/** 每點可被 sway(p, u, t) 偏移：u=0 在根部（不動）、u=1 在末端 */
type SwayFn = (p: Pt, u: number, t: number) => Pt;
const noSway: SwayFn = (p) => p;

/** v5.1：沿身體中線取點（依累積長度等比例）＋該處切線方向 */
export function spineSample(spine: Pt[] | undefined, t: number): { p: Pt; tan: Pt } {
  if (!spine || spine.length < 2) return { p: [0, 0], tan: [1, 0] };
  const seg: number[] = [];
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

/** v5.1：作品「質量中心」— 取所有非鰭元素的 bbox 中心（鰭根保底吸附用） */
export function artMass(shapes: any[]): Pt | undefined {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const feed = (xs: number[], ys: number[]) => {
    for (const v of xs) { if (v < x0) x0 = v; if (v > x1) x1 = v; }
    for (const v of ys) { if (v < y0) y0 = v; if (v > y1) y1 = v; }
  };
  const walk = (list: any[]) => {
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
        const xs: number[] = [], ys: number[] = [];
        for (let i = 0; i + 1 < nums.length; i += 2) { xs.push(nums[i]); ys.push(nums[i + 1]); }
        feed(xs, ys);
      } else if (typeof s.d === "string") {
        const nums = (s.d.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
        const xs: number[] = [], ys: number[] = [];
        for (let i = 0; i + 1 < nums.length; i += 2) { xs.push(nums[i]); ys.push(nums[i + 1]); }
        feed(xs, ys);
      }
    }
  };
  walk(shapes || []);
  if (!Number.isFinite(x0) || !Number.isFinite(y0)) return undefined;
  return [(x0 + x1) / 2, (y0 + y1) / 2];
}

export function finGeometry(s: Extract<ArtShape, { k: "fin" }>, sway: SwayFn = noSway, spine?: Pt[], mass?: Pt) {
  const a = s.a.slice(), b = s.b.slice();
  // v5.1：鰭根不交給模型亂放 — 有 spine 就用 attach 鎖在身體中線上（+ off 往體表推）
  let root = s.root as Pt;
  if (spine && spine.length >= 2 && s.attach !== undefined) {
    const { p, tan } = spineSample(spine, s.attach);
    // 尾鰭（attach≈1）常兩片疊在同一點 → 把上下兩葉再拉開，才看得出「雙尾」
    const off = s.off ?? 0;
    root = [p[0] - tan[1] * off, p[1] + tan[0] * off];
  } else if (mass) {
    // 沒有 spine 的保底：把鰭根往身體質量中心拉（鰭畫在身體後面 → 基部被蓋住就不會懸空）
    root = lerpP(root, mass, 0.45);
  }
  // 尾鰭上下兩葉常疊在同一點 → 依 off 正負把兩葉拉開（有 spine／沒 spine 都生效）
  if ((s.attach ?? 0) >= 0.9 && (s.off ?? 0) !== 0) {
    root = [root[0], root[1] + (s.off as number) * 2.6];
  }
  const tipMid: Pt = [(a[4] + b[4]) / 2, (a[5] + b[5]) / 2];
  // v5.1b：模型常把 a/b 的尖端寫成同一點 → 鰭退化成一條細線（看起來像脫落的鬚）。
  // 偵測到就自己張開成扇形：以原軸線為中心、左右各張 spread、兩尖一長一短。
  {
    const tipA: Pt = [a[4], a[5]], tipB: Pt = [b[4], b[5]];
    const gap = Math.hypot(tipA[0] - tipB[0], tipA[1] - tipB[1]);
    const len0 = Math.hypot(tipMid[0] - root[0], tipMid[1] - root[1]) || 1;
    if (gap < Math.max(9, len0 * 0.28)) {
      const baseW = s.base ?? 22;
      const half = Math.max(0.30, Math.min(0.95, Math.atan((baseW * 0.85) / Math.max(10, len0))));
      const ang0 = Math.atan2(tipMid[1] - root[1], tipMid[0] - root[0]);
      const mk = (ang: number, L: number) => {
        const c1: Pt = [root[0] + Math.cos(ang) * L * 0.30, root[1] + Math.sin(ang) * L * 0.30];
        const c2: Pt = [root[0] + Math.cos(ang) * L * 0.74, root[1] + Math.sin(ang) * L * 0.74];
        const tipP: Pt = [root[0] + Math.cos(ang) * L, root[1] + Math.sin(ang) * L];
        return [c1[0], c1[1], c2[0], c2[1], tipP[0], tipP[1]];
      };
      const na = mk(ang0 - half, len0 * 1.02);
      const nb = mk(ang0 + half, len0 * 0.84);
      for (let i = 0; i < 6; i++) { a[i] = na[i]; b[i] = nb[i]; }
    }
  }

  // v5.1：鰭要「後掠」才像鰭 — 依 spine 切線把鰭往尾端掃，腹鰭/背鰭尤其明顯
  let sweepDeg = 0;
  if (spine && spine.length >= 2 && s.attach !== undefined) {
    const off = s.off ?? 0;
    if (off > 2) sweepDeg = 32;        // 腹側鰭：往後掃，不然會變成垂在底下的腿
    else if (off < -2) sweepDeg = 26;  // 背鰭
  }
  if (sweepDeg) {
    const { tan } = spineSample(spine!, s.attach!);
    const phi = Math.atan2(tipMid[1] - root[1], tipMid[0] - root[0]);
    const th = Math.atan2(tan[1], tan[0]);
    let d = th - phi;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    const ang = (d >= 0 ? 1 : -1) * (sweepDeg * Math.PI) / 180;
    const rot = (arr: number[]) => {
      for (let i = 0; i + 1 < 6; i += 2) {
        const dx = arr[i] - root[0], dy = arr[i + 1] - root[1];
        arr[i] = root[0] + dx * Math.cos(ang) - dy * Math.sin(ang);
        arr[i + 1] = root[1] + dx * Math.sin(ang) + dy * Math.cos(ang);
      }
    };
    rot(a); rot(b);
  }
  // 長度上限：腹鰭 46、背鰭 62、尾鰭 95、其他 60 — 避免細長「腿狀」鰭
  const maxLen = (s.attach ?? 0) >= 0.92 ? ((s.off ?? 0) > 0 ? 74 : 98) : (s.off ?? 0) > 2 ? 46 : (s.off ?? 0) < -2 ? 62 : 60;
  const tipLen = Math.max(Math.hypot(a[4] - root[0], a[5] - root[1]), Math.hypot(b[4] - root[0], b[5] - root[1])) || 1;
  if (tipLen > maxLen) {
    const k = maxLen / tipLen;
    const scale = (arr: number[]) => {
      for (let i = 0; i + 1 < 6; i += 2) { arr[i] = root[0] + (arr[i] - root[0]) * k; arr[i + 1] = root[1] + (arr[i + 1] - root[1]) * k; }
    };
    scale(a); scale(b);
  }

  // 基部：過 root、垂直於「root → 鰭尖中點」的一條線段。鰭是從這條base長出來的，
  // 再配合「鰭畫在身體後面」→ 接點一定被身體輪廓蓋住，不可能出現懸空縫隙。
  const axX = tipMid[0] - root[0], axY = tipMid[1] - root[1];
  const axL = Math.hypot(axX, axY) || 1;
  const half = Math.max(5, Math.min(44, (s.base ?? 22) / 2));
  const px = (-axY / axL) * half, py = (axX / axL) * half;
  const rootA: Pt = [root[0] + px, root[1] + py];
  const rootB: Pt = [root[0] - px, root[1] - py];
  const ae = sway([a[4], a[5]], 1, 1);
  const be = sway([b[4], b[5]], 1, 1);
  const mid = sway(lerpP(ae, be, 0.5), 1.06, 0.5);
  const c1 = sway([a[0], a[1]], 0.35, 0.2);
  const c2 = sway([a[2], a[3]], 0.75, 0.8);
  const c3 = sway([b[2], b[3]], 0.75, 0.8);
  const c4 = sway([b[0], b[1]], 0.35, 0.2);
  const lobe = `M ${n2(rootA[0])} ${n2(rootA[1])} C ${n2(c1[0])} ${n2(c1[1])} ${n2(c2[0])} ${n2(c2[1])} ${n2(ae[0])} ${n2(ae[1])} Q ${n2(mid[0])} ${n2(mid[1])} ${n2(be[0])} ${n2(be[1])} C ${n2(c3[0])} ${n2(c3[1])} ${n2(c4[0])} ${n2(c4[1])} ${n2(rootB[0])} ${n2(rootB[1])} L ${n2(rootA[0])} ${n2(rootA[1])} Z`;
  const rays = Math.max(1, s.rays | 0);
  const out: { t: number; d: string; w: number }[] = [];
  for (let i = 0; i < rays; i++) {
    const t = rays === 1 ? 0.5 : (i + 0.5) / rays;
    const endA = cubicAt(root, [a[0], a[1]], [a[2], a[3]], [a[4], a[5]], 0.92);
    const endB = cubicAt(root, [b[0], b[1]], [b[2], b[3]], [b[4], b[5]], 0.92);
    let end = lerpP(endA, endB, t);
    end = lerpP(end, root, 0.07);
    end = sway(end, 0.1 + 0.9 * t, t);
    const ctrl = sway(lerpP(
      cubicAt(root, [a[0], a[1]], [a[2], a[3]], [a[4], a[5]], 0.45),
      cubicAt(root, [b[0], b[1]], [b[2], b[3]], [b[4], b[5]], 0.45), t), 0.4 + 0.4 * t, t);
    const from = lerpP(rootA, rootB, t);
    out.push({ t, d: `M ${n2(from[0])} ${n2(from[1])} Q ${n2(ctrl[0])} ${n2(ctrl[1])} ${n2(end[0])} ${n2(end[1])}`, w: (s.width || 0.7) * (i % 2 === 0 ? 1.15 : 0.62) });
  }
  return { lobe, rays: out };
}

export function petalPath(cx: number, cy: number, angle: number, len: number, wide: number) {
  const dx = Math.cos(angle), dy = Math.sin(angle);
  const px = -dy, py = dx;
  const w = wide * 0.5;
  const at = (l: number, ww: number, s = 1): Pt => [cx + dx * len * l + px * ww * s, cy + dy * len * l + py * ww * s];
  const c1 = at(0.35, w, 1), c2 = at(0.78, w * 0.75, 1), tip = at(1, 0, 1), c3 = at(0.78, w * 0.75, -1), c4 = at(0.35, w, -1);
  return `M ${n2(cx)} ${n2(cy)} C ${n2(c1[0])} ${n2(c1[1])} ${n2(c2[0])} ${n2(c2[1])} ${n2(tip[0])} ${n2(tip[1])} C ${n2(c3[0])} ${n2(c3[1])} ${n2(c4[0])} ${n2(c4[1])} ${n2(cx)} ${n2(cy)} Z`;
}

export function chainGeometry(s: Extract<ArtShape, { k: "chain" }>, theta?: (i: number, segs: number) => number) {
  const { from, to, segs } = s;
  const dx = to[0] - from[0], dy = to[1] - from[1];
  const L = Math.hypot(dx, dy) || 1e-6;
  const ux = dx / L, uy = dy / L;
  const px = -uy, py = ux;
  const w0 = (s.width || 4) * 0.5;
  const left: Pt[] = [], right: Pt[] = [];
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const off = theta ? theta(i, segs) : 0;
    const cx2 = from[0] + dx * t + px * off;
    const cy2 = from[1] + dy * t + py * off;
    const w = w0 * (1 - t * 0.8);
    left.push([cx2 + px * w, cy2 + py * w]);
    right.push([cx2 - px * w, cy2 - py * w]);
  }
  const pts = [...left, ...right.reverse()];
  return { d: `M ${pts.map(q => `${n2(q[0])} ${n2(q[1])}`).join(" L ")} Z`, length: L };
}

/** 把 path 取樣成 n 個點（只支援 M/L/C/Q/Z，global motion 的 fallback keyframes 用） */
export function samplePath(d: string, n = 20): Pt[] {
  const toks = String(d).match(/[MLCQZmlcqz]|-?\d*\.?\d+/g) || [];
  const pts: Pt[] = [];
  let i = 0, cmd = "";
  let cur: Pt = [0, 0];
  const num = () => Number(toks[i++]);
  while (i < toks.length) {
    if (/[MLCQZmlcqz]/.test(toks[i])) cmd = toks[i++];
    const rel = cmd === cmd.toLowerCase() && cmd !== cmd.toUpperCase();
    const base = cur;
    const up = (x: number, y: number): Pt => rel ? [base[0] + x, base[1] + y] : [x, y];
    const C = cmd.toUpperCase();
    if (C === "M") { cur = up(num(), num()); pts.push(cur); }
    else if (C === "L") { cur = up(num(), num()); pts.push(cur); }
    else if (C === "Q") { const c = up(num(), num()), e = up(num(), num()); for (let k = 1; k <= 6; k++) { const u = k / 6, m = 1 - u; pts.push([m * m * cur[0] + 2 * m * u * c[0] + u * u * e[0], m * m * cur[1] + 2 * m * u * c[1] + u * u * e[1]]); } cur = e; }
    else if (C === "C") { const c1 = up(num(), num()), c2 = up(num(), num()), e = up(num(), num()); for (let k = 1; k <= 8; k++) pts.push(cubicAt(cur, c1, c2, e, k / 8)); cur = e; }
    else if (C === "Z") { /* close */ }
    else { i++; }
  }
  if (pts.length <= 1) return [[0, 0], [0, 0]];
  const segLen: number[] = [0];
  for (let k = 1; k < pts.length; k++) segLen.push(segLen[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
  const total = segLen[segLen.length - 1] || 1;
  const out: Pt[] = [];
  let j = 0;
  for (let k = 0; k < n; k++) {
    const target = (total * k) / (n - 1);
    while (j < pts.length - 2 && segLen[j + 1] < target) j++;
    const seg = segLen[j + 1] - segLen[j] || 1;
    const r = Math.max(0, Math.min(1, (target - segLen[j]) / seg));
    out.push(lerpP(pts[j], pts[j + 1] || pts[j], r));
  }
  return out;
}

export const ANIM_KINDS: AnimKind[] = ["draw", "pulse", "float", "spin", "sway", "drift", "fade", "flap", "grow", "flicker"];
const EASINGS: AnimEasing[] = ["linear", "ease", "ease-in-out", "sine", "spring"];
const ITERS: AnimIter[] = ["loop", "once", "alternate"];
const ORIGINS: AnimOrigin[] = ["l", "r", "c", "t", "b"];
const MOODS: ArtMood[] = ["warm", "calm", "bright"];
const HEX = /^#[0-9a-f]{6}$/i;
const URL_COLOR = /^url\(#([A-Za-z0-9_-]{1,16})\)$/;
const PATH_D = /^[MLCQZSTAHVmlcqzstahv0-9., -]+$/;
const PTS_RE = /^[0-9., \-]+$/;
const MAX_ELEMS = 60;

/** v4 → 正規化（v2.1 paths／v3 color 都在這裡轉成 v4 形狀；舊收藏照樣重播） */
export function normalizeArt(a: any): Art | null {
  if (!a || typeof a !== "object") return null;
  if (Array.isArray(a.shapes)) {
    const shapes = a.shapes.map(normShape).filter((s: ArtShape | null): s is ArtShape => !!s);
    return {
      ...a,
      shapes,
      grads: Array.isArray(a.grads) ? a.grads : [],
      patterns: Array.isArray(a.patterns) ? a.patterns : [],
      motions: Array.isArray(a.motions) ? a.motions : [],
      place: a.place && typeof (a.place as any).x === "number" && typeof (a.place as any).y === "number" ? {
        x: Math.min(94, Math.max(6, Number((a.place as any).x))),
        y: Math.min(92, Math.max(8, Number((a.place as any).y))),
        w: Math.min(88, Math.max(12, Number((a.place as any).w ?? 46))),
      } : undefined,
      spine: Array.isArray(a.spine)
        ? a.spine.filter((pt: any) => Array.isArray(pt) && pt.length === 2 && pt.every((v: any) => typeof v === "number" && isFinite(v))).slice(0, 28) as Pt[]
        : undefined,
      version: a.version === 3 ? 3 : a.version === 5 ? 5 : 4,
    };
  }
  if (Array.isArray(a.paths)) {
    const shapes: ArtShape[] = a.paths
      .filter((p: any) => p && typeof p.d === "string")
      .map((p: any) => ({
        k: "path" as const,
        d: p.d,
        stroke: p.color,
        width: 3,
        fill: "none",
        ...(p.motion === "draw"
          ? { anim: { kind: "draw" as const, dur: 2400 } }
          : p.motion === "float"
            ? { anim: { kind: "float" as const, dur: 2600 } }
            : {}),
      }));
    return { title: a.title, note: a.note, shapes, choices: a.choices, version: 3, grads: [] };
  }
  return null;
}

function normShape(s: any): ArtShape | null {
  if (!s || typeof s !== "object") return null;
  if (s.k === "g") {
    const children = (Array.isArray(s.children) ? s.children : [])
      .map(normShape)
      .filter((c: ArtShape | null): c is ArtShape => !!c);
    if (!children.length) return null;
    return {
      k: "g",
      ...(s.xf && typeof s.xf === "object" ? { xf: s.xf } : {}),
      ...(typeof s.id === "string" ? { id: s.id } : {}),
      ...(typeof s.op === "number" ? { op: s.op } : {}),
      ...(s.anim ? { anim: s.anim } : {}),
      children,
    };
  }
  const out: any = { ...s };
  if (out.stroke === undefined && out.color !== undefined) out.stroke = out.color;
  delete out.color;
  if (out.fill === undefined) out.fill = "none";
  if (out.width === undefined) out.width = 1.6;
  return out as ArtShape;
}

const num = (v: any, lo: number, hi: number) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;

function validAnim(a: any): boolean {
  if (a === undefined) return true;
  if (!a || typeof a !== "object" || Array.isArray(a)) return false;
  if (!ANIM_KINDS.includes(a.kind)) return false;
  if (!(a.dur === undefined || num(a.dur, 400, 12000))) return false;
  if (!(a.delay === undefined || num(a.delay, 0, 4000))) return false;
  if (!(a.easing === undefined || EASINGS.includes(a.easing))) return false;
  if (!(a.iter === undefined || ITERS.includes(a.iter))) return false;
  if (!(a.amp === undefined || num(a.amp, 0.1, 4))) return false;
  if (!(a.orig === undefined || ORIGINS.includes(a.orig))) return false;
  return true;
}

function validPaint(s: any, gradIds: Set<string>): boolean {
  const ok = (v: any) => v === undefined || v === "none" || (typeof v === "string" && (HEX.test(v) || (() => {
    const m = v.match(URL_COLOR); if (!m) return false;
    const id = m[1]; return gradIds.has(id) || (/^pat_/.test(id) && gradIds.has(`@${id.slice(4)}`));
  })()));
  if (!ok(s.stroke ?? s.color)) return false;
  if (!ok(s.fill)) return false;
  if (!(s.width === undefined || num(s.width, 0.1, 20))) return false;
  if (!(s.cap === undefined || s.cap === "round" || s.cap === "butt")) return false;
  if (!(s.filter === undefined || s.filter === "glow")) return false;
  if (!(s.op === undefined || num(s.op, 0, 1))) return false;
  return validAnim(s.anim);
}

function validShapeShape(s: any, gradIds: Set<string>, depth: number, counter: { n: number }): boolean {
  if (!s || typeof s !== "object" || Array.isArray(s)) return false;
  if (counter.n >= MAX_ELEMS) return false;
  if (s.k === "g") {
    if (depth >= 2) return false;
    if (!Array.isArray(s.children) || !s.children.length) return false;
    counter.n++;
    if (!(s.op === undefined || num(s.op, 0, 1))) return false;
    if (!validAnim(s.anim)) return false;
    for (const c of s.children) if (!validShapeShape(c, gradIds, depth + 1, counter)) return false;
    return true;
  }
  if (!validPaint(s, gradIds)) return false;
  counter.n++;
  switch (s.k) {
    case "path":
      return typeof s.d === "string" && s.d.length > 0 && s.d.length <= 1200
        && PATH_D.test(s.d) && /^\s*M/i.test(s.d) && !/[0-9]{4}/.test(s.d);
    case "circle":
      return num(s.cx, -40, 200) && num(s.cy, -40, 200) && num(s.r, 0.2, 170);
    case "ellipse":
      return num(s.cx, -40, 200) && num(s.cy, -40, 200) && num(s.rx, 0.2, 170) && num(s.ry, 0.2, 170);
    case "rect":
      return num(s.x, -40, 200) && num(s.y, -40, 200) && num(s.w, 0.2, 200) && num(s.h, 0.2, 200)
        && (s.rx === undefined || num(s.rx, 0, 80));
    case "line":
      return [s.x1, s.y1, s.x2, s.y2].every((v: any) => num(v, -40, 200));
    case "polygon":
    case "polyline":
      return typeof s.pts === "string" && s.pts.length > 0 && s.pts.length <= 1200 && PTS_RE.test(s.pts);
    case "fin":
      return Array.isArray(s.root) && s.root.length === 2 && s.root.every((v: any) => num(v, -200, 600))
        && Array.isArray(s.a) && s.a.length === 6 && s.a.every((v: any) => num(v, -300, 700))
        && Array.isArray(s.b) && s.b.length === 6 && s.b.every((v: any) => num(v, -300, 700))
        && num(s.rays, 2, 24);
    case "petals":
      return num(s.cx, -100, 500) && num(s.cy, -100, 500) && num(s.count, 2, 18) && num(s.len, 2, 220) && num(s.wide, 1, 160);
    case "chain":
      return Array.isArray(s.from) && s.from.length === 2 && s.from.every((v: any) => num(v, -200, 600))
        && Array.isArray(s.to) && s.to.length === 2 && s.to.every((v: any) => num(v, -200, 600))
        && num(s.segs, 2, 16);
    default:
      return false;
  }
}

/** 前端鏡像驗證：與 server 一致的寬鬆版（後端才是權威） */
export function validateArt(a: any): a is Art {
  const art = normalizeArt(a);
  if (!art) return false;
  if (typeof art.title !== "string" || !art.title.trim() || art.title.length > 18 || /[<>]/.test(art.title)) return false;
  if (typeof art.note !== "string" || !art.note.trim() || art.note.length > 90 || /[<>]/.test(art.note)) return false;
  if (!Array.isArray(art.shapes) || art.shapes.length < 2) return false;

  const grads = Array.isArray(art.grads) ? art.grads.filter((g: any) =>
    g && typeof g.id === "string" && /^[A-Za-z0-9_-]{1,16}$/.test(g.id)
    && Array.isArray(g.stops) && g.stops.length >= 2
    && g.stops.every((st: any) => st && typeof st.c === "string" && HEX.test(st.c))) : [];
  const gradIds = new Set<string>(grads.map((g: any) => g.id));
  for (const p of (Array.isArray(art.patterns) ? art.patterns : [])) {
    if (p && typeof p.id === "string" && /^[A-Za-z0-9_-]{1,16}$/.test(p.id)) gradIds.add(`@${p.id}`);
  }

  const counter = { n: 0 };
  for (const s of art.shapes) if (!validShapeShape(s, gradIds, 0, counter)) return false;

  if (art.story !== undefined) {
    if (!Array.isArray(art.story)) return false;
    if (!art.story.every((b: any) => b && typeof b.beat === "string" && b.beat.length > 0 && b.beat.length <= 24 && num(b.at, 0, 1))) return false;
  }
  if (!Array.isArray(art.choices) || art.choices.length !== 2) return false;
  return art.choices.every(c =>
    c && typeof c.label === "string" && c.label.trim() && c.label.length <= 12 && !/[<>]/.test(c.label)
    && typeof c.result === "string" && c.result.trim() && c.result.length <= 90 && !/[<>]/.test(c.result)
    && (c.mood === undefined || MOODS.includes(c.mood)));
}

// ── 動態 ────────────────────────────────────────────────────────
const easingCss = (e?: AnimEasing): string => {
  switch (e) {
    case "linear": return "linear";
    case "ease": return "ease";
    case "ease-in-out": return "ease-in-out";
    case "sine": return "cubic-bezier(0.37, 0, 0.63, 1)";
    case "spring": return "cubic-bezier(0.34, 1.56, 0.64, 1)";
    default: return "ease-in-out";
  }
};

const originOf = (a?: ArtAnim): React.CSSProperties => {
  if (!a) return { transformBox: "fill-box", transformOrigin: "center" } as React.CSSProperties;
  const map: Record<AnimOrigin, string> = {
    l: "left center", r: "right center", c: "center", t: "center top", b: "center bottom",
  };
  // 拍翅的翅根：預設在左（左翅）；右翅用 orig:"r" 指到右邊
  const o: AnimOrigin = a.orig || (a.kind === "flap" ? "l" : "c");
  return { transformBox: "fill-box", transformOrigin: map[o] } as React.CSSProperties;
};

/** 每個圖形一種循環動態（Web Animations API，不注入 CSS/JS） */
function animate(el: SVGElement, a: ArtAnim, reduced: boolean) {
  if (reduced || typeof (el as any).animate !== "function") return;
  const dur = Math.min(12000, Math.max(400, Number(a.dur) || 2600));
  const delay = Math.min(4000, Math.max(0, Number(a.delay) || 0));
  const amp = Math.min(3, Math.max(0.2, Number(a.amp) || 1));
  const easing = easingCss(a.easing);
  const iter: AnimIter = a.iter || (a.kind === "spin" ? "loop" : a.kind === "grow" ? "once" : "alternate");
  const base = {
    duration: dur,
    delay,
    easing,
    iterations: iter === "once" ? 1 : Infinity,
    direction: iter === "alternate" ? "alternate" : "normal",
    fill: iter === "once" ? "forwards" : "none",
  } as KeyframeAnimationOptions;
  try {
    switch (a.kind) {
      case "draw":
        (el as any).animate(
          [{ strokeDasharray: "1", strokeDashoffset: 1 }, { strokeDasharray: "1", strokeDashoffset: 0 }],
          { ...base, duration: Math.max(900, dur) },
        );
        break;
      case "pulse":
        (el as any).animate(
          [{ opacity: 0.85, transform: "scale(1)" }, { opacity: 1, transform: `scale(${1 + 0.07 * amp})` }],
          base,
        );
        break;
      case "float":
        (el as any).animate(
          [{ transform: `translateY(${4 * amp}px)` }, { transform: `translateY(${-4 * amp}px)` }],
          base,
        );
        break;
      case "spin":
        (el as any).animate([{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }], base);
        break;
      case "sway":
        (el as any).animate(
          [{ transform: `rotate(${-6 * amp}deg)` }, { transform: `rotate(${6 * amp}deg)` }],
          base,
        );
        break;
      case "drift":
        (el as any).animate(
          [{ transform: `translateX(${-7 * amp}px)` }, { transform: `translateX(${7 * amp}px)` }],
          base,
        );
        break;
      case "fade":
        (el as any).animate([{ opacity: 0.3 }, { opacity: 1 }], base);
        break;
      case "flap":
        (el as any).animate([{ transform: "scaleX(0.55)" }, { transform: "scaleX(1)" }], base);
        break;
      case "grow":
        (el as any).animate([{ transform: "scale(0)", opacity: 0 }, { transform: "scale(1)", opacity: 1 }], base);
        break;
      case "flicker":
        (el as any).animate(
          [{ opacity: 0.25 }, { opacity: 1 }, { opacity: 0.45 }, { opacity: 0.95 }],
          base,
        );
        break;
    }
  } catch { /* 瀏覽器不支援就維持靜止，不影響作品 */ }
}

const animAttrs = (a: ArtAnim) => ({
  "data-anim": a.kind,
  "data-dur": a.dur ?? "",
  "data-delay": a.delay ?? "",
  "data-easing": a.easing ?? "",
  "data-iter": a.iter ?? "",
  "data-amp": a.amp ?? "",
  "data-orig": a.orig ?? "",
});

const xfStyle = (xf: ArtXf): React.CSSProperties => ({
  transformBox: "fill-box",
  transformOrigin: "center",
  transform: `translate(${Number(xf.tx) || 0}px, ${Number(xf.ty) || 0}px) rotate(${Number(xf.rot) || 0}deg) scale(${Number(xf.scale) || 1})`,
} as React.CSSProperties);

/**
 * 作品本體。`play` 控制要不要跑動態；`reduced`（減少動態）一律靜止。
 * `mood` 由使用者選的選項決定，只改光線，不重畫（避免閃爍）。
 */
export function StudioArtView({
  art, play = true, reduced = false, mood, className, label,
}: {
  art: Art;
  play?: boolean;
  reduced?: boolean;
  mood?: ArtMood;
  className?: string;
  label?: string;
}) {
  const ref = useRef<SVGSVGElement>(null);
  // 舊收藏／舊回憶是 v2.1 的 paths 或 v3 的 color 格式 → 這裡統一轉成 v4 再畫
  const A = useMemo(() => normalizeArt(art) || art, [art]);
  // 漸層／濾鏡 id 要全域唯一（同一個場景可能同時掛兩三個 SVG）
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const procRef = useRef<Map<string, SVGElement>>(new Map());
  const shapeById = useMemo(() => {
    const m = new Map<string, ArtShape>();
    const walk = (s: ArtShape) => { if (s.id) m.set(s.id, s); if (s.k === "g") s.children.forEach(walk); };
    (A.shapes || []).forEach(walk);
    return m;
  }, [A]);

  // v5.1：鰭根保底吸附用的作品質量中心（沒有 spine 時也讓鰭貼住身體）
  const massPt = useMemo(() => artMass(A.shapes || []), [A]);
  const massRef = useRef<Pt | undefined>(undefined);
  massRef.current = massPt;

  const grads = A.grads || [];
  const patterns = A.patterns || [];
  const resolveColor = (c?: string): string | undefined => {
    if (!c) return undefined;
    const m = c.match(URL_COLOR);
    return m ? `url(#${uid}-${m[1]})` : c;
  };

  useEffect(() => {
    const svg = ref.current;
    if (!svg) return;
    const els = Array.from(svg.querySelectorAll<SVGElement>("[data-anim]"));
    if (!play || reduced) {
      for (const el of els) (el as any).getAnimations?.().forEach((x: Animation) => x.cancel());
      return;
    }
    for (const el of els) {
      const kind = el.getAttribute("data-anim") as AnimKind | null;
      if (!kind) continue;
      (el as any).getAnimations?.().forEach((x: Animation) => x.cancel());
      animate(el, {
        kind,
        dur: Number(el.getAttribute("data-dur")) || undefined,
        delay: Number(el.getAttribute("data-delay")) || undefined,
        easing: (el.getAttribute("data-easing") || undefined) as AnimEasing | undefined,
        iter: (el.getAttribute("data-iter") || undefined) as AnimIter | undefined,
        amp: Number(el.getAttribute("data-amp")) || undefined,
        orig: (el.getAttribute("data-orig") || undefined) as AnimOrigin | undefined,
      }, reduced);
    }
    return () => {
      for (const el of els) (el as any).getAnimations?.().forEach((x: Animation) => x.cancel());
    };
  }, [art, A, play, reduced]);

  const legacy = (A.version || 4) < 5;

  // v5 motions：global（path，WAAPI offset-path）＋ local/secondary（單一 rAF loop）
  useEffect(() => {
    const svg = ref.current;
    if (!svg) return;
    const motions = A.motions || [];
    if (!motions.length) return;
    const reduce = reduced || (typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    const waapi: Animation[] = [];
    const touched: SVGElement[] = [];
    if (play && !reduce) {
      for (const m of motions) {
        if (m.kind !== "path" || !m.d) continue;
        // 2026-12-28：global 位移只施加在整件作品的最外層（原本套在 target 上 → 身體游走、頭與鰭留在原地）
        const el = svg.querySelector<SVGElement>("[data-art-root]") || svg;
        if (!el) continue;
        // 2026-12-28：模型常給「橫越整個畫布」的 path → 整件作品被 viewBox 裁掉。
        // 改成相對位移：路徑起點歸零、位移量夾在 ±26 單位（畫布的 8%），這樣只會輕輕漂。
        const ptsAll = samplePath(m.d, 24);
        if (!ptsAll.length) continue;
        const p0 = ptsAll[0];
        const lim = 26;
        const rel = ptsAll.map(pp => [pp[0] - p0[0], pp[1] - p0[1]] as Pt);
        const mx = Math.max(...rel.map(pp => Math.abs(pp[0])), 1e-6);
        const my = Math.max(...rel.map(pp => Math.abs(pp[1])), 1e-6);
        const k = Math.min(1, lim / Math.max(mx, my));

        const dur = Math.max(500, Math.min(20000, m.dur ?? 6000));
        const delay = Math.max(0, Math.min(6000, m.delay ?? 0));
        const iter = m.iter === "once" ? 1 : Infinity;
        try {
          const opts = { duration: dur, delay, iterations: iter, easing: "ease-in-out", fill: m.iter === "once" ? "forwards" : "none" } as KeyframeAnimationOptions;
          // 2026-12-28：不用 offset-path —— CSS offset 的 anchor 預設是元素中心，
          // 套在整件作品上會把它整塊推到 (0,0)，作品會被裁掉。用相對 translate keyframes 最穩。
          const kf = rel.map(p => ({ transform: `translate(${n2(p[0] * k)}px, ${n2(p[1] * k)}px)` }));
          waapi.push(el.animate(kf, opts));
          touched.push(el);
        } catch { /* 不支援就維持靜止 */ }
      }
    }

    const local = play && !reduce ? motions.filter(m => m.kind !== "path" && m.kind !== undefined) : [];
    let raf = 0;
    if (local.length) {
      const t0 = performance.now();
      const loops = local.some(m => m.kind !== "bloom");
      const tick = () => {
        const time = (performance.now() - t0) / 1000;
        for (const m of local) {
          const speed = Math.min(3, Math.max(0.1, m.speed ?? 1.2));
          if (m.kind === "breath") {
            // 2026-12-28：呼吸／微旋轉套在整件作品（以前套在單一部位 → 頭會被身體縮放甩開）
            const rel = svg.querySelector<SVGElement>("[data-art-root]") || svg;
            const ampX = Math.min(0.3, Math.max(0, m.ampX ?? 0.03));
            const ampY = Math.min(0.3, Math.max(0, m.ampY ?? 0.04));
            const rot = Math.min(8, Math.max(0, m.rot ?? 1));
            const k = Math.sin(2 * Math.PI * time * speed);
            rel.style.transformBox = "fill-box";
            rel.style.transformOrigin = "center";
            rel.style.transform = `rotate(${n2(rot * k)}deg) scale(${n2(1 + ampX * k)} ${n2(1 + ampY * k)})`;
            continue;
          }
          const s = m.target ? shapeById.get(m.target) : undefined;
          if (!s) continue;
          if (m.kind === "fin" && s.k === "fin") {
            const el = svg.querySelector<SVGGElement>(`[data-pid="${m.target}"]`);
            if (!el) continue;
            const root = s.root as Pt;
            const amp = Math.min(40, Math.max(0, m.amp ?? 10));
            const lag = Math.min(1.2, Math.max(0, m.lag ?? 0.25));
            const spread = Math.min(1, Math.max(0, m.spread ?? 0.6));
            const sway: SwayFn = (p, u, t) => {
              const dx = p[0] - root[0], dy = p[1] - root[1];
              const L = Math.hypot(dx, dy) || 1;
              const off = amp * Math.pow(u, 1.6) * Math.sin(2 * Math.PI * time * speed - lag * 2 * Math.PI * t * spread);
              return [p[0] + (-dy / L) * off, p[1] + (dx / L) * off];
            };
            const g = finGeometry(s, sway, A.spine, massRef.current);
            el.querySelector('[data-role="lobe"]')?.setAttribute("d", g.lobe);
            el.querySelectorAll('[data-role="ray"]').forEach((r, i) => g.rays[i] && r.setAttribute("d", g.rays[i].d));
          } else if (m.kind === "chain" && s.k === "chain") {
            const el = svg.querySelector<SVGGElement>(`[data-pid="${m.target}"]`);
            if (!el) continue;
            const amp = Math.min(40, Math.max(0, m.amp ?? 12));
            const lag = Math.min(1.2, Math.max(0, m.lag ?? 0.15));
            const segs = s.segs;
            const g = chainGeometry(s, (i) => (i === 0 ? 0 : amp * Math.pow(i / segs, 1.4) * Math.sin(2 * Math.PI * (time * speed - i * lag))));
            el.querySelector('[data-role="ribbon"]')?.setAttribute("d", g.d);
          } else if (m.kind === "bloom" && s.k === "petals") {
            const el = svg.querySelector<SVGGElement>(`[data-pid="${m.target}"]`);
            if (!el) continue;
            const ease = (p: number) => 1 - Math.pow(1 - p, 3);
            el.querySelectorAll('[data-role="petal"]').forEach((p) => {
              const i = Number(p.getAttribute("data-i")) || 0;
              const layer = p.getAttribute("data-layer");
              const start = (layer === "inner" ? 0.55 : 0) + i * 0.09 * (1 / Math.max(0.3, speed));
              const prog = Math.max(0, Math.min(1, (time - start) / 0.9));
              const e = ease(prog);
              const sc = 0.2 + 0.8 * e;
              const dr = (layer === "inner" ? -1 : 1) * (1 - e) * 18;
              p.setAttribute("transform", `translate(${s.cx} ${s.cy}) rotate(${n2(dr)}) scale(${n2(sc)}) translate(${-s.cx} ${-s.cy})`);
            });
          }
        }
        if (loops || time < 5) raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    }

    return () => {
      cancelAnimationFrame(raf);
      waapi.forEach(a => { try { a.cancel(); } catch {} });
      for (const el of touched) { el.style.offsetPath = ""; el.style.offsetRotate = ""; }
    };
  }, [A, play, reduced, shapeById]);

  const renderShape = (s: ArtShape, key: React.Key): React.ReactNode => {
    if (s.k === "fin") {
      const g = finGeometry(s, noSway, A.spine, massRef.current);
      const rayStroke = s.stroke && s.stroke !== "none" ? resolveColor(s.stroke) : "#1b1b1b";
      // v5.1c：沒有填色的鰭只剩鰭條（像梳子）→ 用描邊色當半透明膜，鰭才讀得出來
      const filled = !!(s.fill && s.fill !== "none");
      return (
        <g key={key} data-proc="fin" data-pid={s.id} data-sid={s.id} opacity={s.op}
          ref={(el) => { if (el && s.id) procRef.current.set(s.id, el); }}>
          <path data-role="lobe" d={g.lobe}
            fill={filled ? resolveColor(s.fill) : rayStroke} fillOpacity={filled ? undefined : 0.3}
            stroke={resolveColor(s.stroke) ?? "none"} strokeWidth={s.width ?? 1} strokeLinejoin="round" />
          {g.rays.map((r, i) => (
            <path key={i} data-role="ray" data-t={r.t} d={r.d} fill="none" stroke={rayStroke}
              strokeWidth={r.w * 0.8} strokeLinecap="round" opacity={filled ? 0.38 : 0.55} />
          ))}
        </g>
      );
    }
    if (s.k === "petals") {
      const rot = s.rot ?? 0;
      const fill = resolveColor(s.fill) ?? "none";
      const stroke = resolveColor(s.stroke) ?? "none";
      const ring = (count: number, l: number, w: number, startDeg: number, layer: "outer" | "inner") =>
        Array.from({ length: count }, (_, i) => (
          <path key={`${layer}-${i}`} data-role="petal" data-layer={layer} data-i={i}
            d={petalPath(s.cx, s.cy, ((startDeg + (i * 360) / count) * Math.PI) / 180, l, w)}
            fill={fill} stroke={stroke} strokeWidth={s.width ?? 1} opacity={s.op} />
        ));
      return (
        <g key={key} data-proc="petals" data-pid={s.id} data-sid={s.id}>
          {s.inner?.count ? ring(Math.max(2, Math.min(16, s.inner.count)), s.len * (s.inner.scale ?? 0.6), s.wide * (s.inner.scale ?? 0.6), rot + 180 / Math.max(2, s.inner.count), "inner") : null}
          {ring(s.count, s.len, s.wide, rot, "outer")}
        </g>
      );
    }
    if (s.k === "chain") {
      const g = chainGeometry(s);
      return (
        <g key={key} data-proc="chain" data-pid={s.id} data-sid={s.id} opacity={s.op}
          ref={(el) => { if (el && s.id) procRef.current.set(s.id, el); }}>
          <path data-role="ribbon" d={g.d}
            fill={s.fill && s.fill !== "none" ? resolveColor(s.fill) : (resolveColor(s.stroke) ?? "none")}
            stroke={resolveColor(s.stroke) ?? "none"} strokeWidth={s.width ? Math.max(0.4, s.width * 0.25) : 0} strokeLinejoin="round" />
        </g>
      );
    }
    if (s.k === "g") {
      const kids = s.children.map((c, i) => renderShape(c, i));
      const a = s.anim;
      const clipStyle = (s as any).clip ? { clipPath: `url(#${uid}-clip-${(s as any).clip})` } : undefined;
      if (s.xf && a) {
        // xf 與 anim 都用 CSS transform，會互相蓋掉 → 外層放位移、內層跑動畫
        return (
          <g key={key} style={xfStyle(s.xf)} opacity={s.op} data-sid={s.id}>
            <g {...animAttrs(a)} style={originOf(a)}>{kids}</g>
          </g>
        );
      }
      return (
        <g
          key={key}
          style={s.xf ? { ...xfStyle(s.xf), ...clipStyle } : clipStyle ? { ...(a ? originOf(a) : {}), ...clipStyle } : a ? originOf(a) : undefined}
          opacity={s.op}
          data-sid={s.id}
          {...(a ? animAttrs(a) : {})}
        >
          {kids}
        </g>
      );
    }

    const a = s.anim;
    const paint: any = {
      stroke: resolveColor(s.stroke ?? s.color) ?? "none",
      strokeWidth: s.width ?? 1.6,
      fill: resolveColor(s.fill) ?? "none",
      strokeLinecap: s.cap ?? "round",
      strokeLinejoin: "round",
      ...(s.filter === "glow" ? { filter: `url(#${uid}-glow)` } : {}),
      opacity: s.op,
      "data-sid": s.id,
      ...(a ? animAttrs(a) : {}),
      style: originOf(a),
      pathLength: 1,
    };

    switch (s.k) {
      case "path":
        return <path key={key} d={s.d} {...paint} />;
      case "circle":
        return <circle key={key} cx={s.cx} cy={s.cy} r={s.r} {...paint} />;
      case "ellipse":
        return <ellipse key={key} cx={s.cx} cy={s.cy} rx={s.rx} ry={s.ry} {...paint} />;
      case "rect":
        return <rect key={key} x={s.x} y={s.y} width={s.w} height={s.h} rx={s.rx ?? 3} {...paint} />;
      case "line":
        return <line key={key} x1={s.x1} y1={s.y1} x2={s.x2} y2={s.y2} {...paint} />;
      case "polygon":
        return <polygon key={key} points={s.pts} {...paint} />;
      case "polyline":
        return <polyline key={key} points={s.pts} {...paint} />;
      default:
        return null;
    }
  };

  return (
    <svg
      ref={ref}
      className={className}
      viewBox="0 0 320 200"
      role="img"
      aria-label={label || A.title}
      preserveAspectRatio="xMidYMid meet"
      data-mood={mood || undefined}
      data-art-version={A.version || 4}
    >
      <defs>
        {grads.map(g => (
          g.kind === "radial" ? (
            <radialGradient
              key={g.id}
              id={`${uid}-${g.id}`}
              gradientUnits="objectBoundingBox"
              cx={g.x1 ?? 0.5}
              cy={g.y1 ?? 0.5}
              r={Math.max(0.05, Math.min(2, g.x2 ?? 0.5))}
              fx={g.x1 ?? 0.5}
              fy={g.y1 ?? 0.5}
            >
              {g.stops.map((st, i) => (
                <stop key={i} offset={`${Math.min(1, Math.max(0, st.o ?? 0)) * 100}%`} stopColor={st.c} stopOpacity={st.op ?? 1} />
              ))}
            </radialGradient>
          ) : (
            <linearGradient
              key={g.id}
              id={`${uid}-${g.id}`}
              gradientUnits="objectBoundingBox"
              x1={g.x1 ?? 0}
              y1={g.y1 ?? 0}
              x2={g.x2 ?? 1}
              y2={g.y2 ?? 0}
            >
              {g.stops.map((st, i) => (
                <stop key={i} offset={`${Math.min(1, Math.max(0, st.o ?? 0)) * 100}%`} stopColor={st.c} stopOpacity={st.op ?? 1} />
              ))}
            </linearGradient>
          )
        ))}
        {Array.from(shapeById.values()).filter(sh => sh.k === "path" || sh.k === "circle" || sh.k === "ellipse" || sh.k === "rect").map(sh => (
          <clipPath key={`clip-${sh.id}`} id={`${uid}-clip-${sh.id}`}>
            {sh.k === "path" ? <path d={sh.d} />
              : sh.k === "circle" ? <circle cx={sh.cx} cy={sh.cy} r={sh.r} />
                : sh.k === "ellipse" ? <ellipse cx={sh.cx} cy={sh.cy} rx={sh.rx} ry={sh.ry} />
                  : sh.k === "rect" ? <rect x={sh.x} y={sh.y} width={sh.w} height={sh.h} rx={sh.rx ?? 0} /> : null}
          </clipPath>
        ))}
        {patterns.map(p => (
          <pattern key={p.id} id={`${uid}-pat_${p.id}`} width={p.w} height={p.h} patternUnits="userSpaceOnUse">
            <path d={p.d} fill="none" stroke={p.stroke || "#000"} strokeWidth={p.width ?? 1} opacity={p.op ?? 1} />
          </pattern>
        ))}
        <filter id={`${uid}-glow`} x="-60%" y="-60%" width="220%" height="220%">
          <feGaussianBlur stdDeviation="1.8" result="b" />
          <feMerge>
            <feMergeNode in="b" />
            <feMergeNode in="b" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>
      {legacy
        ? <g data-art-root transform="scale(2)">{A.shapes.map((s, i) => renderShape(s, i))}</g>
        : (
          // v5.1：鰭先畫（貼在身體後面）→ 接點永遠被身體輪廓蓋住，不會出現懸空縫隙
          <g data-art-root>
            <g data-layer="behind">{A.shapes.filter((sh) => sh.k === "fin").map((sh, i) => renderShape(sh, `b${i}`))}</g>
            <g data-layer="front">{A.shapes.filter((sh) => sh.k !== "fin").map((sh, i) => renderShape(sh, `f${i}`))}</g>
          </g>
        )}
    </svg>
  );
}
