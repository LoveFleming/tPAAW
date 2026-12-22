/**
 * StudioNarrow — 窄螢幕（≤900px）的單側抽屜控制
 *
 * 規格（START-HERE §1）：以「我的一角」及當前夥伴名字叫出單側抽屜，一次只開一側；
 * 點中央或 Esc 收起，保留中央可操作性。
 */

import React, { useEffect } from "react";
import { useI18n } from "../../i18n";
import { useStudio } from "./StudioContext";
import CompanionScene from "./CompanionScene";
import "./studio.css";

export type StudioDrawerSide = "left" | "right" | null;

export function StudioNarrowControls({ drawer, onToggle }: { drawer: StudioDrawerSide; onToggle: (side: "left" | "right") => void }) {
  const { t } = useI18n();
  const { partner } = useStudio();
  return (
    <>
      <button
        type="button"
        onClick={() => onToggle("left")}
        data-studio-drawer-toggle="left"
        aria-pressed={drawer === "left"}
        className="flex items-center gap-1 text-xs px-2 py-1 rounded transition-colors shrink-0"
        style={{ backgroundColor: drawer === "left" ? "rgba(255,255,255,0.18)" : "transparent", color: "rgba(255,255,255,0.9)" }}
        title={t("studio.tabCorner")}
      >
        🌿 {t("studio.tabCorner")}
      </button>
      <button
        type="button"
        onClick={() => onToggle("right")}
        data-studio-drawer-toggle="right"
        aria-pressed={drawer === "right"}
        className="flex items-center gap-1 text-xs px-2 py-1 rounded transition-colors shrink-0"
        style={{ backgroundColor: drawer === "right" ? "rgba(255,255,255,0.18)" : "transparent", color: "rgba(255,255,255,0.9)" }}
        title={`${t("studio.partnerLabel")}：${partner.name}`}
      >
        👤 {partner.name}
      </button>
    </>
  );
}

/** 右側夥伴抽屜（左側抽屜由 CodingIDE 的 sidebar 本體負責定位） */
export function StudioNarrowDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="absolute inset-y-0 right-0 z-40 shadow-2xl" style={{ display: "flex" }} data-studio-drawer="right">
      <CompanionScene />
    </div>
  );
}
