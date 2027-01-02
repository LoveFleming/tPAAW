/**
 * StudioV2 — My Studio v2.0（2026-12-27 Fleming 定案）
 *
 * 設計原則
 *  - 只換視覺外殼：Coding App 是同一棵元件樹、同一個 instance（不重掛、不重連、不掉草稿）
 *  - 七個場景只換底圖與 theme tokens；themeId 不當 key
 *  - 私人區（談心／便條／收藏／回憶）與工作區資料完全分開：
 *      工作 Agent 拿不到這裡的內容；談心呼叫 companion/chat 時「不帶 cwd、不帶 recentChat」
 *  - 本機儲存只用於 UI 狀態；正式帳號/授權仍走既有 per-user 機制
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import API_BASE from "../../../api";
import {
  DEFAULT_SCENE_ID,
  STUDIO_SCENES,
  sceneById,
  sceneIndexById,
  type StudioScene,
} from "./studioScenes";
import { StudioArtView, validateArt, normalizeArt, type Art, type ArtMood } from "./studioArt";
import kingPortrait from "../../../assets/studio/yuanbao-king.png";
import "./studioV2.css";

// ── 型別 ─────────────────────────────────────────────────────────
export interface StudioNote { id: string; text: string; at: number }
export interface StudioWork {
  id: string;
  text: string;
  sceneId: string;
  at: number;
  /** v2.1：角落 AI 的作品（有 art 就顯示線畫，text 當作品名稱） */
  art?: Art;
  partnerName?: string;
  artV?: number;
}
export interface StudioMemory {
  id: string;
  text: string;
  sceneId: string;
  partnerName: string;
  at: number;
  /** v2.1：當時的作品與選擇（重播不再問 LLM，也不會重跑任何工具） */
  art?: Art;
  pick?: number;
  artV?: number;
}
export type TalkRole = "user" | "assistant" | "sys";
export interface TalkGift { kind: string; title: string; html: string }
export interface TalkMsg { role: TalkRole; text: string; at: number; gift?: TalkGift }
export interface TalkThread { messages: TalkMsg[]; draft: string }

interface StudioStore {
  sceneId: string;
  density: number;
  focus: boolean;
  reduced: boolean;
  notes: StudioNote[];
  works: StudioWork[];
  memories: StudioMemory[];
  talks: Record<string, TalkThread>;
}

const STORE_VERSION = 1;
const LS_PREFIX = `paaw.studio.v2.v${STORE_VERSION}`;

/** 🖼 小元寶國王的自畫像（2027-01-02 國王親繪）— 我的角落飾品：木架擺畫，點一下迸出金光 ✨ */
function KingPortrait() {
  const [sparks, setSparks] = useState<{ id: number; x: number; y: number }[]>([]);
  const seq = useRef(0);
  const greet = () => {
    // 點一下：6 粖金光從畫像周圍迸出
    const batch = Array.from({ length: 6 }, () => ({
      id: ++seq.current,
      x: 12 + Math.random() * 76,
      y: 18 + Math.random() * 55,
    }));
    setSparks(s => [...s.slice(-12), ...batch]);
    window.setTimeout(() => {
      const ids = new Set(batch.map(b => b.id));
      setSparks(s => s.filter(p => !ids.has(p.id)));
    }, 1500);
  };
  return (
    <div className="sv2-king">
      <button type="button" className="sv2-king-btn" onClick={greet} aria-label="向小元寶國王請安" title="小元寶國王親繪的自畫像">
        <img src={kingPortrait} alt="小元寶國王親繪的自畫像（皇冠布偶）" draggable={false} />
      </button>
      {sparks.map(p => (
        <i key={p.id} style={{ left: `${p.x}%`, top: `${p.y}%` }} aria-hidden="true">✨</i>
      ))}
      <small>小元寶國王的自畫像</small>
    </div>
  );
}

function studioUserId(): string {
  try {
    for (const k of ["paaw.user.id", "paaw.userId", "paaw.user"]) {
      const raw = localStorage.getItem(k);
      if (!raw) continue;
      try {
        const j = JSON.parse(raw);
        const v = j?.id ?? j?.username ?? j?.name ?? j?.email;
        if (v) return String(v);
      } catch {
        if (raw.length <= 64) return raw;
      }
    }
  } catch {}
  return "local";
}

const storeKey = () => `${LS_PREFIX}:${studioUserId()}`;
const modeKey = () => `${LS_PREFIX}.mode`;

const uid = () =>
  (typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `x${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`);

function seedNotes(): StudioNote[] {
  const now = Date.now();
  return [
    { id: uid(), text: "點右下「便條」可以新增／編輯。", at: now },
    { id: uid(), text: "切景不會弄丟工作草稿。", at: now + 1 },
  ];
}

function defaultStore(): StudioStore {
  return {
    sceneId: DEFAULT_SCENE_ID,
    density: 22,
    focus: false,
    reduced: false,
    notes: seedNotes(),
    works: [],
    memories: [],
    talks: {},
  };
}

