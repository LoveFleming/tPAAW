/**
 * AICompanionPanel — AI 夥伴陪伴區（2026-12-21 Fleming spec v3：PAAW-Companion.html 版型）
 *
 * 由上到下：
 * - 圓形置中照片（clamp(88px, 14vh, 116px)，切 agent 淡入；優先 Active Agent 原圖）
 * - 暖米色對話泡泡（朝上尖角；無訊息 = 整組隱藏）+ 回饋列 ❤/☺/👎/💬（💬 聚焦底部輸入）
 * - 三個輕量入口：陪我聊一下 / 講個笑話 / 換個角度想想（直接交給夥伴 LLM，不進 Coding Agent）
 * - 風景窗（3 張內嵌 base64，手動切換、記住選擇、不觸發模型）
 * - 底部「想跟你說…」輸入框（Enter 送出 / Shift+Enter 換行 / IME 組字保護）
 *
 * v3 變更（Fleming 2026-12-21 22:30）：
 * - 移除標題列 + 齒輪 + 設定頁；只留低調收合鈕（沿用 workspace 收合入口）
 * - 版型改為附檔 HTML 的比例；泡泡文字仍吃 Chat Message 內文 token（text-sm leading-relaxed）
 */

import React, { useState, useRef, useEffect, useCallback } from "react";
import API_BASE from "../api";
import { useI18n } from "../i18n";
import { SCENES } from "./companionScenes";

// ── localStorage keys（全域共用：cooldown 跨 agent）──
const LS_SETTINGS = "paaw.companion.settings";
const LS_STATE = "paaw.companion.state";
const LS_SCENE = "paaw.companion.scene";
const MIN_W = 220, MAX_W = 340, DEF_W = 300;

interface CompSettings { width: number; collapsed: boolean; }
interface CompState { lastTrigger: number; nextAt: number; }
interface Bubble { id: string; message: string; }

const DEFAULT_SETTINGS: CompSettings = { width: DEF_W, collapsed: false };

function loadJson<T>(key: string, fallback: T): T {
  try { const v = JSON.parse(localStorage.getItem(key) || ""); return { ...fallback, ...v }; } catch { return fallback; }
}
function saveJson(key: string, v: unknown) { try { localStorage.setItem(key, JSON.stringify(v)); } catch {} }

const prefersReducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

const BUBBLE_BG = "#fcf6ed";
const BUBBLE_BORDER = "#e8daca";

interface Props {
  crewId: string;
  agentKey: string;
  avatarUrl?: string | null;
  fallbackEmoji?: string;
  accent: string;
  borderLight: string;
  bgMuted?: string;
  onRecentChat?: () => { role: "user" | "assistant"; text: string }[];
  viewportOk?: boolean;
}

