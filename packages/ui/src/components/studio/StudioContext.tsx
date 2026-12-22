/**
 * StudioContext — 三夥伴工作室的共用狀態（左側我的一角 + 右側夥伴 + 驚喜系統）
 *
 * 為什麼要一個 context：驚喜動畫層要能
 *   1. 讀寫架子（收下便條 / 放上火箭）
 *   2. 量測可見目標座標（蝴蝶停松樹、螢火蟲在右側場景）
 *   3. 一次只播一個、Esc / 專注 / 頁面隱藏 / 卸載 / 切專案時全部清理
 *
 * 持久化：localStorage，key 帶版本與使用者隔離（paaw.studio.shelf.v1:<userId>）。
 * 儲存失敗時 storageOk=false，UI 顯示「只保留本次變更」（spec §2）。
 */

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import API_BASE from "../../api";
import { DEFAULT_PARTNER_ID, PARTNERS, partnerForAgent, type PartnerDef } from "./studioAssets";
import { demoInitialShelf } from "./studioDemoData";
import {
  BASE_LAYERS,
  UNDO_LIMIT,
  type GiftPayload,
  type NoteColorIndex,
  type ShelfItem,
  type SurpriseEffect,
  type SurpriseKind,
} from "./studioTypes";

const STORAGE_VERSION = 1;

/** 使用者隔離：沿用既有本機身分（沒有就用 local） */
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

export function studioStorageKey(): string {
  return `paaw.studio.shelf.v${STORAGE_VERSION}:${studioUserId()}`;
}

function loadShelf(workHint?: string): { items: ShelfItem[]; ok: boolean } {
  try {
    const raw = localStorage.getItem(studioStorageKey());
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const items = parsed.filter((i): i is ShelfItem =>
          !!i && typeof i === "object" && typeof i.id === "string" && typeof i.layer === "number" && typeof i.x === "number");
        // 使用者清空過架子就尊重他，不重建示範擺設
        return { items, ok: true };
      }
    }
  } catch {
    return { items: demoInitialShelf(workHint), ok: false };
  }
  return { items: demoInitialShelf(workHint), ok: true };
}

function persist(items: ShelfItem[]): boolean {
  try {
    localStorage.setItem(studioStorageKey(), JSON.stringify(items));
    return true;
  } catch {
    return false;
  }
}

/** 架層數：至少 4 層；有禮物時至少 5 層（第一件禮物開第五層） */
export function shelfLayerCount(items: ShelfItem[]): number {
  const max = items.reduce((m, i) => Math.max(m, i.layer + 1), 0);
  return Math.max(BASE_LAYERS, max);
}

/** 新增自動找空位（沿用附件示範的評分：離其他物件越遠越好，略偏中間）
 *  加嚴：與同層物件重疊的位置直接跳過，避免物品互相遮住；整層都滿了才往上新增一層。
 */
export function findFreeSpot(items: ShelfItem[], w: number, layers = BASE_LAYERS): { x: number; layer: number; w: number } {
  let best = -Infinity;
  let pos = { x: 50, layer: 0, w };
  for (let r = 0; r < layers; r++) {
    const peers = items.filter(a => a.layer === r);
    for (let x = w / 2 + 3; x <= 97 - w / 2; x += 1) {
      const minGap = peers.length ? Math.min(...peers.map(a => Math.abs(a.x - x) - (a.w + w) / 2)) : 50;
      if (minGap < 0.5) continue; // 會遮住既有擺飾 → 不選
      const score = Math.min(minGap, 50) - Math.abs(50 - x) * 0.005;
      if (score > best) {
        best = score;
        pos = { x, layer: r, w };
      }
    }
  }
  if (best === -Infinity) {
    // 每層都滿了 → 新增一層（空間不足時只捲動架子）
    return { x: Math.min(97 - w / 2, Math.max(w / 2 + 3, 50)), layer: layers, w };
  }
  return pos;
}

export const clampX = (x: number, w: number) => Math.min(98 - w / 2, Math.max(2 + w / 2, x));

/** 編輯器存檔用的草稿（不含 id / createdAt） */
export type ShelfDraft = Omit<ShelfItem, "id" | "createdAt">;

/** 驚喜紀錄（回味用；P2 會接 LLM 事件的觸發來源） */
export interface SurpriseLogEntry { kind: SurpriseKind; at: number; }

const prefersReduced = () =>
  typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

