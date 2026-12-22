/**
 * SurpriseOverlay — 跨區驚喜動畫層（透明 overlay，pointer-events:none、aria-hidden）
 *
 * 規格（START-HERE §4）：
 * - 一次只播一個；新事件／Esc／專注／頁面隱藏／卸載／切專案都清掉計時器、節點與變暗效果
 *   （清理責任在 StudioContext，這裡只負責「effect 改變就拆乾淨」）
 * - 蝴蝶：右側工作室 → 左側松樹，6.1s 飛行 + 2.6s 慢拍 + 0.9s 淡出；用當下 DOM 座標，
 *   移動盆栽後重新定位；找不到時落在可見架板或側欄邊緣
 * - 螢火蟲：右側場景轉暗 + 約 24 個微光點上飄明滅，9s 後復原
 * - 便條／笑話／禮物：右側署名紙卡（收下才動架子）
 * - 尊重 prefers-reduced-motion：改靜態或短淡入，不自動飛行
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../../../i18n";
import { useStudio } from "../StudioContext";
import {
  DEMO_GIFT_EVENT, DEMO_GIFT_ID, DEMO_GIFT_TEXT, DEMO_JOKES,
} from "../studioDemoData";
import "../studio.css";

const BUTTERFLY_SVG = (uid: number) => `
<svg viewBox="0 0 60 60" width="50" height="50">
  <defs>
    <linearGradient id="azure${uid}" x2="0.6" y2="1">
      <stop stop-color="#244481"/><stop offset=".58" stop-color="#35d6df"/><stop offset="1" stop-color="#146295"/>
    </linearGradient>
    <g id="pair${uid}" stroke="#172e44" fill="url(#azure${uid})" stroke-width="2.5">
      <path d="M30 31Q24 13 6 8Q1 26 16 31Q6 45 17 49Q27 50 30 31Z"/>
      <path d="M29 32L7 11M29 32L5 20M29 32L15 30M29 32L14 43M29 32L22 48" stroke-width=".7"/>
      <circle cx="10" cy="15" r="1.7" fill="white" stroke="none"/>
    </g>
  </defs>
  <g class="wing"><use href="#pair${uid}"/><use href="#pair${uid}" transform="translate(60 0) scale(-1 1)"/></g>
  <path d="M30 40V23L25 16M30 23L35 16" stroke="#182536" stroke-width="2" fill="none"/>
</svg>`;

interface CardPos { top: number; left: number; width: number; }

export default function SurpriseOverlay() {
  const { t } = useI18n();
  const {
    effect, clearSurprise, partner, reducedMotion, addNote, addGift, revealShelf, say, toast, setNight,
  } = useStudio();
  const fxRef = useRef<HTMLDivElement>(null);
  const [jokeIdx, setJokeIdx] = useState(0);
  const [cardPos, setCardPos] = useState<CardPos | null>(null);

  const kind = effect?.kind ?? null;
  const seq = effect?.seq ?? 0;
  const isCard = kind === "note" || kind === "joke" || kind === "gift";

  /** 紙卡位置：右側夥伴照上方；corner=left（P2）錨左側木架；窄螢幕貼右上角 */
  const measureCard = useCallback(() => {
    const vw = window.innerWidth;
    // P2：LLM 決定從哪一角出 — left=使用者的木架區
    const host = (effect?.corner === "left"
      ? document.querySelector("[data-studio-shelf]")
      : document.querySelector("[data-studio-companion]")) as HTMLElement | null;
    if (host) {
      const r = host.getBoundingClientRect();
      const width = Math.min(300, Math.max(200, r.width - 22));
      setCardPos({ top: Math.max(10, r.top + Math.max(10, r.height * 0.06)), left: Math.max(8, r.right - width - 11), width });
    } else {
      const width = Math.min(320, vw - 24);
      setCardPos({ top: 72, left: Math.max(12, vw - width - 12), width });
    }
  }, []);

  useEffect(() => {
    if (!isCard) return;
    measureCard();
    const onRz = () => measureCard();
    window.addEventListener("resize", onRz);
    return () => window.removeEventListener("resize", onRz);
  }, [isCard, seq, measureCard]);

  useEffect(() => {
    if (kind === "joke") setJokeIdx(0);
  }, [kind, seq]);

  // ── 動畫：effect 改變就重播；effect 結束／更換／卸載就拆乾淨 ──
  useEffect(() => {
    const host = fxRef.current;
    if (!host || !kind) return;
    const timers: number[] = [];
    const later = (fn: () => void, ms: number) => { timers.push(window.setTimeout(fn, ms)); };

    if (kind === "butterfly") {
      // 用當下 DOM 座標：移動過盆栽也能重新定位
      const shelf = document.querySelector("[data-studio-shelf]") as HTMLElement | null;
      const plant = document.querySelector('[data-studio-decor="bonsai"]') as HTMLElement | null;
      const shelfRect = shelf?.getBoundingClientRect();
      const plantRect = plant?.getBoundingClientRect();
      let targetX = plantRect
        ? plantRect.left + plantRect.width * 0.54
        : shelfRect ? shelfRect.left + shelfRect.width * 0.34 : window.innerWidth * 0.1;
      let targetY = plantRect
        ? plantRect.top + plantRect.height * 0.16
        : shelfRect ? shelfRect.top + 110 : window.innerHeight * 0.45;
      // 夾在可見範圍（找不到落架板時落在側欄邊緣）
      targetX = Math.max(30, Math.min(window.innerWidth - 30, targetX));
      targetY = Math.max(56, Math.min(window.innerHeight - 36, targetY));

      const bug = document.createElement("div");
      bug.className = "studio-bug";
      bug.innerHTML = BUTTERFLY_SVG(seq);
      host.appendChild(bug);
      const wing = bug.querySelector(".wing") as HTMLElement | null;

      if (reducedMotion) {
        // 靜態：直接出現在落點，短淡入淡出，不自動飛行
        bug.style.transform = `translate(${targetX - 25}px, ${targetY - 25}px)`;
        bug.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300, fill: "forwards" });
        later(() => { bug.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 600, fill: "forwards" }); }, 2200);
        later(() => bug.remove(), 3000);
      } else {
        const w = window.innerWidth;
        const h = window.innerHeight;
        const points: Keyframe[] = [];
        for (let i = 0; i <= 150; i++) {
          const f = i / 150;
          const g = f * f * (3 - 2 * f);
          const px = w * 0.93 + (targetX - w * 0.93) * g;
          const py = h * 0.47 + (targetY - h * 0.47) * g + Math.sin(f * 15) * h * 0.125 * Math.sin(Math.PI * f);
          points.push({ transform: `translate(${px - 25}px, ${py - 25}px) rotate(${-55 + Math.cos(f * 15) * 32 + 60 * g}deg)` });
        }
        bug.animate(points, { duration: 6100, fill: "forwards" });
        // 停在松樹上：翅膀慢拍 2.6s，再 0.9s 淡出
        later(() => {
          if (wing) wing.style.animationDuration = "1s";
          bug.animate([{ opacity: 1 }, { opacity: 0 }], { delay: 2600, duration: 900, fill: "forwards" });
        }, 6100);
        later(() => bug.remove(), 6100 + 3600);
      }
    }

    if (kind === "fireflies") {
      setNight(true);
      const scene = document.querySelector("[data-studio-companion]") as HTMLElement | null;
      const r = scene?.getBoundingClientRect();
      const area = r ?? {
        left: window.innerWidth * 0.62, top: window.innerHeight * 0.12,
        width: window.innerWidth * 0.36, height: window.innerHeight * 0.76,
      };
      for (let i = 0; i < 24; i++) {
        const dot = document.createElement("i");
        dot.className = "studio-spark";
        dot.style.left = `${area.left + area.width * (0.12 + Math.random() * 0.75)}px`;
        dot.style.top = `${area.top + area.height * (0.18 + Math.random() * 0.8)}px`;
        dot.style.opacity = "0";
        host.appendChild(dot);
        dot.animate([
          { opacity: 0 },
          { opacity: 1, transform: reducedMotion ? "none" : "translate(16px, -40px)" },
          { opacity: 0.3 },
          { opacity: 0.9, transform: reducedMotion ? "none" : "translate(-18px, -100px)" },
          { opacity: 0, transform: reducedMotion ? "none" : "translate(8px, -150px)" },
        ], { duration: 6500, delay: Math.random() * 2200, fill: "forwards" });
      }
      later(() => {
        setNight(false);
        host.querySelectorAll(".studio-spark").forEach(n => n.remove());
      }, 9000);
    }

    return () => {
      timers.forEach(id => window.clearTimeout(id));
      host.replaceChildren();
      setNight(false);
    };
  }, [kind, seq, reducedMotion, setNight]);

  const acceptNote = () => {
    // 保留原意與署名；收下才動架子
    const text = effect?.note || partner.note;
    const id = addNote({ text: `${text} — ${partner.name}`, color: 0, author: partner.name });
    revealShelf(id);
    say(t("studio.noteSaved"));
    clearSurprise();
  };

  const placeGift = () => {
    // LLM 小程式禮物（驚喜 prompt 2026-12-23：善用飾品寫小程式）；沒有 LLM 文字時退回示範火箭
    if (effect?.note) {
      const { id, isNew } = addGift({
        giftId: "partner:handmade-program", // 夢件限定飾品：重複收下會提示已經有了
        event: t("studio.giftLLMEvent"),
        text: effect.note,
        author: partner.name,
      });
      revealShelf(id);
      say(isNew ? t("studio.giftPlaced") : t("studio.giftAlready"));
    } else {
      const { id, isNew } = addGift({
        giftId: DEMO_GIFT_ID,
        event: DEMO_GIFT_EVENT,
        text: DEMO_GIFT_TEXT,
        author: partner.name,
      });
      revealShelf(id);
      say(isNew ? t("studio.giftPlaced") : t("studio.giftAlready"));
    }
    clearSurprise();
  };

  const title = kind === "note"
    ? `${partner.name} · ${t("studio.noteTitle")}`
    : kind === "gift"
      ? `${partner.name} · ${t("studio.giftTitle")}`
      : t("studio.jokeTitle");

  // P2（2026-12-22）：LLM 生成的文字優先；demo 資料只是 fallback
  const body = kind === "note"
    ? (effect?.note || partner.note)
    : kind === "gift"
      ? (effect?.note || DEMO_GIFT_TEXT)
      : (effect?.note || DEMO_JOKES[jokeIdx % DEMO_JOKES.length]);

  return (
    <>
      {/* 動畫層：透明、不搶焦點、不擋文字選取 */}
      <div className="studio-fx" aria-hidden="true">
        <div ref={fxRef} />
        {isCard && cardPos && (
          <div
            className="studio-card"
            style={{ top: cardPos.top, left: cardPos.left, width: cardPos.width }}
            onPointerDown={e => e.stopPropagation()}
          >
            <b>{title}</b>
            <p>{body}</p>
            <div className="studio-card-actions">
              {kind === "note" && (
                <>
                  <button type="button" onClick={acceptNote}>{t("studio.noteAccept")}</button>
                  <button type="button" onClick={clearSurprise}>{t("studio.noteDismiss")}</button>
                </>
              )}
              {kind === "gift" && (
                <>
                  <button type="button" onClick={placeGift}>{t("studio.giftPlace")}</button>
                  <button type="button" onClick={clearSurprise}>{t("studio.noteDismiss")}</button>
                </>
              )}
              {kind === "joke" && (
                <>
                  <button type="button" onClick={() => setJokeIdx(i => i + 1)}>{t("studio.jokeNext")}</button>
                  <button type="button" onClick={clearSurprise}>{t("studio.noteDismiss")}</button>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 提示訊息放在 aria-hidden 之外，讀屏才聽得到 */}
      {toast && <div className="studio-toast" role="status" aria-live="polite">{toast}</div>}
    </>
  );
}
