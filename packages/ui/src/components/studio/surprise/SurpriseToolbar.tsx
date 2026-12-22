/**
 * SurpriseToolbar — 「驚喜預覽」可展開工具列（中央分頁下方，日常預設藏起來）
 *
 * 規格（START-HERE §4）：
 * - 依序六個小按鈕：✦ 隨機驚喜 / 蝴蝶來訪 / 螢火蟲 / <夥伴> 的便條 / 講個笑話 / 上線禮物
 * - 預覽可立即重播，不產生正式工作事件、真實上線紀錄或模型費用
 * - 初次開啟桌面可在 1.2 秒後演出一次蝴蝶；主動點選其他效果即取消開場
 * - 專注模式收起（由呼叫端傳 hidden）
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../../../i18n";
import API_BASE from "../../../api";
import { useStudio } from "../StudioContext";
import type { SurpriseKind } from "../studioTypes";
import "../studio.css";

interface Props {
  /** 專注模式：整條收起 */
  hidden?: boolean;
}

export default function SurpriseToolbar({ hidden }: Props) {
  const { t } = useI18n();
  const { runSurprise, partner, reducedMotion, agentKey, say } = useStudio();
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const openedOnceRef = useRef(false);
  const openTimerRef = useRef<number | null>(null);

  const cancelOpening = useCallback(() => {
    if (openTimerRef.current) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  // 初次開啟：桌面且未開啟 reduced-motion 時，1.2s 後演一次蝴蝶
  useEffect(() => {
    if (hidden || !open || openedOnceRef.current) return;
    openedOnceRef.current = true;
    if (reducedMotion || window.innerWidth <= 900) return;
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      runSurprise("butterfly");
    }, 1200);
    return cancelOpening;
  }, [open, hidden, reducedMotion, runSurprise, cancelOpening]);

  useEffect(() => () => cancelOpening(), [cancelOpening]);

  const fire = (kind: SurpriseKind | "random") => {
    cancelOpening(); // 主動點選即取消開場
    runSurprise(kind);
  };

  // 手動觸發點：force 繞過冷卻/夜間靜音，直接問 LLM 要不要給驚喜（驗證 prompt 與 LLM 有沒有運作）
  const askLLM = async () => {
    cancelOpening();
    if (asking) return;
    setAsking(true);
    try {
      const r = await fetch(`${API_BASE}/api/coding/companion/surprise`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ crewId: agentKey || "coding.architect", force: true }),
      });
      if (r.ok) {
        const d = await r.json();
        if (d?.action === "show" && ["butterfly", "fireflies", "note", "joke", "gift"].includes(d.kind)) {
          runSurprise(d.kind, { note: d.note || undefined, corner: d.corner === "left" ? "left" : "right" });
        } else {
          say(t("studio.surpriseManualSilence"));
        }
      } else {
        say(t("studio.surpriseManualFail"));
      }
    } catch {
      say(t("studio.surpriseManualFail"));
    } finally {
      setAsking(false);
    }
  };

  if (hidden) return null;

  return (
    <div className="studio-surprise" role="toolbar" aria-label={t("studio.surprisePreview")}>
      {open ? (
        <>
          <button type="button" className="studio-surprise-item is-random" onClick={() => fire("random")}>✦ {t("studio.surpriseRandom")}</button>
          <button type="button" className="studio-surprise-item is-random" onClick={askLLM} disabled={asking} title={t("studio.surpriseAskLLMHint")}>🪄 {t("studio.surpriseAskLLM")}{asking ? "…" : ""}</button>
          <button type="button" className="studio-surprise-item" onClick={() => fire("butterfly")}>{t("studio.surpriseButterfly")}</button>
          <button type="button" className="studio-surprise-item" onClick={() => fire("fireflies")}>{t("studio.surpriseFireflies")}</button>
          <button type="button" className="studio-surprise-item" onClick={() => fire("note")}>{partner.name} {t("studio.surpriseNote")}</button>
          <button type="button" className="studio-surprise-item" onClick={() => fire("joke")}>{t("studio.surpriseJoke")}</button>
          <button type="button" className="studio-surprise-item" onClick={() => fire("gift")}>{t("studio.surpriseGift")}</button>
          <button type="button" className="studio-surprise-toggle" onClick={() => { cancelOpening(); setOpen(false); }} aria-expanded="true">
            {t("studio.surpriseHide")}
          </button>
        </>
      ) : (
        <button type="button" className="studio-surprise-toggle" onClick={() => setOpen(true)} aria-expanded="false">
          ✨ {t("studio.surprisePreview")}
        </button>
      )}
    </div>
  );
}