function sanitizeStore(raw: any): StudioStore {
  const base = defaultStore();
  if (!raw || typeof raw !== "object") return base;
  const asArray = <T,>(v: any): T[] => (Array.isArray(v) ? (v as T[]) : []);
  const notes = asArray<any>(raw.notes)
    .filter(n => n && typeof n.text === "string")
    .map(n => ({ id: String(n.id || uid()), text: String(n.text).slice(0, 500), at: Number(n.at) || Date.now() }));
  const works = asArray<any>(raw.works)
    .filter(w => w && typeof w.text === "string")
    .map(w => ({
      id: String(w.id || uid()),
      text: String(w.text).slice(0, 2000),
      sceneId: String(w.sceneId || DEFAULT_SCENE_ID),
      at: Number(w.at) || Date.now(),
      ...(validateArt(w.art) ? { art: w.art as Art, artV: 1 } : {}),
      ...(typeof w.partnerName === "string" && w.partnerName ? { partnerName: String(w.partnerName).slice(0, 40) } : {}),
    }));
  const memories = asArray<any>(raw.memories)
    .filter(m => m && (typeof m.text === "string" || validateArt(m.art)))
    .map(m => ({
      id: String(m.id || uid()),
      text: String(m.text ?? "").slice(0, 2000),
      sceneId: String(m.sceneId || DEFAULT_SCENE_ID),
      partnerName: String(m.partnerName || "").slice(0, 40),
      at: Number(m.at) || Date.now(),
      ...(validateArt(m.art) ? { art: m.art as Art, artV: 1 } : {}),
      ...(Number.isInteger(m.pick) && m.pick >= 0 && m.pick <= 1 ? { pick: Number(m.pick) } : {}),
    }));
  const talks: Record<string, TalkThread> = {};
  if (raw.talks && typeof raw.talks === "object") {
    for (const [k, v] of Object.entries<any>(raw.talks)) {
      if (!v || typeof v !== "object") continue;
      talks[k] = {
        draft: typeof v.draft === "string" ? v.draft.slice(0, 1200) : "",
        messages: asArray<any>(v.messages)
          .filter(m => m && typeof m.text === "string" && ["user", "assistant", "sys"].includes(m.role))
          .slice(-200)
          .map(m => {
            const msg: TalkMsg = { role: m.role, text: String(m.text).slice(0, 4000), at: Number(m.at) || Date.now() };
            // 2026-12-29：保留禮物卡片（AI 遞的互動小卡片，sanitize 同 server 規則）
            const g = m.gift;
            if (m.role === "assistant" && g && typeof g === "object" && typeof g.html === "string"
              && g.html.length <= 8000 && !/https?:|fetch\(|XMLHttpRequest|import\(|document\.cookie|window\.parent|parent\.|top\.|<script[^>]*\ssrc|<iframe|<link|<object|<embed/i.test(g.html)) {
              msg.gift = { kind: String(g.kind || "custom").slice(0, 16), title: String(g.title || "小禮物").slice(0, 24), html: g.html };
            }
            return msg;
          }),
      };
    }
  }
  return {
    sceneId: typeof raw.sceneId === "string" ? raw.sceneId : base.sceneId,
    density: Number.isFinite(raw.density) ? Math.min(90, Math.max(8, Number(raw.density))) : base.density,
    focus: !!raw.focus,
    reduced: !!raw.reduced,
    notes: Array.isArray(raw.notes) ? notes : base.notes,
    works,
    memories,
    talks,
  };
}

function loadStore(): StudioStore {
  try {
    const raw = localStorage.getItem(storeKey());
    if (!raw) return defaultStore();
    return sanitizeStore(JSON.parse(raw));
  } catch {
    return defaultStore();
  }
}

// ── Hook：狀態 + 動作（CodingIDE 只需拿 on / scene / 動作）─────────
export function useStudioV2() {
  const [on, setOn] = useState<boolean>(() => {
    try { return localStorage.getItem(modeKey()) === "1"; } catch { return false; }
  });
  const [store, setStore] = useState<StudioStore>(loadStore);
  const [resting, setResting] = useState(false);
  const [switching, setSwitching] = useState(false);

  const scene = sceneById(store.sceneId);
  const sceneIndex = sceneIndexById(store.sceneId);

  useEffect(() => {
    try { localStorage.setItem(modeKey(), on ? "1" : "0"); } catch {}
  }, [on]);

  useEffect(() => {
    try { localStorage.setItem(storeKey(), JSON.stringify(store)); } catch {}
  }, [store]);

  // 離開 studio 時把「看風景」收起來，避免下次進來卡在全景
  useEffect(() => { if (!on) setResting(false); }, [on]);

  const enter = useCallback(() => setOn(true), []);
  const exit = useCallback(() => { setResting(false); setOn(false); }, []);
  const toggle = useCallback(() => setOn(v => !v), []);

  /** 先解碼新圖再切換；失敗保留舊圖（spec §2） */
  const setSceneIndex = useCallback((index: number) => {
    const next = STUDIO_SCENES[index];
    if (!next) return;
    setSwitching(true);
    const img = new Image();
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      setSwitching(false);
      if (ok) setStore(s => (s.sceneId === next.id ? s : { ...s, sceneId: next.id }));
    };
    img.onload = () => finish(true);
    img.onerror = () => finish(false);
    img.src = next.image;
    // 快取命中時 onload 可能不會再觸發
    if (img.complete && img.naturalWidth > 0) finish(true);
  }, []);

  const addNote = useCallback((text: string) => {
    const t = text.trim().slice(0, 500);
    if (!t) return;
    setStore(s => ({ ...s, notes: [...s.notes, { id: uid(), text: t, at: Date.now() }] }));
  }, []);
  const updateNote = useCallback((id: string, text: string) => {
    const t = text.trim().slice(0, 500);
    if (!t) return;
    setStore(s => ({ ...s, notes: s.notes.map(n => (n.id === id ? { ...n, text: t } : n)) }));
  }, []);
  /** 置頂＝移到最前（桌面只顯示最前兩張） */
  const pinNote = useCallback((id: string) => {
    setStore(s => {
      const hit = s.notes.find(n => n.id === id);
      if (!hit) return s;
      return { ...s, notes: [hit, ...s.notes.filter(n => n.id !== id)] };
    });
  }, []);
  const deleteNote = useCallback((id: string) => {
    setStore(s => ({ ...s, notes: s.notes.filter(n => n.id !== id) }));
  }, []);

  const addWork = useCallback((text: string, sceneId: string, extra?: { art?: Art; partnerName?: string }) => {
    const art = extra?.art && validateArt(extra.art) ? extra.art : undefined;
    const t = (art ? art.title : text).trim().slice(0, 2000);
    if (!t) return;
    setStore(s => ({
      ...s,
      works: [{
        id: uid(), text: t, sceneId, at: Date.now(),
        ...(art ? { art, artV: 1 } : {}),
        ...(extra?.partnerName ? { partnerName: extra.partnerName.slice(0, 40) } : {}),
      }, ...s.works],
    }));
  }, []);
  const deleteWork = useCallback((id: string) => {
    setStore(s => ({ ...s, works: s.works.filter(w => w.id !== id) }));
  }, []);
  const clearWorks = useCallback(() => setStore(s => ({ ...s, works: [] })), []);

  const addMemory = useCallback((text: string, sceneId: string, partnerName: string, extra?: { art?: Art; pick?: number }) => {
    const art = extra?.art && validateArt(extra.art) ? extra.art : undefined;
    const t = (text || art?.title || "").trim().slice(0, 2000);
    if (!t) return;
    setStore(s => ({
      ...s,
      memories: [{
        id: uid(), text: t, sceneId, partnerName, at: Date.now(),
        ...(art ? { art, artV: 1 } : {}),
        ...(Number.isInteger(extra?.pick) ? { pick: Number(extra?.pick) } : {}),
      }, ...s.memories],
    }));
  }, []);
  const deleteMemory = useCallback((id: string) => {
    setStore(s => ({ ...s, memories: s.memories.filter(m => m.id !== id) }));
  }, []);

  const talkOf = useCallback(
    (partnerId: string): TalkThread => store.talks[partnerId] || { messages: [], draft: "" },
    [store.talks],
  );
  const setTalk = useCallback((partnerId: string, fn: (t: TalkThread) => TalkThread) => {
    setStore(s => {
      const cur = s.talks[partnerId] || { messages: [], draft: "" };
      return { ...s, talks: { ...s.talks, [partnerId]: fn(cur) } };
    });
  }, []);

  const setFocus = useCallback((v: boolean) => setStore(s => ({ ...s, focus: v })), []);
  const setReduced = useCallback((v: boolean) => setStore(s => ({ ...s, reduced: v })), []);
  const setDensity = useCallback((v: number) => {
    const d = Math.min(90, Math.max(8, Math.round(v)));
    setStore(s => ({ ...s, density: d }));
  }, []);

  return {
    on, enter, exit, toggle,
    scene, sceneIndex, setSceneIndex, switching,
    resting, setResting,
    store, talkOf, setTalk,
    addNote, updateNote, pinNote, deleteNote,
    addWork, deleteWork, addMemory, deleteMemory, clearWorks,
    setFocus, setReduced, setDensity,
  };
}

export type StudioV2Api = ReturnType<typeof useStudioV2>;

// ── 小工具 ───────────────────────────────────────────────────────
/** 自主驚喜：停止操作多久之後可以出現（預覽用 13 秒；冷卻與額度由 server 控） */
const ART_IDLE_MS = 13_000;

interface CornerArt {
  art: Art;
  sceneId: string;
  partnerName: string;
  at: number;
  source: string;
}
/** 去掉模型自己加的「Priya 說：」前綴（名稱已顯示在泡泡上） */
// 2026-12-29 禮物卡片：AI 自由決定遞的互動小卡片，沙箱 iframe 渲染（allow-scripts、無同源權限）
const GIFT_EMOJI: Record<string, string> = {
  breathe: "🌬️", comfort: "🤍", humor: "😄", insight: "💡", celebrate: "🎉", grounding: "🌿", custom: "✨",
};
function TalkGiftCard({ gift }: { gift: TalkGift }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="sv2-gift">
      <button type="button" className="sv2-gift-head" onClick={() => setOpen(o => !o)}>
        <span className="sv2-gift-emoji" aria-hidden="true">{GIFT_EMOJI[gift.kind] || "✨"}</span>
        <span className="sv2-gift-title">{gift.title}</span>
        <span className="sv2-gift-hint">{open ? "收起 ▴" : "打開 ▸"}</span>
      </button>
      {open && (
        <iframe
          className="sv2-gift-frame"
          sandbox="allow-scripts"
          srcDoc={`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0">${gift.html}</body></html>`}
          title={gift.title}
        />
      )}
    </div>
  );
}

