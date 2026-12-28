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
 * 座標系：160 × 100（spec），原點左上。
 */

import React, { useEffect, useId, useMemo, useRef } from "react";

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
  | ({ k: "path"; d: string } & Paint & LegacyPaint)
  | ({ k: "circle"; cx: number; cy: number; r: number } & Paint & LegacyPaint)
  | ({ k: "ellipse"; cx: number; cy: number; rx: number; ry: number } & Paint & LegacyPaint)
  | ({ k: "rect"; x: number; y: number; w: number; h: number; rx?: number } & Paint & LegacyPaint)
  | ({ k: "line"; x1: number; y1: number; x2: number; y2: number } & Paint & LegacyPaint)
  | ({ k: "polygon" | "polyline"; pts: string } & Paint & LegacyPaint)
  | ({ k: "g"; xf?: ArtXf; children: ArtShape[]; id?: string; op?: number; anim?: ArtAnim });

export interface Art {
  title: string;
  note: string;
  shapes: ArtShape[];
  choices: ArtChoice[];
  version?: 3 | 4;
  story?: ArtStoryBeat[];
  grads?: ArtGrad[];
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
      version: a.version === 3 ? 3 : 4,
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
    const m = v.match(URL_COLOR); return !!(m && gradIds.has(m[1]));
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

  const grads = A.grads || [];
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

  const renderShape = (s: ArtShape, key: React.Key): React.ReactNode => {
    if (s.k === "g") {
      const kids = s.children.map((c, i) => renderShape(c, i));
      const a = s.anim;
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
          style={s.xf ? xfStyle(s.xf) : a ? originOf(a) : undefined}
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
      viewBox="0 0 160 100"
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
        <filter id={`${uid}-glow`} x="-60%" y="-60%" width="220%" height="220%">
          <feGaussianBlur stdDeviation="1.8" result="b" />
          <feMerge>
            <feMergeNode in="b" />
            <feMergeNode in="b" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>
      {A.shapes.map((s, i) => renderShape(s, i))}
    </svg>
  );
}
