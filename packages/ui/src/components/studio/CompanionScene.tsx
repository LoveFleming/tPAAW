/**
 * CompanionScene — 右欄「一起工作的 AI 朋友」
 *
 * 規格（START-HERE §3）：
 * - 整張直幅工作情境照，滿版 cover（object-position: 60% 55%），無白框、無大頭照、
 *   無常駐標題／齒輪／成員列表／任務卡／聊天按鈕（v3 的 chat UI 全部移除）
 * - 點照片切換夥伴；id 對應 agents.json（不依分頁順序）
 * - 寬度 clamp(238px, 21vw, 420px)，沿用面板調寬機制
 * - 切換時同步角色／場景／驚喜署名（署名由 StudioContext 的 partner 提供）
 * - 沒有對應場景時保留該角色原圖
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { useStudio } from "./StudioContext";
import "./studio.css";

const MIN_W = 238;
const MAX_W = 420;
const LS_WIDTH = "paaw.studio.scene.width";

function defaultWidth() {
  if (typeof window === "undefined") return 300;
  return Math.round(Math.min(MAX_W, Math.max(MIN_W, window.innerWidth * 0.21)));
}

function loadWidth(): number {
  try {
    const raw = Number(localStorage.getItem(LS_WIDTH));
    if (Number.isFinite(raw) && raw >= MIN_W && raw <= MAX_W) return raw;
  } catch {}
  return defaultWidth();
}

export default function CompanionScene() {
  const { t } = useI18n();
  const { partner, night } = useStudio();
  const [width, setWidth] = useState<number>(() => loadWidth());
  const [custom, setCustom] = useState<boolean>(() => {
    try { return !!localStorage.getItem(LS_WIDTH); } catch { return false; }
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startX: number; startW: number } | null>(null);

  useEffect(() => {
    if (!custom) return;
    try { localStorage.setItem(LS_WIDTH, String(width)); } catch {}
  }, [width, custom]);

  const onDragStart = useCallback((e: React.MouseEvent) => {
    const startW = rootRef.current?.getBoundingClientRect().width ?? width;
    dragRef.current = { startX: e.clientX, startW };
    setCustom(true);
    const move = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      const next = dragRef.current.startW - (ev.clientX - dragRef.current.startX);
      setWidth(Math.max(MIN_W, Math.min(MAX_W, Math.round(next))));
    };
    const up = () => {
      dragRef.current = null;
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    e.preventDefault();
  }, [width]);

  return (
    <div
      ref={rootRef}
      className={`studio-scene${night ? " is-night" : ""}`}
      style={custom ? { width } : undefined}
      data-studio-companion
    >
      <div className="studio-scene-grip" onMouseDown={onDragStart} title={t("studio.resize")} aria-hidden="true" />
      {/* 2026-12-22 Fleming：人太滿 → 整張照完整呈現（不裁切），上下/左右留白由模糊場景延伸填滿 */}
      <img className="studio-scene-bg" key={`bg-${partner.id}`} src={partner.photo} alt="" aria-hidden="true" draggable={false} />
      <div
        className="studio-scene-btn"
        title={`${partner.name} · ${partner.scene}`}
        aria-label={`${partner.name}（${partner.role}）`}
        data-studio-companion-name={partner.name}
      >
        {/* key 讓切換夥伴時重新淡入；2026-12-22 Fleming：夥伴跟著 AI tab 走，點照片不再輪播 */}
        <img key={partner.id} src={partner.photo} alt="" draggable={false} />
      </div>
    </div>
  );
}