interface StudioContextValue {
  // ── 架子 ──
  items: ShelfItem[];
  layers: number;
  canUndo: boolean;
  storageOk: boolean;
  hasGift: boolean;
  undo: () => void;
  addDecor: (decorId: string, defaultW: number) => string;
  addNote: (input: { text: string; color?: NoteColorIndex; author?: string }) => string;
  addGift: (payload: GiftPayload) => { id: string; isNew: boolean };
  /** 編輯器／挑選器存檔：有 id 就更新，沒有就新增（單一步復原） */
  saveItem: (draft: ShelfDraft, id?: string) => string;
  updateItem: (id: string, patch: Partial<ShelfItem>) => void;
  removeItem: (id: string) => void;
  // ── 夥伴 ──
  partner: PartnerDef;
  partnerId: string;
  setPartnerId: (id: string) => void;
  cyclePartner: () => void;
  // ── 驚喜 ──
  effect: SurpriseEffect | null;
  night: boolean;
  setNight: (v: boolean) => void;
  runSurprise: (kind: SurpriseKind | "random", opts?: { note?: string; corner?: "left" | "right" }) => void;
  /** 2026-12-22 Fleming：驚喜留下來可以回味 — 最近 30 次紀錄（kind + 時間） */
  surpriseLog: SurpriseLogEntry[];
  replaySurprise: (kind: SurpriseKind) => void;
  clearSurprise: () => void;
  reducedMotion: boolean;
  toast: string | null;
  say: (msg: string) => void;
  /** 目前 agent（手动能能问 LLM 惊喜需要 crewId） */
  agentKey?: string | null;
  // ── 引導到架子 ──
  revealToken: number;
  highlightId: string | null;
  revealShelf: (highlightId?: string) => void;
}

const StudioContext = createContext<StudioContextValue | null>(null);

export function useStudio(): StudioContextValue {
  const ctx = useContext(StudioContext);
  if (!ctx) throw new Error("useStudio must be used inside <StudioProvider>");
  return ctx;
}

interface ProviderProps {
  /** P2（2026-12-22）：工作室是否開啟（ CodingIDE 傳 !studioOff）— 關閉時不排程驚喜 */
  studioActive?: boolean;
  /** 專注模式：立刻中止特效與主動觸發 */
  focusMode?: boolean;
  /** 專案切換鍵（rootPath）：切專案時清掉特效 */
  projectKey?: string;
  /** 目前工作文字（給第一次建立的示範便條用） */
  workHint?: string;
  /** 目前 PAAW agent（用來對應夥伴，非分頁順序） */
  agentKey?: string | null;
  children: React.ReactNode;
}

