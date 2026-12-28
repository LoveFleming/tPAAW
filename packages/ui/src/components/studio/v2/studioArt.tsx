/**
 * StudioArt v3 — My Studio「會動的小作品」渲染器（2026-12-28）
 *
 * Fleming 的要求：作品不是一張靜態圖、也不是跳出新視窗才看得到，
 * 而是直接活在場景畫面上、自己一直動（像 GIF／小程式），並且會回應選擇。
 *
 * 安全邊界（不變）：模型只給「資料」（基本圖形＋動態種類），
 * 這裡自己組 SVG、自己用 Web Animations API 跑動畫。
 * 不接受 HTML 字串、SVG 標記、內嵌樣式、事件屬性、外部 URL 或任何程式碼。
 *
 * 座標系：160 × 100（spec），原點左上。
 */

import React, { useEffect, useMemo, useRef } from "react";

export type AnimKind = "draw" | "pulse" | "float" | "spin" | "sway" | "drift" | "fade";
export interface ArtAnim { kind: AnimKind; dur?: number; delay?: number }

export type ArtShape =
  | { k: "path"; d: string; color: string; width?: number; fill?: string; anim?: ArtAnim }
  | { k: "circle"; cx: number; cy: number; r: number; color: string; width?: number; fill?: string; anim?: ArtAnim }
  | { k: "rect"; x: number; y: number; w: number; h: number; rx?: number; color: string; width?: number; fill?: string; anim?: ArtAnim }
  | { k: "line"; x1: number; y1: number; x2: number; y2: number; color: string; width?: number; anim?: ArtAnim };

export type ArtMood = "warm" | "calm" | "bright";
export interface ArtChoice { label: string; result: string; mood?: ArtMood }
export interface Art { title: string; note: string; shapes: ArtShape[]; choices: ArtChoice[]; version?: 3 }

export const ANIM_KINDS: AnimKind[] = ["draw", "pulse", "float", "spin", "sway", "drift", "fade"];
const MOODS: ArtMood[] = ["warm", "calm", "bright"];
const HEX = /^#[0-9a-f]{6}$/i;
const PATH_D = /^[MLCQZSTmlcqzst0-9., -]+$/;

/** v2.1 舊格式（paths）→ v3 shapes，讓舊收藏／回憶照樣重播 */
export function normalizeArt(a: any): Art | null {
  if (!a || typeof a !== "object") return null;
  if (Array.isArray(a.shapes)) return a as Art;
  if (Array.isArray(a.paths)) {
    const shapes: ArtShape[] = a.paths
      .filter((p: any) => p && typeof p.d === "string")
      .map((p: any) => ({
        k: "path" as const,
        d: p.d,
        color: p.color,
        width: 3,
        fill: "none",
        ...(p.motion === "draw"
          ? { anim: { kind: "draw" as const, dur: 2400 } }
          : p.motion === "float"
            ? { anim: { kind: "float" as const, dur: 2600 } }
            : {}),
      }));
    return { title: a.title, note: a.note, shapes, choices: a.choices, version: 3 };
  }
  return null;
}

const num = (v: any, lo: number, hi: number) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;

/** 前端鏡像驗證：與 server 一致的寬鬆版（後端才是權威） */
export function validateArt(a: any): a is Art {
  const art = normalizeArt(a);
  if (!art) return false;
  if (typeof art.title !== "string" || !art.title.trim() || art.title.length > 18 || /[<>]/.test(art.title)) return false;
  if (typeof art.note !== "string" || !art.note.trim() || art.note.length > 90 || /[<>]/.test(art.note)) return false;
  if (!Array.isArray(art.shapes) || art.shapes.length < 2 || art.shapes.length > 28) return false;
  for (const s of art.shapes) {
    if (!s || typeof s !== "object" || !HEX.test(String((s as any).color || ""))) return false;
    if ((s as any).fill !== undefined && (s as any).fill !== "none" && !HEX.test(String((s as any).fill))) return false;
    if ((s as any).anim && !ANIM_KINDS.includes((s as any).anim.kind)) return false;
    switch (s.k) {
      case "path":
        if (typeof s.d !== "string" || !s.d.length || s.d.length > 300 || !PATH_D.test(s.d) || !/^\s*M/i.test(s.d)) return false;
        break;
      case "circle":
        if (!num(s.cx, -20, 180) || !num(s.cy, -20, 180) || !num(s.r, 0.5, 160)) return false;
        break;
      case "rect":
        if (!num(s.x, -20, 180) || !num(s.y, -20, 180) || !num(s.w, 0.5, 160) || !num(s.h, 0.5, 160)) return false;
        break;
      case "line":
        if (![s.x1, s.y1, s.x2, s.y2].every(v => num(v, -20, 180))) return false;
        break;
      default:
        return false;
    }
  }
  if (!Array.isArray(art.choices) || art.choices.length !== 2) return false;
  return art.choices.every(c =>
    c && typeof c.label === "string" && c.label.trim() && c.label.length <= 12 && !/[<>]/.test(c.label)
    && typeof c.result === "string" && c.result.trim() && c.result.length <= 90 && !/[<>]/.test(c.result)
    && (c.mood === undefined || MOODS.includes(c.mood)));
}