// 2026-12-29 談心訊息時間戳：今天只顯時分，別的天加日期
function fmtTalkTime(at?: number) {
  if (!at) return "";
  const d = new Date(at);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

function stripSpeaker(text: string, name: string) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`^\\s*${esc}\\s*(說|：|:)?\\s*`), "").trim() || text;
}
const fmtTime = (ms: number) =>
  new Date(ms).toLocaleString("zh-TW", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });

const ICONS = [
  "M8 19 3 21l1-6A9 8 0 1 1 8 19Z",
  "M4 3h16v13l-5 5H4zM15 21v-5h5M8 8h8M8 12h5",
  "M2 8h20v4H2zM4 12v9h16v-9M12 8v13M12 8C1 8 5-3 12 8 19-3 23 8 12 8",
  "M12 6Q7 3 2 5v15q5-2 10 0 5-2 10 0V5q-5-2-10 1v14",
  "M10 2h4l1 3 3 1h3l1 4-2 2 2 3-2 4-3-1-2 1-1 3h-4l-1-3-2-1-3 1-2-4 2-3-2-2 1-4h3l3-1zM16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
];
const NAV_LABELS = ["談心", "便條", "收藏", "回憶", "設定"];

function Ic({ i, size = 19 }: { i: number; size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <path d={ICONS[i]} />
    </svg>
  );
}

/** 原生 dialog 包裝：Esc（cancel）→ onClose；關閉後把焦點還原 */
function StudioDialog({
  open, onClose, title, icon, children,
}: {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  icon?: React.ReactNode;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      restoreRef.current = (document.activeElement as HTMLElement) || null;
      d.showModal();
    } else if (!open && d.open) {
      d.close();
    }
  }, [open]);

  useEffect(() => {
    if (!open && restoreRef.current) {
      const el = restoreRef.current;
      restoreRef.current = null;
      // 等對話框真正收掉再還原焦點
      setTimeout(() => { try { el.focus?.(); } catch {} }, 0);
    }
  }, [open]);

  return (
    <dialog
      ref={ref}
      className="sv2-dialog"
      onCancel={e => { e.preventDefault(); onClose(); }}
      onClose={onClose}
      aria-label={typeof title === "string" ? title : undefined}
    >
      <h2>
        {icon}
        <span>{title}</span>
        <button type="button" className="sv2-x" onClick={onClose} aria-label="關閉">✕</button>
      </h2>
      {children}
    </dialog>
  );
}

/** 送出框：IME 組字期間 Enter 不送出（2026-07-04 教訓） */
function useImeSubmit(onSubmit: () => void) {
  const composingRef = useRef(false);
  const onCompositionStart = useCallback(() => { composingRef.current = true; }, []);
  const onCompositionEnd = useCallback(() => { composingRef.current = false; }, []);
  const onKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key !== "Enter" || e.shiftKey) return;
    const native: any = e.nativeEvent;
    if (composingRef.current || native?.isComposing || native?.keyCode === 229) return;
    e.preventDefault();
    onSubmit();
  }, [onSubmit]);
  return { onCompositionStart, onCompositionEnd, onKeyDown };
}

