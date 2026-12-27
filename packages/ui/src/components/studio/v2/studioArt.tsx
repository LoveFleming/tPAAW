/**
 * StudioArt — My Studio v2.1「角落 AI 創作」的受限作品渲染器
 *
 * 模型只提供幾何資料（path d / color / motion），這裡只用自己的 renderer 畫：
 * 不注入 HTML、不執行模型給的 SVG 標記或 JS（spec：只用受信任 renderer）。
 * 驗證規則與 server（routes/coding-studio-art.mjs）一致。
 */

import React, { useEffect, useRef } from "react";

export type ArtMotion = "draw" | "float" | "still";
export interface ArtPath { d: string; color: string; motion: ArtMotion }
export interface ArtChoice { label: string; result: string }
export interface Art { title: string; note: string; paths: ArtPath[]; choices: ArtChoice[] }

const MOTIONS: ArtMotion[] = ["draw", "float", "still"];

const exactKeys = (o: any, keys: string[]) =>
  !!o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).sort().join(",") === [...keys].sort().join(",");

/** 與 server 相同的嚴格檢查；任何不合格 = 整件丟棄 */
export function validateArt(a: any): a is Art {
  if (!exactKeys(a, ["title", "note", "paths", "choices"])) return false;
  const str = (s: any, n: number) =>
    typeof s === "string" && s.trim().length > 0 && s.length <= n && !/[<>]/.test(s);
  if (!str(a.title, 18) || !str(a.note, 90)) return false;
  if (!Array.isArray(a.paths) || a.paths.length < 2 || a.paths.length > 12) return false;
  for (const p of a.paths) {
    if (!exactKeys(p, ["d", "color", "motion"])) return false;
    if (typeof p.d !== "string" || !p.d.length || p.d.length > 300) return false;
    // S/T 是安全的光滑曲線指令（模型常用），仍只當幾何資料，不會執行任何程式
    if (!/^[MLCQZSTmlcqzst0-9., -]+$/.test(p.d)) return false;
    if (!/^\s*M/i.test(p.d)) return false;
    if (/[0-9]{4}/.test(p.d)) return false;
    if (!/^#[0-9a-f]{6}$/i.test(p.color)) return false;
    if (!MOTIONS.includes(p.motion)) return false;
  }
  if (!Array.isArray(a.choices) || a.choices.length !== 2) return false;
  return a.choices.every((c: any) => exactKeys(c, ["label", "result"]) && str(c.label, 12) && str(c.result, 90));
}

/**
 * 畫布 160×100（spec 座標系）。play=true 時依 motion 做一次性動畫：
 * draw = 筆畫長出來、float = 輕輕浮、still = 靜止。減少動態時全部靜態。
 */
export function StudioArtView({
  art, play = true, reduced = false, className, label,
}: {
  art: Art;
  play?: boolean;
  reduced?: boolean;
  className?: string;
  label?: string;
}) {
  const ref = useRef<SVGSVGElement>(null);

  useEffect(() => {
    const svg = ref.current;
    if (!svg || !play || reduced) return;
    const animate = (el: SVGPathElement, motion: ArtMotion) => {
      if (typeof el.animate !== "function") return;
      if (motion === "draw") {
        el.animate(
          [
            { strokeDasharray: "1", strokeDashoffset: 1 },
            { strokeDasharray: "1", strokeDashoffset: 0 },
          ],
          { duration: 1800, easing: "ease-out", fill: "both" },
        );
      } else if (motion === "float") {
        el.animate(
          [
            { transform: "translateY(4px)" },
            { transform: "translateY(-5px)" },
            { transform: "translateY(4px)" },
          ],
          { duration: 2350, iterations: 2, easing: "ease-in-out" },
        );
      }
    };
    for (const el of Array.from(svg.querySelectorAll("path[data-motion]"))) {
      animate(el as SVGPathElement, (el.getAttribute("data-motion") || "still") as ArtMotion);
    }
  }, [art, play, reduced]);

  return (
    <svg
      ref={ref}
      className={className}
      viewBox="0 0 160 100"
      role="img"
      aria-label={label || art.title}
      preserveAspectRatio="xMidYMid meet"
    >
      {art.paths.map((p, i) => (
        // pathLength=1 讓 draw 動畫不必算真實長度
        <path
          key={i}
          d={p.d}
          stroke={p.color}
          strokeWidth={3}
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
          pathLength={1}
          data-motion={p.motion}
        />
      ))}
    </svg>
  );
}