/** 每個圖形一種循環動態（Web Animations API，不注入 CSS/JS） */
function animate(el: SVGElement, a: ArtAnim, reduced: boolean) {
  if (reduced || typeof (el as any).animate !== "function") return;
  const dur = Math.min(9000, Math.max(500, Number(a.dur) || 2600));
  const delay = Math.min(4000, Math.max(0, Number(a.delay) || 0));
  const t = { duration: dur, delay, iterations: Infinity } as KeyframeAnimationOptions;
  try {
    switch (a.kind) {
      case "draw":
        (el as any).animate(
          [{ strokeDasharray: "1", strokeDashoffset: 1 }, { strokeDasharray: "1", strokeDashoffset: 0 }],
          { duration: Math.max(900, dur), delay, iterations: Infinity, easing: "ease-in-out", direction: "alternate" },
        );
        break;
      case "pulse":
        (el as any).animate([{ opacity: 0.55, transform: "scale(0.94)" }, { opacity: 1, transform: "scale(1.06)" }],
          { ...t, easing: "ease-in-out", direction: "alternate" });
        break;
      case "float":
        (el as any).animate([{ transform: "translateY(4px)" }, { transform: "translateY(-4px)" }],
          { ...t, easing: "ease-in-out", direction: "alternate" });
        break;
      case "spin":
        (el as any).animate([{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }],
          { ...t, easing: "linear" });
        break;
      case "sway":
        (el as any).animate([{ transform: "rotate(-6deg)" }, { transform: "rotate(6deg)" }],
          { ...t, easing: "ease-in-out", direction: "alternate" });
        break;
      case "drift":
        (el as any).animate([{ transform: "translateX(-7px)" }, { transform: "translateX(7px)" }],
          { ...t, easing: "ease-in-out", direction: "alternate" });
        break;
      case "fade":
        (el as any).animate([{ opacity: 0.35 }, { opacity: 1 }],
          { ...t, easing: "ease-in-out", direction: "alternate" });
        break;
    }
  } catch { /* 瀏覽器不支援就維持靜止，不影響作品 */ }
}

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
  // 舊收藏／舊回憶是 v2.1 的 paths 格式 → 在這裡統一轉成 shapes 再畫
  const A = useMemo(() => normalizeArt(art) || art, [art]);

  useEffect(() => {
    const svg = ref.current;
    if (!svg || !play || reduced) return;
    for (const el of Array.from(svg.querySelectorAll<SVGElement>("[data-anim]"))) {
      const kind = el.getAttribute("data-anim") as AnimKind | null;
      if (!kind) continue;
      animate(el, {
        kind,
        dur: Number(el.getAttribute("data-dur")) || undefined,
        delay: Number(el.getAttribute("data-delay")) || undefined,
      }, reduced);
    }
  }, [art, A, play, reduced]);

  return (
    <svg
      ref={ref}
      className={className}
      viewBox="0 0 160 100"
      role="img"
      aria-label={label || A.title}
      preserveAspectRatio="xMidYMid meet"
      data-mood={mood || undefined}
    >
      {A.shapes.map((s, i) => {
        const common = {
          stroke: s.color,
          strokeWidth: (s as any).width ?? 3,
          fill: (s as any).fill ?? "none",
          strokeLinecap: "round" as const,
          strokeLinejoin: "round" as const,
          style: { transformBox: "fill-box", transformOrigin: "center" } as React.CSSProperties,
          ...(s.anim ? { "data-anim": s.anim.kind, "data-dur": s.anim.dur ?? "", "data-delay": s.anim.delay ?? "" } : {}),
        };
        switch (s.k) {
          case "path":
            return <path key={i} d={s.d} pathLength={1} {...common} />;
          case "circle":
            return <circle key={i} cx={s.cx} cy={s.cy} r={s.r} {...common} />;
          case "rect":
            return <rect key={i} x={s.x} y={s.y} width={s.w} height={s.h} rx={s.rx ?? 3} {...common} />;
          case "line":
            return <line key={i} x1={s.x1} y1={s.y1} x2={s.x2} y2={s.y2} {...common} />;
          default:
            return null;
        }
      })}
    </svg>
  );
}