export default function AICompanionPanel({
  crewId, agentKey, avatarUrl, fallbackEmoji = "🤖", accent, borderLight, bgMuted, onRecentChat, viewportOk = true,
}: Props) {
  const { t: tt, locale } = useI18n();
  const [settings, setSettings] = useState<CompSettings>(() => {
    // 舊版 settings 有已移除欄位 — loadJson merge 只取需要的大小事項
    const v = loadJson(LS_SETTINGS, DEFAULT_SETTINGS);
    return { width: Math.max(MIN_W, Math.min(MAX_W, v.width || DEF_W)), collapsed: !!v.collapsed };
  });
  const [bubble, setBubble] = useState<Bubble | null>(null);
  const [reaction, setReaction] = useState<"like" | "funny" | "dislike" | null>(null);
  const [inputText, setInputText] = useState("");
  const [busy, setBusy] = useState(false); // 手動聊天中（失敗保留輸入可重試）
  const [photoKey, setPhotoKey] = useState(agentKey);
  const [photoUrl, setPhotoUrl] = useState(avatarUrl);
  const [sceneIdx, setSceneIdx] = useState<number>(() => {
    try { const n = Number(localStorage.getItem(LS_SCENE)); return Number.isInteger(n) && n >= 0 && n < SCENES.length ? n : 0; } catch { return 0; }
  });
  const hideTimerRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const hoverRef = useRef(false);
  const composingRef = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const feedbackTargetRef = useRef<string | null>(null); // 💬 按下 → 下一則輸入是對這句話的偏好補充
  const agentKeyRef = useRef(agentKey);
  const recentChatRef = useRef(onRecentChat);
  recentChatRef.current = onRecentChat;

  const collapsed = settings.collapsed || !viewportOk;

  useEffect(() => { saveJson(LS_SETTINGS, settings); }, [settings]);
  useEffect(() => { try { localStorage.setItem(LS_SCENE, String(sceneIdx)); } catch {} }, [sceneIdx]);

  // 切 agent：照片 200ms 淡入、丟棄舊 agent 的生成結果
  useEffect(() => {
    if (agentKey !== agentKeyRef.current) {
      agentKeyRef.current = agentKey;
      abortRef.current?.abort();
      setBubble(null); setReaction(null);
      feedbackTargetRef.current = null;
      setPhotoUrl(avatarUrl);
      setPhotoKey(agentKey + "|" + Date.now().toString(36));
    } else if (avatarUrl !== photoUrl && agentKey === agentKeyRef.current) {
      setPhotoUrl(avatarUrl);
    }
  }, [agentKey, avatarUrl]);

  // ── 主動訊息自動消失（hover 暫停；手動聊天的泡泡不計時消失）──
  const scheduleHide = useCallback((id: string, ms: number) => {
    if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      if (hoverRef.current) { scheduleHide(id, 10_000); return; }
      setBubble(b => (b?.id === id ? null : b));
    }, ms);
  }, []);

  const showBubble = useCallback((id: string, message: string, autoHideMs?: number) => {
    setBubble({ id, message });
    setReaction(null);
    if (autoHideMs) scheduleHide(id, autoHideMs);
  }, [scheduleHide]);

  // ── 主動觸發：每 60s 檢查；cooldown normal 45~90min ──
  useEffect(() => {
    const tick = async () => {
      if (document.hidden) return;
      const st: CompState = loadJson(LS_STATE, { lastTrigger: 0, nextAt: 0 });
      if (Date.now() < st.nextAt) return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.isContentEditable)) return;
      const base = 2700_000;
      saveJson(LS_STATE, { lastTrigger: Date.now(), nextAt: Date.now() + Math.round(base * (1 + Math.random())) });
      await runCompanion("/api/coding/companion/generate", {});
    };
    const iv = window.setInterval(tick, 60_000);
    const onVis = () => { if (!document.hidden) tick(); };
    document.addEventListener("visibilitychange", onVis);
    return () => { window.clearInterval(iv); document.removeEventListener("visibilitychange", onVis); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [crewId, locale]);

  // ── 共用 LLM 呼叫（generate = 可沉默；chat = 必回）──
  const runCompanion = useCallback(async (path: string, bodyExtra: Record<string, unknown>, opts?: { manual?: boolean }) => {
    const ac = new AbortController();
    abortRef.current?.abort();
    abortRef.current = ac;
    const firedAgent = agentKeyRef.current;
    if (opts?.manual) setBusy(true);
    try {
      const res = await fetch(`${API_BASE}${path}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: ac.signal,
        body: JSON.stringify({ crewId, locale, recentChat: recentChatRef.current?.() ?? [], ...bodyExtra }),
      });
      if (!res.ok) return null; // 失敗 → 安靜（手動：保留輸入可重試）
      const data = await res.json();
      if (ac.signal.aborted || agentKeyRef.current !== firedAgent) return null;
      if (data?.id && typeof data.message === "string") {
        showBubble(data.id, data.message, opts?.manual ? undefined : 30_000 + Math.floor(Math.random() * 30_000));
        return data;
      }
      return null;
    } catch { return null; } finally { if (opts?.manual) setBusy(false); }
  }, [crewId, locale, showBubble]);

  // ── 回饋 ──
  const sendReaction = async (r: "like" | "funny" | "dislike") => {
    const next = reaction === r ? null : r;
    setReaction(next);
    if (!bubble) return;
    try { await fetch(`${API_BASE}/api/coding/companion/feedback`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: bubble.id, reaction: next }) }); } catch {}
  };

  // ── 手動聊天（三入口 + 底部輸入）──
  const quickAction = async (kind: "chat" | "joke" | "perspective") => {
    if (busy) return;
    if (kind === "perspective") {
      const rc = recentChatRef.current?.() ?? [];
      if (!rc.length) { feedbackTargetRef.current = null; inputRef.current?.focus(); return; } // 無上下文 → 先補充想討論的事
    }
    await runCompanion("/api/coding/companion/chat", { kind, message: "" }, { manual: true });
  };

  const submitInput = async () => {
    const text = inputText.trim();
    if (!text || busy) return;
    // 💬 聚焦後的輸入 = 對目前這句話的偏好補充（只存偏好，不另開 LLM）
    const target = feedbackTargetRef.current;
    if (target && bubble?.id === target) {
      feedbackTargetRef.current = null;
      setInputText("");
      try { await fetch(`${API_BASE}/api/coding/companion/preference`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) }); } catch {}
      return;
    }
    const ok = await runCompanion("/api/coding/companion/chat", { kind: "chat", message: text }, { manual: true });
    if (ok) setInputText(""); // 失敗保留輸入（spec）
  };

  // ── 寬度拖曳（左緣，沿用）──
  const dragRef = useRef<{ startX: number; startW: number } | null>(null);
  const onDragStart = (e: React.MouseEvent) => {
    dragRef.current = { startX: e.clientX, startW: settings.width };
    const move = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      const w = dragRef.current.startW - (ev.clientX - dragRef.current.startX);
      setSettings(s => ({ ...s, width: Math.max(MIN_W, Math.min(MAX_W, w)) }));
    };
    const up = () => { dragRef.current = null; window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
    e.preventDefault();
  };

  const reduced = prefersReducedMotion();
  const scene = SCENES[sceneIdx];

  // ── 收合 rail ──
  if (collapsed) {
    return (
      <div className="shrink-0 flex flex-col items-center border-l" style={{ width: 30, borderColor: borderLight, backgroundColor: bgMuted }}>
        <button onClick={() => setSettings(s => ({ ...s, collapsed: false }))} title={tt("companion.expand")}
          className="w-full py-3 text-stone-400 hover:text-stone-600 transition-colors" style={{ fontSize: 13 }}>
          ◀
        </button>
        <div className="mt-2 text-lg select-none" title={tt("companion.panelTitle")}>{fallbackEmoji}</div>
      </div>
    );
  }

  return (
    <div className="shrink-0 flex flex-col min-h-0 border-l relative select-none"
      style={{ width: settings.width, borderColor: borderLight, backgroundColor: bgMuted }}
      onMouseEnter={() => { hoverRef.current = true; }}
      onMouseLeave={() => { hoverRef.current = false; }}>
      {/* 拖曳調整寬度（左緣） */}
      <div onMouseDown={onDragStart} title={tt("companion.resize")}
        className="absolute left-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-stone-300/50 z-10" />

      {/* 低調收合鈕（無標題列、無齒輪 — spec v3） */}
      <button onClick={() => setSettings(s => ({ ...s, collapsed: true }))} title={tt("companion.collapse")}
        className="absolute right-1.5 top-1.5 z-20 w-6 h-6 flex items-center justify-center rounded-lg text-stone-300 hover:text-stone-500 hover:bg-stone-200/60 transition-colors" style={{ fontSize: 11 }}>▶</button>

      {/* 中段：獨立捲動 */}
      <div className="flex-1 min-h-0 overflow-y-auto px-3.5 pt-4" style={{ scrollbarWidth: "thin" }}>
        {/* 圓形置中照片（clamp 88–116px 隨視高） */}
        <div className="flex justify-center shrink-0">
          <div key={photoKey} className={reduced ? "" : "companion-photo-fade"}>
            {photoUrl ? (
              <img src={photoUrl} alt="" className="object-cover"
                style={{ width: "clamp(88px, 14vh, 116px)", height: "clamp(88px, 14vh, 116px)", borderRadius: "50%", border: `2px solid ${borderLight}` }} />
            ) : (
              <div className="flex items-center justify-center"
                style={{ width: "clamp(88px, 14vh, 116px)", height: "clamp(88px, 14vh, 116px)", borderRadius: "50%", backgroundColor: accent + "14", border: `2px solid ${borderLight}` }}>
                <span style={{ fontSize: 40 }}>{fallbackEmoji}</span>
              </div>
            )}
          </div>
        </div>

        {/* 暖米色泡泡（無訊息 = 泡泡 + 回饋列整組隱藏，風景區多一些空間） */}
        {bubble && (
          <div className={reduced ? "" : "companion-bubble-in"}>
            <div className="relative mt-4" style={{ backgroundColor: BUBBLE_BG, border: `1px solid ${BUBBLE_BORDER}`, borderRadius: 13, padding: "11px 14px" }}>
              {/* 朝上尖角（置中，指向照片） */}
              <div className="absolute left-1/2 -translate-x-1/2 -top-[6px] w-[11px] h-[11px] rotate-45"
                style={{ backgroundColor: BUBBLE_BG, borderLeft: `1px solid ${BUBBLE_BORDER}`, borderTop: `1px solid ${BUBBLE_BORDER}` }} />
              <p className="text-sm leading-relaxed text-left whitespace-pre-wrap" style={{ color: "#57534e" }}>{bubble.message}</p>
            </div>

            {/* 回饋列：❤/☺/👎 可取消改選；💬 聚焦底部輸入補充偏好 */}
            <div className="flex items-center justify-center gap-1 mt-1.5">
              <button onClick={() => sendReaction("like")} title={tt("companion.like")}
                className="w-7 h-7 flex items-center justify-center rounded-lg transition-colors hover:bg-stone-200/60"
                style={{ fontSize: 14, color: reaction === "like" ? accent : "#a8a29e" }}>❤</button>
              <button onClick={() => sendReaction("funny")} title={tt("companion.funny")}
                className="w-7 h-7 flex items-center justify-center rounded-lg transition-colors hover:bg-stone-200/60"
                style={{ fontSize: 14, color: reaction === "funny" ? accent : "#a8a29e" }}>☺</button>
              <button onClick={() => sendReaction("dislike")} title={tt("companion.dislike")}
                className="w-7 h-7 flex items-center justify-center rounded-lg transition-colors hover:bg-stone-200/60"
                style={{ fontSize: 14, color: reaction === "dislike" ? accent : "#a8a29e" }}>👎</button>
              <button onClick={() => { feedbackTargetRef.current = bubble.id; inputRef.current?.focus(); }} title={tt("companion.tellMe")}
                className="w-7 h-7 flex items-center justify-center rounded-lg transition-colors hover:bg-stone-200/60"
                style={{ fontSize: 14, color: feedbackTargetRef.current === bubble.id ? accent : "#a8a29e" }}>💬</button>
            </div>
          </div>
        )}

        {/* 三個輕量入口 — 點一下直接交給目前夥伴，不傳給 Coding Agent */}
        <div className="mt-4 space-y-1.5 shrink-0">
          {([
            { kind: "chat", icon: "💬", label: tt("companion.chat") },
            { kind: "joke", icon: "😄", label: tt("companion.joke") },
            { kind: "perspective", icon: "🔄", label: tt("companion.perspective") },
          ] as const).map(a => (
            <button key={a.kind} onClick={() => quickAction(a.kind)} disabled={busy}
              className="w-full flex items-center gap-2.5 rounded-xl border bg-white px-3 text-left text-sm text-stone-600 transition-colors hover:bg-stone-50 disabled:opacity-40"
              style={{ borderColor: "#e4e2db", minHeight: 36 }}>
              <span aria-hidden="true">{a.icon}</span>
              <span className="flex-1">{a.label}</span>
              <span className="text-stone-300 text-xs">›</span>
            </button>
          ))}
        </div>

        {/* 風景窗 — 手動切換、記住選擇、不觸發模型 */}
        <div className="mt-4 shrink-0">
          <img src={scene.src} alt={scene.name} aria-label={scene.name}
            className="w-full object-cover" style={{ height: "clamp(122px, 22vh, 200px)", borderRadius: 11 }} />
          <div className="flex items-center mt-1.5 text-[13px]" style={{ color: "#696a63" }}>
            <button onClick={() => setSceneIdx(i => (i - 1 + SCENES.length) % SCENES.length)} title={tt("companion.scenePrev")} aria-label={tt("companion.scenePrev")}
              className="w-7 h-7 flex items-center justify-center rounded-lg hover:bg-stone-200/60 transition-colors">‹</button>
            <span className="flex-1 text-center" aria-live="polite">{scene.name}</span>
            <button onClick={() => setSceneIdx(i => (i + 1) % SCENES.length)} title={tt("companion.sceneNext")} aria-label={tt("companion.sceneNext")}
              className="w-7 h-7 flex items-center justify-center rounded-lg hover:bg-stone-200/60 transition-colors">›</button>
          </div>
        </div>

        <div className="h-2" />
      </div>

      {/* 底部固定輸入框 — Enter 送出 / Shift+Enter 換行 / IME 組字保護 */}
      <div className="shrink-0 px-3 pb-3 pt-1">
        <div className="flex items-end rounded-xl border bg-white" style={{ borderColor: "#d5d8d0", padding: "5px 6px 5px 10px" }}>
          <textarea
            ref={inputRef}
            value={inputText}
            onChange={e => setInputText(e.target.value.slice(0, 500))}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !composingRef.current) { e.preventDefault(); submitInput(); }
            }}
            rows={1}
            placeholder={tt("companion.sayPlaceholder")}
            aria-label={tt("companion.sayPlaceholder")}
            className="flex-1 min-w-0 text-sm leading-relaxed resize-none outline-none bg-transparent text-stone-700 placeholder:text-stone-300"
            style={{ padding: "3px 0", maxHeight: 108, overflowY: "auto" }} />
          <button onClick={submitInput} disabled={busy || !inputText.trim()} title={tt("companion.send")} aria-label={tt("companion.send")}
            className="shrink-0 w-7 h-7 flex items-center justify-center rounded-lg transition-colors disabled:opacity-30"
            style={{ color: accent }}>➤</button>
        </div>
      </div>
    </div>
  );
}