export function StudioProvider({ focusMode, projectKey, workHint, agentKey, studioActive = true, children }: ProviderProps) {
  const initial = useRef<{ items: ShelfItem[]; ok: boolean } | null>(null);
  if (initial.current === null) initial.current = loadShelf(workHint);

  const [items, setItems] = useState<ShelfItem[]>(initial.current.items);
  const [storageOk, setStorageOk] = useState(initial.current.ok);
  const [canUndo, setCanUndo] = useState(false);
  const [partnerId, setPartnerIdState] = useState<string>(DEFAULT_PARTNER_ID);
  const [effect, setEffect] = useState<SurpriseEffect | null>(null);
  const [surpriseLog, setSurpriseLog] = useState<SurpriseLogEntry[]>(() => {
    try { return JSON.parse(localStorage.getItem("paaw.studio.surpriseLog") || "[]"); } catch { return []; }
  });
  const [night, setNight] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [revealToken, setRevealToken] = useState(0);
  const [highlightId, setHighlightId] = useState<string | null>(null);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const historyRef = useRef<string[]>([]);
  const seqRef = useRef(0);
  const lastRandomRef = useRef<SurpriseKind | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const reducedMotion = useMemo(prefersReduced, []);

  // 首次載入就把預設架子寫回，重整後位置/內容一致
  useEffect(() => {
    if (!persist(itemsRef.current)) setStorageOk(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const commit = useCallback((updater: (prev: ShelfItem[]) => ShelfItem[]) => {
    const prev = itemsRef.current;
    const next = updater(prev);
    if (next === prev) return;
    historyRef.current.push(JSON.stringify(prev));
    if (historyRef.current.length > UNDO_LIMIT) historyRef.current.shift();
    itemsRef.current = next;
    setItems(next);
    setCanUndo(true);
    if (!persist(next)) setStorageOk(false);
  }, []);

  const undo = useCallback(() => {
    const snap = historyRef.current.pop();
    if (!snap) return;
    try {
      const prev = JSON.parse(snap) as ShelfItem[];
      itemsRef.current = prev;
      setItems(prev);
      setCanUndo(historyRef.current.length > 0);
      if (!persist(prev)) setStorageOk(false);
    } catch {}
  }, []);

  const say = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3000);
  }, []);

  const revealShelf = useCallback((id?: string) => {
    setRevealToken(t => t + 1);
    setHighlightId(id ?? null);
    if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
    if (id) highlightTimerRef.current = window.setTimeout(() => setHighlightId(null), 1900);
  }, []);

  const clearSurprise = useCallback(() => {
    setEffect(null);
    setNight(false);
  }, []);

  const runSurprise = useCallback((kind: SurpriseKind | "random", opts?: { note?: string; corner?: "left" | "right" }) => {
    let picked: SurpriseKind;
    if (kind === "random") {
      // 從後五項抽一項，連續兩次不重複
      const pool: SurpriseKind[] = ["butterfly", "fireflies", "note", "joke", "gift"];
      const candidates = pool.filter(k => k !== lastRandomRef.current);
      picked = candidates[Math.floor(Math.random() * candidates.length)] ?? "butterfly";
      lastRandomRef.current = picked;
    } else {
      picked = kind;
    }
    seqRef.current += 1;
    setNight(false);
    setEffect({ seq: seqRef.current, kind: picked, ...(opts?.note ? { note: opts.note.slice(0, 120) } : {}), ...(opts?.corner ? { corner: opts.corner } : {}) });
    setSurpriseLog(prev => {
      const next = [{ kind: picked, at: Date.now() }, ...prev].slice(0, 30);
      try { localStorage.setItem("paaw.studio.surpriseLog", JSON.stringify(next)); } catch {}
      return next;
    });
  }, []);
  const replaySurprise = useCallback((kind: SurpriseKind) => { runSurprise(kind); }, [runSurprise]);

  const addDecor = useCallback((decorId: string, defaultW: number) => {
    const id = `decor-${decorId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    commit(prev => {
      const pos = findFreeSpot(prev, defaultW, shelfLayerCount(prev));
      return [...prev, { id, kind: "decor", decorId, x: pos.x, w: pos.w, layer: pos.layer, createdAt: Date.now() }];
    });
    return id;
  }, [commit]);

  const addNote = useCallback((input: { text: string; color?: NoteColorIndex; author?: string }) => {
    const id = `note-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const w = 54;
    commit(prev => {
      const pos = findFreeSpot(prev, w, shelfLayerCount(prev));
      return [...prev, {
        id, kind: "note", text: input.text.slice(0, 120), color: input.color ?? 0,
        x: pos.x, w: pos.w, layer: pos.layer, author: input.author, createdAt: Date.now(),
      }];
    });
    return id;
  }, [commit]);

  const addGift = useCallback((payload: GiftPayload) => {
    const existing = itemsRef.current.find(i => i.giftId === payload.giftId);
    if (existing) return { id: existing.id, isNew: false };
    const noteId = `note-gift-${Date.now().toString(36)}`;
    const rocketId = `rocket-${Date.now().toString(36)}`;
    commit(prev => {
      // 第一件禮物：新增第五層，左側放便條、右側放火箭
      const newLayer = Math.max(BASE_LAYERS, shelfLayerCount(prev));
      const note: ShelfItem = {
        id: noteId, kind: "note", text: payload.text.slice(0, 120), color: 2, x: 28, w: 52,
        layer: newLayer, author: payload.author, giftId: payload.giftId, event: payload.event, createdAt: Date.now(),
      };
      const rocket: ShelfItem = {
        id: rocketId, kind: "decor", decorId: "rocket", x: 79, w: 21, layer: newLayer,
        author: payload.author, giftId: payload.giftId, event: payload.event, createdAt: Date.now(),
      };
      return [...prev, note, rocket];
    });
    return { id: rocketId, isNew: true };
  }, [commit]);

  const saveItem = useCallback((draft: ShelfDraft, id?: string) => {
    const nextId = id ?? `${draft.kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    commit(prev => {
      const item: ShelfItem = {
        ...draft,
        id: nextId,
        x: clampX(draft.x, draft.w),
        text: draft.text !== undefined ? draft.text.slice(0, 120) : undefined,
        createdAt: id ? (prev.find(i => i.id === id)?.createdAt ?? Date.now()) : Date.now(),
      };
      return id ? prev.map(i => (i.id === id ? item : i)) : [...prev, item];
    });
    return nextId;
  }, [commit]);

  const updateItem = useCallback((id: string, patch: Partial<ShelfItem>) => {
    commit(prev => prev.map(i => (i.id === id ? {
      ...i,
      ...patch,
      x: patch.x !== undefined ? clampX(patch.x, patch.w ?? i.w) : i.x,
      w: patch.w ?? i.w,
    } : i)));
  }, [commit]);

  const removeItem = useCallback((id: string) => {
    commit(prev => prev.filter(i => i.id !== id));
  }, [commit]);

  const setPartnerId = useCallback((id: string) => {
    if (PARTNERS.some(p => p.id === id)) setPartnerIdState(id);
  }, []);

  const cyclePartner = useCallback(() => {
    setPartnerIdState(cur => {
      const idx = PARTNERS.findIndex(p => p.id === cur);
      return PARTNERS[(idx + 1) % PARTNERS.length].id;
    });
  }, []);

  // 目前 agent 改變 → 夥伴與署名跟著換（不依分頁順序）
  useEffect(() => {
    if (!agentKey) return;
    setPartnerIdState(partnerForAgent(agentKey).id);
  }, [agentKey]);

  // ── P2 自動驚喜排程（2026-12-22）：時間不固定 — 每 8–15 分鐘隨機問一次 LLM ──
  // 程式端 guard 也在 server（全域冷卻每小時 ≤1、深夜靜音）；這裡只在不打擾時才問。
  useEffect(() => {
    let timer: number | null = null;
    let stopped = false;
    const schedule = () => {
      const waitMs = (8 + Math.random() * 7) * 60 * 1000; // 8–15 分
      timer = window.setTimeout(check, waitMs);
    };
    const check = async () => {
      if (stopped) return;
      const quiet = !studioActive || focusMode || document.hidden;
      if (!quiet) {
        try {
          const r = await fetch(`${API_BASE}/api/coding/companion/surprise`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ crewId: agentKey || "coding.architect" }),
          });
          if (r.ok) {
            const d = await r.json();
            if (d?.action === "show" && ["butterfly", "fireflies", "note", "joke", "gift"].includes(d.kind)) {
              runSurprise(d.kind, { note: d.note || undefined, corner: d.corner === "left" ? "left" : "right" });
            }
          }
        } catch { /* 失敗即安靜（spec） */ }
      }
      schedule();
    };
    schedule();
    return () => { stopped = true; if (timer) window.clearTimeout(timer); };
  }, [studioActive, focusMode, agentKey, runSurprise]);

  // 清理時機：專注模式、切專案、頁面隱藏、Esc、卸載（spec §4）
  useEffect(() => {
    if (focusMode) clearSurprise();
  }, [focusMode, clearSurprise]);

  useEffect(() => {
    clearSurprise();
  }, [projectKey, clearSurprise]);

  useEffect(() => {
    const onVis = () => { if (document.hidden) clearSurprise(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") clearSurprise(); };
    document.addEventListener("visibilitychange", onVis);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      document.removeEventListener("keydown", onKey);
    };
  }, [clearSurprise]);

  useEffect(() => () => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
  }, []);

  const partner = useMemo(
    () => PARTNERS.find(p => p.id === partnerId) ?? PARTNERS[0],
    [partnerId],
  );

  const value: StudioContextValue = {
    items,
    layers: shelfLayerCount(items),
    canUndo,
    storageOk,
    hasGift: items.some(i => !!i.giftId),
    undo,
    addDecor,
    addNote,
    addGift,
    saveItem,
    updateItem,
    removeItem,
    partner,
    partnerId,
    setPartnerId,
    cyclePartner,
    effect,
    night,
    setNight,
    runSurprise,
    replaySurprise,
    surpriseLog,
    clearSurprise,
    reducedMotion,
    toast,
    say,
    agentKey,
    revealToken,
    highlightId,
    revealShelf,
  };

  return <StudioContext.Provider value={value}>{children}</StudioContext.Provider>;
}
