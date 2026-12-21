/**
 * AICompanionPanel — AI 夥伴陪伴區（2026-12-21 Fleming spec v2）
 *
 * 「好朋友不需要一直說話，知道他在身邊就很好。」
 *
 * - 右側欄：active agent 大照片（4:5）+ 偶爾出現的 LLM 動態陪伴訊息（禁止罐頭 pool）
 * - 訊息 30~60 秒自動淡出；♡/☺/👎/💬 輕量回饋；💬 原地展開偏好輸入
 * - 全域 cooldown（跨 agent 共用）、背景 tab 不觸發、使用者打字中不觸發、reduced-motion 友善
 * - 零 LLM 失敗 fallback：失敗/沉默 = 安靜
 * - Typography 鐵律：陪伴訊息與 chat 內文同款（text-sm leading-relaxed，14px）— 不另立字體系統
 */

import React, { useState, useRef, useEffect, useCallback } from "react";
import API_BASE from "../api";
import { useI18n } from "../i18n";

// ── localStorage keys（全域共用：cooldown 跨 agent）──
const LS_SETTINGS = "paaw.companion.settings";
const LS_STATE = "paaw.companion.state";
const MIN_W = 220, MAX_W = 320, DEF_W = 260;

type Freq = "low" | "normal";
interface CompSettings { showPhoto: boolean; messages: boolean; frequency: Freq; focusMode: boolean; width: number; collapsed: boolean; }
interface CompState { lastTrigger: number; nextAt: number; }
interface Bubble { id: string; message: string; }

const DEFAULT_SETTINGS: CompSettings = { showPhoto: true, messages: true, frequency: "normal", focusMode: false, width: DEF_W, collapsed: false };

function loadJson<T>(key: string, fallback: T): T {
  try { const v = JSON.parse(localStorage.getItem(key) || ""); return { ...fallback, ...v }; } catch { return fallback; }
}
function saveJson(key: string, v: unknown) { try { localStorage.setItem(key, JSON.stringify(v)); } catch {} }

const prefersReducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

interface Props {
  crewId: string;            // e.g. "coding.developer"
  agentKey: string;          // 穩定的 active agent 識別（切換 → 照片淡入 + 丟棄舊生成）
  avatarUrl?: string | null; // 既有 crew profile photo（原圖）
  fallbackEmoji?: string;
  accent: string;
  borderLight: string;
  bgMuted?: string;
  onRecentChat?: () => { role: "user" | "assistant"; text: string }[]; // 最近對話摘要（截斷由 server 做）
  viewportOk?: boolean;      // 外層空間不足（< 1280px）→ 強制收合成 rail
}