// ── 主元件（只在 studioOn 時掛載）────────────────────────────────
export default function StudioV2Layer({ api }: { api: StudioV2Api }) {
  const {
    scene, sceneIndex, setSceneIndex, store, setResting, resting,
    talkOf, setTalk, addNote, updateNote, pinNote, deleteNote,
    addWork, deleteWork, addMemory, deleteMemory, clearWorks,
    setFocus, setReduced, setDensity, exit,
  } = api;

  const [picker, setPicker] = useState(false);
  const [panel, setPanel] = useState<number | null>(null);
  const [replay, setReplay] = useState<StudioMemory | null>(null);
  const [sending, setSending] = useState<Record<string, boolean>>({});
  const [composer, setComposer] = useState<ComposerState | null>(null);

  // ── v2.1 角落 AI 創作（2026-12-28）─────────────────────────────
  // 作品、選擇與「自主驚喜」全部走 server 驗證過的受限幾何資料；這裡只負責畫與保存。
  const [corner, setCorner] = useState<CornerArt | null>(null);
  const [artPick, setArtPick] = useState<number | undefined>(undefined);
  const [artPlayKey, setArtPlayKey] = useState(0);
  const [artBusy, setArtBusy] = useState(false);
  const [artStatus, setArtStatus] = useState("");
  /** 自主驚喜只在「這次開啟」有效（spec：每次重開回到關閉） */
  const [autoSurprise, setAutoSurprise] = useState(false);
  const [toastMsg, setToastMsg] = useState("");
  const toast = useCallback((m: string) => {
    setToastMsg(m);
    window.setTimeout(() => setToastMsg(cur => (cur === m ? "" : cur)), 2400);
  }, []);
  const liveRef = useRef<HTMLDivElement | null>(null);
  /** 碰一下作品：回彈一下，讓它像活的東西（不用模型、不另外送請求） */
  const pokeArt = useCallback(() => {
    const el = liveRef.current;
    if (!el) return;
    el.classList.remove("poke");
    void el.offsetWidth;
    el.classList.add("poke");
  }, []);
  const artAbort = useRef<AbortController | null>(null);
  const artBusyRef = useRef(false);
  const idleRef = useRef(Date.now());
  const lastArtRef = useRef(0);
  const recentArt = useRef<string[]>([]);

  const partnerId = scene.partnerId;
  const thread = talkOf(partnerId);
  // 2026-12-29：訊息自動滾底（新訊息/回應中）
  const talkListRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = talkListRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thread.messages.length, sending[partnerId], partnerId]);

  // 場景相關的 theme tokens（root 也要用，因此在 CodingIDE 端另設；這裡只給對話框）
  const vars = useMemo(
    () => ({
      ["--st-accent" as any]: scene.accent,
      ["--st-wood" as any]: scene.wood,
      ["--st-paper" as any]: scene.paper,
      ["--note-top" as any]: `${scene.noteTop}%`,
      ...(scene.hot ? {
        ["--hot-x" as any]: `${scene.hot.x1}%`,
        ["--hot-y" as any]: `${scene.hot.y1}%`,
        ["--hot-w" as any]: `${scene.hot.x2 - scene.hot.x1}%`,
        ["--hot-h" as any]: `${scene.hot.y2 - scene.hot.y1}%`,
      } : {}),
    }),
    [scene],
  );

  // Esc：先關重播 → 再關選單 → 再看風景（對話框由原生 dialog 處理）
  useEffect(() => {
    if (panel !== null) return;
    const h = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (e.isComposing) return; // 中文輸入組字中的 Esc 先給輸入法
      if (corner) { setCorner(null); setArtPick(undefined); return; }
      if (replay) { setReplay(null); return; }
      if (picker) { setPicker(false); return; }
      if (resting) setResting(false);
    };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, [panel, replay, picker, resting, setResting, corner]);

  // 點空白處收選單
  useEffect(() => {
    if (!picker) return;
    const h = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest(".sv2-picker") || t.closest(".sv2-title")) return;
      setPicker(false);
    };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [picker]);

  const openPanel = useCallback((i: number) => { setPicker(false); setPanel(i); }, []);
  const closePanel = useCallback(() => setPanel(null), []);

  /** 收起桌邊作品（切景、換人、背景化、Esc、進專注都會呼叫） */
  const stopArt = useCallback(() => {
    artAbort.current?.abort();
    artAbort.current = null;
    artBusyRef.current = false;
    setArtBusy(false);
    setCorner(null);
    setArtPick(undefined);
  }, []);

  const runArtRef = useRef<(automatic: boolean, seed?: string) => Promise<void>>(async () => {});
  runArtRef.current = async (automatic: boolean, seed = "") => {
    if (artBusyRef.current) return;
    if (document.hidden) return;
    if (resting || store.focus) {
      if (!automatic) setArtStatus("請先離開看風景／關閉專注模式再試。");
      return;
    }
    if (automatic && (!autoSurprise || panel !== null)) return;
    if (automatic && corner) return;

    const now = Date.now();
    if (automatic && now - idleRef.current < ART_IDLE_MS) return;

    // 事件 id：同一個 30 分鐘窗口內重複送出只處理一次（重連也不補播）
    const eventId = automatic ? `${scene.id}|quiet|${Math.floor(now / (30 * 60 * 1000))}` : undefined;
    const ctrl = new AbortController();
    artAbort.current = ctrl;
    artBusyRef.current = true;
    setArtBusy(true);
    lastArtRef.current = now;
    if (!automatic) setArtStatus("正在邀請夥伴創作…");
    try {
      const res = await fetch(`${API_BASE}/api/coding/studio/art`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: ctrl.signal,
        // 只送場景、道具、夥伴名稱、事件與「本人確認過的片段」；不送工作對話／便條／程式碼
        body: JSON.stringify({
          scene: scene.name,
          sceneId: scene.id,
          partner: scene.partnerName,
          objects: scene.objects,
          event: automatic ? "quiet_pause" : "invitation",
          seed,
          recent: recentArt.current,
          ...(eventId ? { eventId } : {}),
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (ctrl.signal.aborted) return;
      if (data?.art === null) {
        const reason = String(data?.reason || "");
        const msg =
          reason === "cooldown" ? "剛剛才創作過，晚點再看看。"
          : reason === "daily_cap" ? "今天的自主創作額度用完了。"
          : reason === "duplicate" ? "同一個事件已經處理過了。"
          : reason === "model_silence" ? "夥伴這次選擇保持安靜。"
          : "夥伴沒有合適的點子。";
        setArtStatus(msg);
        if (!automatic) toast(msg);
        return;
      }
      const art = data?.art;
      if (!validateArt(art)) throw new Error("invalid art");
      const tagged = `${scene.partnerName}${art.title}`;
      if (recentArt.current.includes(tagged)) {
        setArtStatus("已略過重複作品。");
        if (!automatic) toast("已略過重複作品。");
        return;
      }
      recentArt.current = [tagged, ...recentArt.current].slice(0, 3);
      setCorner({ art, sceneId: scene.id, partnerName: scene.partnerName, at: Date.now(), source: "模型作品" });
      // Fleming 2026-12-28 21:49：做好就自動放收藏（桌邊照樣擺，不用再手按☆）
      addWork(art.title, scene.id, { art, partnerName: scene.partnerName });
      setArtStatus("桌邊已有作品");
      if (!automatic) toast("作品放在桌邊了，點它看看。");
    } catch (e: any) {
      if (ctrl.signal.aborted) return;
      // 失敗不冒充 AI 有回應（spec）
      const msg = "模型連線或作品驗證失敗，未播放。";
      setArtStatus(msg);
      if (!automatic) toast(msg);
    } finally {
      if (artAbort.current === ctrl) {
        artAbort.current = null;
        artBusyRef.current = false;
        setArtBusy(false);
      }
    }
  };

  const requestArt = useCallback((automatic: boolean, seed = "") => { void runArtRef.current(automatic, seed); }, []);

  // 暫停操作 → 自主觸發（前端只負責「閒置多久」；冷卻與額度在 server）
  useEffect(() => {
    if (!autoSurprise) return;
    const markIdle = () => { idleRef.current = Date.now(); };
    const evts = ["pointerdown", "keydown", "wheel", "input", "touchstart"] as const;
    for (const e of evts) document.addEventListener(e, markIdle, true);
    const t = window.setInterval(() => {
      if (!autoSurprise) return;
      if (document.hidden || resting || store.focus || panel !== null || corner) return;
      if (Date.now() - idleRef.current < ART_IDLE_MS) return;
      if (Date.now() - lastArtRef.current < 60_000) return;
      requestArt(true);
    }, 1000);
    return () => {
      for (const e of evts) document.removeEventListener(e, markIdle, true);
      window.clearInterval(t);
    };
  }, [autoSurprise, resting, store.focus, panel, corner, requestArt]);

  // 切景／換夥伴／進專注／看風景／背景化 → 一律丟掉桌邊作品（spec：過期回應不播）
  useEffect(() => { stopArt(); }, [scene.id, store.focus, resting, stopArt]);
  useEffect(() => {
    const onVis = () => { if (document.hidden) stopArt(); else idleRef.current = Date.now(); };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [stopArt]);

  const sendTalk = useCallback(async (raw: string) => {
    const text = raw.trim().slice(0, 500);
    if (!text) return;
    const p = partnerId;
    const history = talkOf(p).messages
      .filter(m => m.role === "user" || m.role === "assistant")
      .slice(-8)
      .map(m => ({ role: m.role, text: m.text }));
    setTalk(p, t => ({ ...t, draft: "", messages: [...t.messages, { role: "user", text, at: Date.now() }] }));
    setSending(s => ({ ...s, [p]: true }));
    try {
      // 2026-12-28 Fleming：對話的是「場景裡的那個人」，不是 coding app 的 AI crew。
      // 人設在 server（依 sceneId），前端不能自帶人設字串。
      const res = await fetch(`${API_BASE}/api/coding/studio/talk`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // 只送私人 thread：不帶 cwd、不帶 recentChat、不讀 companion memory
        body: JSON.stringify({ sceneId: scene.id, sceneName: scene.name, message: text, history }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const reply = String(data?.message || "").trim();
      if (!reply) throw new Error("empty reply");
      // 延遲回應只寫回原 thread（使用者可能已切景）；有禮物就一起存（2026-12-29）
      const gift = data?.gift;
      setTalk(p, t => ({ ...t, messages: [...t.messages, {
        role: "assistant", text: reply, at: Date.now(),
        ...(gift && typeof gift.html === "string" ? { gift } : {}),
      }] }));
    } catch (e: any) {
      setTalk(p, t => ({
        ...t,
        messages: [...t.messages, { role: "sys", text: `夥伴暫時沒連上（${e?.message || "unknown"}）。訊息已保留，可以再試一次。`, at: Date.now() }],
      }));
    } finally {
      setSending(s => ({ ...s, [p]: false }));
    }
  }, [partnerId, scene.id, scene.name, setTalk, talkOf]);

  // 2026-12-30 Fleming：打字卡頓修正 — 草稿改 local state，打字不再逐鍵寫進
  // studio store（每鍵 JSON.stringify 整包 store + localStorage = 卡頓根因）
  const [talkDraft, setTalkDraft] = useState("");
  useEffect(() => { setTalkDraft(""); }, [partnerId]);

  // 2026-12-29：談心時間戳（同日只顯示時分）
  const talkDraftIme = useImeSubmit(() => {
    if (!talkDraft.trim()) return;
    setTalkDraft("");
    sendTalk(talkDraft);
  });

  // 回憶重播
  const replayScene = replay ? sceneById(replay.sceneId) : null;

  return (
    <div className="sv2-root" style={vars}>
      {/* 場景底圖 */}
      <div
        className="sv2-backdrop"
        style={{ backgroundImage: `url(${scene.image})` }}
        aria-hidden="true"
      />

      {/* 上排：左邊只留一枚場景圖示（2026-12-28 Fleming：拿掉 PAAW／My Studio 字樣），背景選單緊接在圖示右邊 */}
      <div className="sv2-top">
        <div className="sv2-left">
          <span className="sv2-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3.2 18.6h17.6" />
              <path d="M4.6 18.6 10 10.4l3.6 4.9 2.4-3 4.4 6.3" />
              <circle cx="16.4" cy="7.4" r="2.2" />
            </svg>
          </span>
          <button
            type="button"
            className="sv2-title"
            aria-expanded={picker}
            aria-haspopup="dialog"
            aria-label={`背景：${scene.name}`}
            onClick={() => setPicker(v => !v)}
          >
            {scene.name}
            <span aria-hidden="true">{picker ? "▲" : "▼"}</span>
          </button>
          {picker && (
            <div className="sv2-picker" role="dialog" aria-label="選擇場景">
              {STUDIO_SCENES.map((s, i) => (
                <button
                  key={s.id}
                  type="button"
                  className={i === sceneIndex ? "sel" : ""}
                  aria-pressed={i === sceneIndex}
                  onClick={() => { setSceneIndex(i); setPicker(false); }}
                >
                  <img src={s.image} alt="" />
                  {i === sceneIndex ? "✓ " : ""}{s.name}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="sv2-spacer" />
        {/* 2026-12-28 Fleming 回報「看風景按下去回不來」：同一顆按鈕變成回程，不必先知 Esc */}
        {resting ? (
          <button
            type="button"
            className="sv2-btn solid"
            onClick={() => setResting(false)}
            title="回到工作畫面（也可以按 Esc、或點畫面任何地方）"
          >← 回到工作畫面</button>
        ) : (
          <>
            <button type="button" className="sv2-btn ghost" onClick={() => setResting(true)} title="隱藏工作區，只看風景（Esc 回來）">看風景</button>
            <button type="button" className="sv2-btn" onClick={exit} title="切回原本的 PAAW 工作畫面">← 回到工作</button>
          </>
        )}
      </div>

      {/* 看風景時：點畫面任何地方都回到工作，並顯示一次提示 */}
      {resting && (
        <button type="button" className="sv2-resting-catch" onClick={() => setResting(false)} tabIndex={-1} aria-label="回到工作畫面">
          <span className="sv2-resting-hint">按 Esc 或點畫面任何地方，回到工作</span>
        </button>
      )}

      {/* 桌上便條（禪風預設不顯示） */}
      {!resting && !scene.hideNotes && store.notes.length > 0 && (
        <div className="sv2-notes">
          {store.notes.slice(0, 2).map(n => (
            <button key={n.id} type="button" className="sv2-note" onClick={() => openPanel(1)} title="點開編輯便條">
              {n.text.length > 42 ? `${n.text.slice(0, 42)}…` : n.text}
            </button>
          ))}
        </div>
      )}

      {/* 2026-12-28 Fleming（附件 scene artist）：作品不是卡片裡的圖，是活在整個場景裡的東西。
          畫在場景上（工作區後面，永遠不擋字、不擋操作），自己一直動；
          文字與兩個選項放在左下小籤，選了畫面換光、她會親口回一句。 */}
      {!resting && corner && (
        <div
          className="sv2-live-scene"
          aria-hidden="true"
          style={corner.art.place ? ({
            "--art-x": `${corner.art.place.x}%`,
            "--art-y": `${corner.art.place.y}%`,
            "--art-w": `${corner.art.place.w}%`,
          } as React.CSSProperties) : undefined}
        >
          <StudioArtView
            key={`scene-${artPlayKey}`}
            art={corner.art}
            play={!store.reduced}
            reduced={store.reduced}
            mood={artPick === undefined ? undefined : corner.art.choices[artPick]?.mood}
            className="sv2-live-art scene"
            label={corner.art.title}
          />
        </div>
      )}
      {!resting && corner && (
        <div className="sv2-live" data-picked={artPick === undefined ? undefined : "on"}>
          {/* 碰一下：作品會回彈一下（像小程式，不是圖片） */}
          <div className="sv2-live-stage" ref={liveRef} onPointerDown={pokeArt} role="presentation">
            <span aria-hidden="true">✦</span>
            <div className="sv2-live-cap">
              <b>{corner.art.title}</b>
              <span>{corner.art.note}</span>
            </div>
          </div>
          <div className="sv2-live-choices" role="group" aria-label={`碰一下 ${corner.art.title}`}>
            {corner.art.choices.map((c, i) => (
              <button
                key={i}
                type="button"
                className={artPick === i ? "on" : ""}
                aria-pressed={artPick === i}
                onClick={() => setArtPick(i)}
              >
                {c.label}
              </button>
            ))}
          </div>
          {artPick !== undefined && (
            <div className="sv2-say" role="status" aria-live="polite">
              <b>{corner.partnerName}</b>
              {/* 模型偶爾會在 result 裡自己寫「Priya 說：」；名稱已經在上面，去掉重複的 */}
              <span>{stripSpeaker(corner.art.choices[artPick]?.result || "", corner.partnerName)}</span>
            </div>
          )}
          <div className="sv2-live-tools">
            <button type="button" title="重播" aria-label="重播" onClick={() => setArtPlayKey(k => k + 1)}>↻</button>
            <button
              type="button" title="收進收藏" aria-label="收進收藏"
              onClick={() => {
                addWork(corner.art.title, corner.sceneId, { art: corner.art, partnerName: corner.partnerName });
                setCorner(null); setArtPick(undefined); openPanel(2);
              }}
            >☆</button>
            <button
              type="button" title="收進回憶" aria-label="收進回憶"
              onClick={() => {
                addMemory(corner.art.title, corner.sceneId, corner.partnerName, { art: corner.art, pick: artPick });
                setCorner(null); setArtPick(undefined); openPanel(3);
              }}
            >✎</button>
            <button type="button" title="收起" aria-label="收起作品" onClick={() => { setCorner(null); setArtPick(undefined); }}>✕</button>
          </div>
        </div>
      )}
      {!resting && artBusy && <div className="sv2-live-busy" aria-live="polite">{scene.partnerName} 正在弄一個小東西…</div>}

      {/* 🖼 小元寶國王的自畫像（2027-01-02 國王親繪）— 角落飾品：木架上擺畫，點一下迸金光請安 */}
      {!resting && !store.reduced && <KingPortrait />}

      {/* 夥伴熱區（人物在照片裡，不疊圖） */}
      {!resting && (
        <button
          type="button"
          className="sv2-hot"
          onClick={() => openPanel(0)}
          aria-label={`與 ${scene.partnerName} 談心`}
        >
          <span>與 {scene.partnerName} 談心</span>
        </button>
      )}

      {/* 右下常駐五入口 */}
      {!resting && (
        <nav className="sv2-nav" aria-label="工作室">
          {NAV_LABELS.map((label, i) => (
            <button
              key={label}
              type="button"
              className={panel === i ? "on" : ""}
              onClick={() => openPanel(i)}
              aria-pressed={panel === i}
            >
              <Ic i={i} />
              {label}
            </button>
          ))}
        </nav>
      )}

      {/* ── 談心 ── */}
      {/* 2026-12-29 Fleming：談心 UX 重做 — 拿掉三顆按鈕（收進回憶/現場做一件/清空），
          改成訊息 App 質感：頭像+在場狀態、時間戳、打字中動畫、自動滾底、圓角輸入列 */}
      <StudioDialog open={panel === 0} onClose={closePanel} title={`與 ${scene.partnerName} 談心`} icon={<Ic i={0} />}>
        <div className="sv2-talk">
          <div className="sv2-talk-head">
            <span className="sv2-talk-avatar" aria-hidden="true">{scene.partnerName.slice(0, 1)}</span>
            <div className="sv2-talk-meta">
              <b>{scene.partnerName}</b>
              <small>{sending[partnerId] ? "正在回…" : `在 ${scene.name} · 陪著你`}</small>
            </div>
          </div>
          <div className="sv2-talk-list" ref={talkListRef} aria-live="polite">
            {thread.messages.length === 0 && (
              <div className="sv2-empty">
                還沒有對話。想聊什麼都可以；只想安靜坐著也算。
                <div className="sv2-quick">
                  <button type="button" className="sv2-outline" onClick={() => sendTalk("今天有點累")} disabled={!!sending[partnerId]}>今天有點累</button>
                  <button type="button" className="sv2-outline" onClick={() => sendTalk("想跟妳分享一件事")} disabled={!!sending[partnerId]}>想跟妳分享一件事</button>
                </div>
              </div>
            )}
            {thread.messages.map((m, i) => (
              <div key={i} className={`sv2-talk-row ${m.role === "user" ? "mine" : m.role === "sys" ? "sys" : "them"}`}>
                {m.role === "assistant" && <span className="sv2-talk-mini" aria-hidden="true">{scene.partnerName.slice(0, 1)}</span>}
                <div className="sv2-talk-bubble">
                  <span className="sv2-talk-text">{m.text}</span>
                  {m.role === "assistant" && m.gift && <TalkGiftCard gift={m.gift} />}
                  <time className="sv2-talk-time">{fmtTalkTime(m.at)}</time>
                </div>
              </div>
            ))}
            {sending[partnerId] && (
              <div className="sv2-talk-row them">
                <span className="sv2-talk-mini" aria-hidden="true">{scene.partnerName.slice(0, 1)}</span>
                <div className="sv2-talk-bubble sv2-talk-typing" aria-label={`${scene.partnerName} 正在輸入`}>
                  <i /><i /><i />
                </div>
              </div>
            )}
          </div>
          <form
            className="sv2-talk-composer"
            onSubmit={e => { e.preventDefault(); if (talkDraft.trim()) { const t = talkDraft; setTalkDraft(""); sendTalk(t); } }}
          >
            {/* 2026-12-30：input → textarea，Shift+Enter 可換行（Enter 送出、IME 組字保護照舊） */}
            <textarea
              aria-label="談心訊息"
              placeholder="慢慢說，我在聽…"
              maxLength={500}
              rows={1}
              value={talkDraft}
              onChange={e => {
                setTalkDraft(e.target.value);
                // 自動長高（最多 5 行）
                const el = e.target as HTMLTextAreaElement;
                el.style.height = "auto";
                el.style.height = `${Math.min(el.scrollHeight, 5 * 24)}px`;
              }}
              onCompositionStart={talkDraftIme.onCompositionStart}
              onCompositionEnd={talkDraftIme.onCompositionEnd}
              onKeyDown={talkDraftIme.onKeyDown}
            />
            <button className="sv2-talk-send" type="submit" disabled={!!sending[partnerId] || !talkDraft.trim()} aria-label="送出">➤</button>
          </form>
        </div>
      </StudioDialog>

      {/* ── 便條 ── */}
      <StudioDialog open={panel === 1} onClose={closePanel} title="便條" icon={<Ic i={1} />}>
        <NotePanel notes={store.notes} onAdd={addNote} onUpdate={updateNote} onPin={pinNote} onDelete={deleteNote} />
      </StudioDialog>

      {/* ── 收藏 ── */}
      <StudioDialog open={panel === 2} onClose={closePanel} title="收藏" icon={<Ic i={2} />}>
        <small>收藏放作品（風景明信片）。「回憶」放某一次經歷，兩者分開。</small>
        <div className="sv2-grid" style={{ marginTop: 10 }}>
          {STUDIO_SCENES.map(s => (
            <button
              key={s.id}
              type="button"
              className="sv2-pick"
              onClick={() => setComposer({ sceneId: s.id, text: "", mode: "work" })}
            >
              <img className="sv2-thumb" src={s.image} alt="" />
              <strong>{s.name}</strong>
              <div className="sv2-muted">{s.blurb}</div>
            </button>
          ))}
        </div>
        <h3>已收藏 {store.works.length > 0 ? `· ${store.works.length}` : ""}</h3>
        {store.works.length > 0 && (
          <div className="sv2-row" style={{ marginBottom: 6 }}>
            <span className="sv2-muted">作品做好會自動收進來，可重播、可清除</span>
            <span className="sv2-grow" />
            <button type="button" className="sv2-outline" onClick={() => { if (confirm(`清空 ${store.works.length} 則收藏？（回憶不受影響）`)) clearWorks(); }}>清空全部</button>
          </div>
        )}
        <div className="sv2-list">
          {store.works.length === 0 && <div className="sv2-empty">還沒有收藏。點一張風景，寫幾句話，再按「收進收藏」。</div>}
          {store.works.map(w => (
            <div className="sv2-card" key={w.id}>
              {w.art ? (
                <div className="sv2-artview small">
                  <StudioArtView art={w.art} play={false} reduced className="sv2-art" />
                </div>
              ) : null}
              <small>{sceneById(w.sceneId).name}{w.partnerName ? ` · ${w.partnerName}` : ""} · {fmtTime(w.at)}{w.art ? " · 作品" : ""}</small>
              <p>{w.text}</p>
              <div className="sv2-row">
                {w.art ? <button type="button" className="sv2-primary" onClick={() => { setPanel(null); setReplay({ id: w.id, text: w.text, sceneId: w.sceneId, partnerName: w.partnerName || "", at: w.at, art: w.art }); }}>重播</button> : null}
                <span className="sv2-grow" />
                {!w.art ? <button type="button" className="sv2-outline" onClick={() => { setPanel(null); setComposer({ sceneId: w.sceneId, text: w.text, mode: "memory", partnerName: "" }); }}>收進回憶</button> : null}
                <button type="button" className="sv2-outline" onClick={() => deleteWork(w.id)}>刪除</button>
              </div>
            </div>
          ))}
        </div>
      </StudioDialog>

      {/* ── 回憶 ── */}
      <StudioDialog open={panel === 3} onClose={closePanel} title="回憶" icon={<Ic i={3} />}>
        <small>存在這台裝置 · {store.memories.length} 則 · 重播不會再問 LLM，也不會重跑任何工具</small>
        <div className="sv2-list">
          {store.memories.length === 0 && <div className="sv2-empty">還沒有回憶。從「談心」把一輪對話收進來，或從「收藏」挑一張明信片。</div>}
          {store.memories.map(m => {
            const s = sceneById(m.sceneId);
            return (
              <div className="sv2-card" key={m.id}>
                {m.art ? (
                  <div className="sv2-artview small">
                    <StudioArtView art={m.art} play={false} reduced className="sv2-art" />
                  </div>
                ) : (
                  <img className="sv2-thumb" src={s.image} alt="" />
                )}
                <small>{s.name}{m.partnerName ? ` · ${m.partnerName}` : ""} · {fmtTime(m.at)}{m.art ? " · 作品" : ""}</small>
                <p>{m.text}</p>
                <div className="sv2-row">
                  <button type="button" className="sv2-primary" onClick={() => { setPanel(null); setReplay(m); }}>重播</button>
                  <span className="sv2-grow" />
                  <button type="button" className="sv2-outline" onClick={() => deleteMemory(m.id)}>刪除</button>
                </div>
              </div>
            );
          })}
        </div>
      </StudioDialog>

      {/* ── 設定 ── */}
      <StudioDialog open={panel === 4} onClose={closePanel} title="設定" icon={<Ic i={4} />}>
        <div className="sv2-set">
          <input id="sv2-focus" type="checkbox" checked={store.focus} onChange={e => setFocus(e.target.checked)} />
          <label htmlFor="sv2-focus" className="sv2-grow">專注模式（收起便條與夥伴熱區，工作區維持清楚）</label>
        </div>
        <div className="sv2-set">
          <input id="sv2-reduced" type="checkbox" checked={store.reduced} onChange={e => setReduced(e.target.checked)} />
          <label htmlFor="sv2-reduced" className="sv2-grow">減少動態</label>
        </div>
        <div className="sv2-set">
          <input id="sv2-surprise" type="checkbox" checked={autoSurprise} onChange={e => { setAutoSurprise(e.target.checked); if (!e.target.checked) stopArt(); }} />
          <label htmlFor="sv2-surprise" className="sv2-grow">允許這次開啟期間，夥伴自主留下作品</label>
        </div>
        <p className="sv2-muted" style={{ marginTop: 6 }}>
          暫停操作約 13 秒後可出現；只用場景、道具與事件，不送談心原文。冷卻 30 分鐘、每日最多 3 次。重開頁面回到關閉。
          {artStatus ? ` · ${artStatus}` : ""}
        </p>
        <div className="sv2-set">
          <span className="sv2-grow">工作區底色濃度</span>
          <input
            type="range" min={8} max={80} step={1}
            value={store.density}
            onChange={e => setDensity(Number(e.target.value))}
            aria-label="工作區底色濃度"
          />
          <span className="sv2-muted" style={{ width: 40, textAlign: "right" }}>{store.density}%</span>
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 16, flexWrap: "wrap" }}>
          <button type="button" className="sv2-primary" onClick={exit}>回到標準介面</button>
          <button type="button" className="sv2-outline" onClick={() => { setResting(true); setPanel(null); }}>看風景</button>
        </div>
        <p className="sv2-muted" style={{ marginTop: 14 }}>
          便條、收藏、回憶、談心都存在這台裝置（per-user key）。工作對話與這些內容互不相通。
        </p>
      </StudioDialog>

      {/* 作品／回憶編輯（同一個 dialog，用內層狀態切換，避免 nested modal） */}
      <StudioDialog
        open={composer !== null}
        onClose={() => setComposer(null)}
        title={composer?.mode === "memory" ? "收進回憶" : "收藏一張明信片"}
        icon={<Ic i={2} />}
      >
        {composer && (
          <ComposerForm
            composer={composer}
            scene={sceneById(composer.sceneId)}
            onChange={patch => setComposer(c => (c ? { ...c, ...patch } : c))}
            onSaveWork={() => {
              addWork(composer.text, composer.sceneId);
              setComposer(null);
              setPanel(2);
            }}
            onSaveMemory={() => {
              addMemory(composer.text, composer.sceneId, composer.partnerName || sceneById(composer.sceneId).partnerName);
              setComposer(null);
              setPanel(3);
            }}
            onCancel={() => setComposer(null)}
          />
        )}
      </StudioDialog>

      {/* 回憶重播 */}
      {replay && replayScene && (
        <div
          className="sv2-replay"
          style={{ backgroundImage: `url(${replayScene.image})` }}
          role="dialog"
          aria-label="回憶重播"
        >
          <div className="sv2-replay-card" style={{ ["--st-paper" as any]: replayScene.paper, ["--st-wood" as any]: replayScene.wood, ["--st-accent" as any]: replayScene.accent }}>
            <small>{replayScene.name}{replay.partnerName ? ` · ${replay.partnerName}` : ""} · {fmtTime(replay.at)}</small>
            {replay.art && (
              <div className="sv2-artview replay">
                <StudioArtView art={replay.art} play={!store.reduced} reduced={store.reduced} className="sv2-art" />
              </div>
            )}
            <p>{replay.text}</p>
            {replay.art && typeof replay.pick === "number" && replay.art.choices[replay.pick] && (
              <p className="sv2-answer">{replay.art.choices[replay.pick].label} — {replay.art.choices[replay.pick].result}</p>
            )}
            <div className="sv2-row">
              <button type="button" className="sv2-outline" onClick={() => setReplay(null)}>停止</button>
              <button type="button" className="sv2-primary" onClick={() => setReplay(null)}>關閉</button>
            </div>
          </div>
        </div>
      )}
      {toastMsg && <div className="sv2-toast" role="status">{toastMsg}</div>}
    </div>
  );
}

// ── 便條面板 ─────────────────────────────────────────────────────
function NotePanel({
  notes, onAdd, onUpdate, onPin, onDelete,
}: {
  notes: StudioNote[];
  onAdd: (t: string) => void;
  onUpdate: (id: string, t: string) => void;
  onPin: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [text, setText] = useState("");
  const submit = () => {
    const t = text.trim();
    if (!t) return;
    if (editing) onUpdate(editing, t);
    else onAdd(t);
    setText("");
    setEditing(null);
  };
  const ime = useImeSubmit(submit);
  return (
    <>
      <small>桌面上只顯示最前兩張（置頂會移到最前）。禪風預設收起桌面便條，右下入口仍保留。</small>
      <form className="sv2-field" onSubmit={e => { e.preventDefault(); submit(); }}>
        <input
          aria-label="便條內容"
          placeholder="寫一張便條…"
          maxLength={500}
          value={text}
          onChange={e => setText(e.target.value)}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          onKeyDown={ime.onKeyDown}
        />
        <button className="sv2-primary" type="submit" disabled={!text.trim()}>{editing ? "更新" : "新增"}</button>
        {editing && (
          <button type="button" className="sv2-outline" onClick={() => { setEditing(null); setText(""); }}>取消</button>
        )}
      </form>
      <div className="sv2-list">
        {notes.length === 0 && <div className="sv2-empty">還沒有便條。</div>}
        {notes.map((n, i) => (
          <div className="sv2-card" key={n.id}>
            {i < 2 && <small>桌面顯示</small>}
            <p>{n.text}</p>
            <div className="sv2-row">
              <button type="button" className="sv2-outline" onClick={() => onPin(n.id)}>置頂</button>
              <button type="button" className="sv2-outline" onClick={() => { setEditing(n.id); setText(n.text); }}>編輯</button>
              <span className="sv2-grow" />
              <button type="button" className="sv2-outline" onClick={() => onDelete(n.id)}>刪除</button>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

// ── 作品／回憶編輯表單 ───────────────────────────────────────────
interface ComposerState { sceneId: string; text: string; mode: "work" | "memory"; partnerName?: string }

function ComposerForm({
  composer, scene, onChange, onSaveWork, onSaveMemory, onCancel,
}: {
  composer: ComposerState;
  scene: StudioScene;
  onChange: (patch: Partial<ComposerState>) => void;
  onSaveWork: () => void;
  onSaveMemory: () => void;
  onCancel: () => void;
}) {
  return (
    <>
      <small>{scene.name} · {scene.blurb}</small>
      <img className="sv2-thumb" style={{ marginTop: 10 }} src={scene.image} alt="" />
      <textarea
        className="sv2-compose-text"
        aria-label="明信片文字"
        placeholder="寫下想留下的話…"
        maxLength={2000}
        value={composer.text}
        onChange={e => onChange({ text: e.target.value })}
      />
      <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
        {composer.mode === "work" ? (
          <button type="button" className="sv2-primary" disabled={!composer.text.trim()} onClick={onSaveWork}>收進收藏</button>
        ) : (
          <button type="button" className="sv2-primary" disabled={!composer.text.trim()} onClick={onSaveMemory}>收進回憶</button>
        )}
        <button type="button" className="sv2-outline" onClick={onCancel}>取消</button>
      </div>
      <p className="sv2-muted" style={{ marginTop: 10 }}>只保存這個預覽範圍；之後切景不會改寫舊紀錄。</p>
    </>
  );
}