export default function AICompanionPanel({
  crewId, agentKey, avatarUrl, fallbackEmoji = "🤖", accent, borderLight, bgMuted, onRecentChat, viewportOk = true,
}: Props) {
  const { t: tt, locale } = useI18n();
  const [settings, setSettings] = useState<CompSettings>(() => loadJson(LS_SETTINGS, DEFAULT_SETTINGS));
  const [bubble, setBubble] = useState<Bubble | null>(null);
  const [reaction, setReaction] = useState<"like" | "funny" | "dislike" | null>(null);
  const [prefOpen, setPrefOpen] = useState(false);
  const [prefText, setPrefText] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [photoKey, setPhotoKey] = useState(agentKey);
  const [photoUrl, setPhotoUrl] = useState(avatarUrl);
  const [memView, setMemView] = useState<{ messages: { id: string; message: string; reaction: string | null; createdAt: string }[]; prefs: { text: string }[] } | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const hoverRef = useRef(false);
  const composingRef = useRef(false);
  const agentKeyRef = useRef(agentKey);
  const recentChatRef = useRef(onRecentChat); // 用 ref 取最新對話，避免 prop 身分變動重置觸發 timer
  recentChatRef.current = onRecentChat;

  const collapsed = settings.collapsed || !viewportOk;

  useEffect(() => { saveJson(LS_SETTINGS, settings); }, [settings]);

  // 切 agent：照片 200ms 淡入（key 重掛）、丟棄舊 agent 的生成結果
  useEffect(() => {
    if (agentKey !== agentKeyRef.current) {
      agentKeyRef.current = agentKey;
      abortRef.current?.abort();
      setBubble(null); setReaction(null); setPrefOpen(false); setMenuOpen(false); setMemView(null);
      setPhotoUrl(avatarUrl);
      setPhotoKey(agentKey + "|" + Date.now().toString(36));
    } else if (avatarUrl !== photoUrl && agentKey === agentKeyRef.current) {
      setPhotoUrl(avatarUrl);
    }
  }, [agentKey, avatarUrl]);

  // ── 訊息自動消失（hover / 回饋輸入中暫停）──
  const scheduleHide = useCallback((id: string, ms: number) => {
    if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      if (hoverRef.current || prefOpen) { scheduleHide(id, 10_000); return; }
      setBubble(b => (b?.id === id ? null : b));
    }, ms);
  }, [prefOpen]);

  // ── 顯示泡泡 ──
  const showBubble = useCallback((id: string, message: string) => {
    setBubble({ id, message });
    setReaction(null);
    const dur = 30_000 + Math.floor(Math.random() * 30_000); // 30~60s
    scheduleHide(id, prefersReducedMotion() ? dur : dur);
  }, [scheduleHide]);

  // ── 觸發：每 60s 檢查一次；nextAt 到了且條件允許才生成 ──
  useEffect(() => {
    const tick = async () => {
      if (document.hidden) return;                                     // 背景 tab 不觸發、不補送
      if (!settings.messages || settings.focusMode) return;
      const st: CompState = loadJson(LS_STATE, { lastTrigger: 0, nextAt: 0 });
      if (Date.now() < st.nextAt) return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.isContentEditable)) return; // 打字中不打擾
      // 本次機會用掉（silence 不 retry — spec §6）
      const base = settings.frequency === "low" ? 5400_000 : 2700_000; // low: 90~150min / normal: 45~90min
      const next = Date.now() + Math.round(base * (1 + Math.random()));
      saveJson(LS_STATE, { lastTrigger: Date.now(), nextAt: next });

      const ac = new AbortController();
      abortRef.current?.abort();
      abortRef.current = ac;
      const firedAgent = agentKeyRef.current;
      try {
        const res = await fetch(`${API_BASE}/api/coding/companion/generate`, {
          method: "POST", headers: { "Content-Type": "application/json" }, signal: ac.signal,
          body: JSON.stringify({ crewId, cwd: undefined, locale, recentChat: recentChatRef.current?.() ?? [] }),
        });
        if (!res.ok) return;                        // LLM 失敗 → 安靜略過
        const data = await res.json();
        if (ac.signal.aborted || agentKeyRef.current !== firedAgent) return; // 切 agent 丟棄舊結果
        if (data?.action === "speak" && data.id) showBubble(data.id, String(data.message));
      } catch { /* 安靜 */ }
    };
    const iv = window.setInterval(tick, 60_000);
    const onVis = () => { if (!document.hidden) tick(); }; // 回前景只做檢查（nextAt 沒到就不會送）
    document.addEventListener("visibilitychange", onVis);
    return () => { window.clearInterval(iv); document.removeEventListener("visibilitychange", onVis); };
  }, [settings.messages, settings.focusMode, settings.frequency, crewId, locale, showBubble]);

  // ── 回饋 ──
  const sendReaction = async (r: "like" | "funny" | "dislike") => {
    const next = reaction === r ? null : r; // 再點一次 = 取消
    setReaction(next);
    if (!bubble) return;
    try { await fetch(`${API_BASE}/api/coding/companion/feedback`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: bubble.id, reaction: next }) }); } catch {}
  };
  const sendPreference = async () => {
    const text = prefText.trim();
    if (!text) { setPrefOpen(false); return; }
    setPrefText(""); setPrefOpen(false);
    try { await fetch(`${API_BASE}/api/coding/companion/preference`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) }); } catch {}
  };

  // ── 寬度拖曳 ──
  const dragRef = useRef<{ startX: number; startW: number } | null>(null);
  const onDragStart = (e: React.MouseEvent) => {
    dragRef.current = { startX: e.clientX, startW: settings.width };
    const move = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      const w = dragRef.current.startW - (ev.clientX - dragRef.current.startX); // 面板在右側：往左拖變寬
      setSettings(s => ({ ...s, width: Math.max(MIN_W, Math.min(MAX_W, w)) }));
    };
    const up = () => { dragRef.current = null; window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
    e.preventDefault();
  };

  // ── 記憶檢視 / 清除 ──
  const viewMemory = async () => {
    try {
      const r = await fetch(`${API_BASE}/api/coding/companion/memory`);
      if (r.ok) { setMemView(await r.json()); setMenuOpen(false); }
    } catch {}
  };
  const clearMemory = async () => {
    if (!window.confirm(tt("companion.clearConfirm"))) return;
    try { await fetch(`${API_BASE}/api/coding/companion/memory`, { method: "DELETE" }); } catch {}
    setMemView(null);
  };

  const reduced = prefersReducedMotion();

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

      {/* header：收合 + 設定 */}
      <div className="flex items-center justify-between px-3 pt-2.5 pb-1 shrink-0">
        <span className="text-[10px] tracking-wide text-stone-400 font-medium">{tt("companion.panelTitle")}</span>
        <div className="flex items-center gap-1">
          <button onClick={() => setMenuOpen(v => !v)} title={tt("companion.settings")}
            className="w-7 h-7 flex items-center justify-center rounded-lg text-stone-400 hover:text-stone-600 hover:bg-stone-200/60 transition-colors" style={{ fontSize: 12 }}>⚙</button>
          <button onClick={() => setSettings(s => ({ ...s, collapsed: true }))} title={tt("companion.collapse")}
            className="w-7 h-7 flex items-center justify-center rounded-lg text-stone-400 hover:text-stone-600 hover:bg-stone-200/60 transition-colors" style={{ fontSize: 12 }}>▶</button>
        </div>
      </div>

      {/* 設定 popover */}
      {menuOpen && (
        <div className="absolute right-2 top-9 z-30 w-56 rounded-xl border bg-white shadow-lg p-3 space-y-2" style={{ borderColor: borderLight }}>
          <label className="flex items-center justify-between text-xs text-stone-600 cursor-pointer">
            <span>{tt("companion.showPhoto")}</span>
            <input type="checkbox" checked={settings.showPhoto} onChange={e => setSettings(s => ({ ...s, showPhoto: e.target.checked }))} />
          </label>
          <label className="flex items-center justify-between text-xs text-stone-600 cursor-pointer">
            <span>{tt("companion.messages")}</span>
            <input type="checkbox" checked={settings.messages} onChange={e => setSettings(s => ({ ...s, messages: e.target.checked }))} />
          </label>
          <label className="flex items-center justify-between text-xs text-stone-600 cursor-pointer">
            <span>{tt("companion.frequency")}</span>
            <select value={settings.frequency} onChange={e => setSettings(s => ({ ...s, frequency: e.target.value as Freq }))} className="text-xs border rounded px-1 py-0.5" style={{ borderColor: borderLight }}>
              <option value="low">{tt("companion.freqLow")}</option>
              <option value="normal">{tt("companion.freqNormal")}</option>
            </select>
          </label>
          <label className="flex items-center justify-between text-xs text-stone-600 cursor-pointer">
            <span>{tt("companion.focusMode")}</span>
            <input type="checkbox" checked={settings.focusMode} onChange={e => setSettings(s => ({ ...s, focusMode: e.target.checked }))} />
          </label>
          <div className="pt-1 border-t flex gap-2" style={{ borderColor: borderLight }}>
            <button onClick={viewMemory} className="flex-1 text-[11px] px-2 py-1 rounded-lg border text-stone-500 hover:bg-stone-50" style={{ borderColor: borderLight }}>{tt("companion.viewMemory")}</button>
            <button onClick={clearMemory} className="flex-1 text-[11px] px-2 py-1 rounded-lg border text-stone-400 hover:text-rose-500 hover:border-rose-200" style={{ borderColor: borderLight }}>{tt("companion.clearMemory")}</button>
          </div>
        </div>
      )}

      {/* 記憶檢視 */}
      {memView && (
        <div className="mx-3 mb-3 rounded-xl border bg-white p-3 text-[11px] text-stone-500 overflow-y-auto" style={{ borderColor: borderLight, maxHeight: 260 }}>
          <div className="flex items-center justify-between mb-2">
            <span className="font-semibold text-stone-600">{tt("companion.memoryTitle")}</span>
            <button onClick={() => setMemView(null)} className="text-stone-400 hover:text-stone-600">✕</button>
          </div>
          {memView.prefs.length > 0 && (
            <div className="mb-2">
              <div className="font-medium text-stone-400 mb-1">{tt("companion.prefsTitle")}</div>
              {memView.prefs.slice().reverse().map((p, i) => <div key={i} className="mb-1">💚 {p.text}</div>)}
            </div>
          )}
          <div className="font-medium text-stone-400 mb-1">{tt("companion.recentTitle")}</div>
          {memView.messages.length === 0 ? <div className="text-stone-300">{tt("companion.emptyMemory")}</div> :
            memView.messages.slice().reverse().map(m => (
              <div key={m.id} className="mb-1.5">
                {m.reaction === "like" ? "❤ " : m.reaction === "funny" ? "☺ " : m.reaction === "dislike" ? "👎 " : ""}
                {m.message}
              </div>
            ))}
        </div>
      )}

      {/* 大照片（4:5、fade-in 200ms、不加文字不疊按鈕） */}
      {settings.showPhoto && (
        <div className="px-3 pt-1 shrink-0">
          <div key={photoKey} className={reduced ? "" : "companion-photo-fade"}>
            {photoUrl ? (
              <img src={photoUrl} alt="" className="w-full object-cover object-[center_top]"
                style={{ aspectRatio: "4 / 5", borderRadius: 11, border: `1px solid ${borderLight}` }} />
            ) : (
              <div className="w-full flex items-center justify-center" style={{ aspectRatio: "4 / 5", borderRadius: 11, backgroundColor: accent + "14", border: `1px solid ${borderLight}` }}>
                <span style={{ fontSize: 44 }}>{fallbackEmoji}</span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 友善訊息泡泡（淡入 400ms / 淡出 600ms；無訊息 = 自然留白） */}
      <div className="flex-1 min-h-0 overflow-y-auto px-3 pt-3" style={{ scrollbarWidth: "thin" }}>
        {bubble && (
          <div className={reduced ? "" : "companion-bubble-in"}>
            <div className="relative rounded-xl px-3.5 py-3"
              style={{ backgroundColor: "#f7f1e8", border: "1px solid rgba(180,164,140,0.35)", color: "#57534e" }}>
              {/* 指向照片的小尖角 */}
              <div className="absolute left-5 -top-[6px] w-3 h-3 rotate-45" style={{ backgroundColor: "#f7f1e8", borderLeft: "1px solid rgba(180,164,140,0.35)", borderTop: "1px solid rgba(180,164,140,0.35)" }} />
              <p className="text-sm leading-relaxed text-left whitespace-pre-wrap">{bubble.message}</p>
            </div>

            {/* 回饋列（低調：secondary color、28px 點擊區、無計數） */}
            {!prefOpen && (
              <div className="flex items-center gap-1 mt-1.5 px-1">
                <button onClick={() => sendReaction("like")} title={tt("companion.like")}
                  className="w-7 h-7 flex items-center justify-center rounded-lg transition-colors hover:bg-stone-200/60"
                  style={{ fontSize: 14, color: reaction === "like" ? accent : "#a8a29e" }}>❤</button>
                <button onClick={() => sendReaction("funny")} title={tt("companion.funny")}
                  className="w-7 h-7 flex items-center justify-center rounded-lg transition-colors hover:bg-stone-200/60"
                  style={{ fontSize: 14, color: reaction === "funny" ? accent : "#a8a29e" }}>☺</button>
                <button onClick={() => sendReaction("dislike")} title={tt("companion.dislike")}
                  className="w-7 h-7 flex items-center justify-center rounded-lg transition-colors hover:bg-stone-200/60"
                  style={{ fontSize: 14, color: reaction === "dislike" ? accent : "#a8a29e" }}>👎</button>
                <button onClick={() => setPrefOpen(true)} title={tt("companion.tellMe")}
                  className="w-7 h-7 flex items-center justify-center rounded-lg transition-colors hover:bg-stone-200/60"
                  style={{ fontSize: 14, color: "#a8a29e" }}>💬</button>
              </div>
            )}

            {/* 💬 偏好輸入（原地展開、送出收合、IME 三層保護） */}
            {prefOpen && (
              <div className="mt-1.5 rounded-xl border bg-white p-2" style={{ borderColor: borderLight }}>
                <textarea
                  value={prefText}
                  onChange={e => setPrefText(e.target.value.slice(0, 300))}
                  onCompositionStart={() => { composingRef.current = true; }}
                  onCompositionEnd={() => { composingRef.current = false; }}
                  onKeyDown={e => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !composingRef.current) { e.preventDefault(); sendPreference(); }
                    if (e.key === "Escape") setPrefOpen(false);
                  }}
                  autoFocus
                  rows={2}
                  placeholder={tt("companion.prefPlaceholder")}
                  className="w-full text-sm leading-relaxed resize-none outline-none bg-transparent text-stone-700 placeholder:text-stone-300"
                />
                <div className="flex justify-end gap-2 mt-1">
                  <button onClick={() => setPrefOpen(false)} className="text-[11px] px-2 py-1 rounded-lg text-stone-400 hover:text-stone-600">{tt("companion.cancel")}</button>
                  <button onClick={sendPreference} disabled={!prefText.trim()}
                    className="text-[11px] px-2.5 py-1 rounded-lg border disabled:opacity-40"
                    style={{ borderColor: accent + "55", color: accent }}>{tt("companion.send")}</button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 底部留白收尾 */}
      <div className="h-3 shrink-0" />
    </div>
  );
}
