/**
 * MyCornerShelf — 左欄「我的一角」（Files Explorer ⇄ 我的一角 分頁的其中一頁）
 *
 * 規格（START-HERE §2）：
 * - CSS 四層淺原木架 + 暖米色背板 + 窄架板 + 柔和接觸陰影（不是一張圖）
 * - 工具列只有「復原／＋便條／＋擺飾」
 * - 九件擺飾三欄縮圖挑選；火箭需禮物取得
 * - 拖曳標示落點、吸附架板、水平百分比定位、跨層；點擊編輯（大小／選層／移除）；鍵盤可操作
 * - 便條 ≤120 字、四色、架上 3 行預覽
 * - 復原 40 步、localStorage（版本 + 使用者隔離）、儲存失敗提示只保留本次
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { useStudio, findFreeSpot, shelfLayerCount, type ShelfDraft } from "./StudioContext";
import { DECOR_CATALOG, ROCKET_DECOR, decorById } from "./studioAssets";
import { NOTE_COLORS, NOTE_MAX_LEN, DECOR_W_MIN, DECOR_W_MAX, NOTE_W_MIN, NOTE_W_MAX, type NoteColorIndex, type ShelfItem } from "./studioTypes";
import "./studio.css";

interface Props {
  accent?: string;
}

interface EditorState {
  /** null = 新增 */
  id: string | null;
  draft: ShelfDraft;
}

const DECOR_PICKER = DECOR_CATALOG;

/** 驚喜紀錄用（2026-12-22）：icon 與 i18n key 對照 */
const SURPRISE_ICON: Record<string, string> = { butterfly: "🦋", fireflies: "✨", note: "📝", joke: "😄", gift: "🎁" };
const SURPRISE_LABEL: Record<string, string> = {
  butterfly: "studio.surpriseButterfly", fireflies: "studio.surpriseFireflies",
  note: "studio.surpriseNote", joke: "studio.surpriseJoke", gift: "studio.surpriseGift",
};

export default function MyCornerShelf({ accent = "#385844" }: Props) {
  const { t } = useI18n();
  const {
    items, layers, canUndo, storageOk, hasGift, undo, saveItem, updateItem, removeItem, highlightId,
    surpriseLog, replaySurprise, runSurprise,
  } = useStudio();

  const rackRef = useRef<HTMLDivElement>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [dragLayer, setDragLayer] = useState<number | null>(null);
  const dragRef = useRef<{
    id: string; startX: number; startY: number; moved: boolean; el: HTMLElement;
    w: number; origX: number; targetLayer: number;
    isNote: boolean; origY: number; targetY: number;
  } | null>(null);
  const justDraggedRef = useRef(false);

  const rows = useMemo(() => Array.from({ length: layers }, (_, i) => i), [layers]);
  const byLayer = useMemo(() => {
    const map: ShelfItem[][] = rows.map(() => []);
    items.forEach(i => { if (map[i.layer]) map[i.layer].push(i); });
    return map;
  }, [items, rows]);

  const rowWidth = useCallback(() => {
    const row = rackRef.current?.querySelector(".studio-row") as HTMLElement | null;
    return row?.getBoundingClientRect().width || 300;
  }, []);

  const rowAtY = useCallback((clientY: number) => {
    const nodes = rackRef.current?.querySelectorAll(".studio-row");
    if (!nodes) return null;
    for (let i = 0; i < nodes.length; i++) {
      const r = nodes[i].getBoundingClientRect();
      if (clientY >= r.top && clientY <= r.bottom) return i;
    }
    return null;
  }, []);

  const openNoteEditor = useCallback((item?: ShelfItem) => {
    if (item) {
      setEditor({
        id: item.id,
        draft: { kind: "note", text: item.text ?? "", color: item.color ?? 0, x: item.x, w: item.w, layer: item.layer, author: item.author },
      });
      return;
    }
    const spot = findFreeSpot(items, 48, shelfLayerCount(items));
    setEditor({
      id: null,
      draft: { kind: "note", text: "", color: 0, x: spot.x, w: spot.w, layer: spot.layer },
    });
  }, [items]);

  const openDecorEditor = useCallback((item: ShelfItem) => {
    setEditor({
      id: item.id,
      draft: {
        kind: "decor", decorId: item.decorId, x: item.x, w: item.w, layer: item.layer,
        author: item.author, giftId: item.giftId, event: item.event,
      },
    });
  }, []);

  const openEditor = useCallback((item: ShelfItem) => {
    if (item.kind === "note") openNoteEditor(item);
    else openDecorEditor(item);
  }, [openNoteEditor, openDecorEditor]);

  const addFromPicker = useCallback((decorId: string, defaultW: number) => {
    const spot = findFreeSpot(items, defaultW, shelfLayerCount(items));
    saveItem({ kind: "decor", decorId, x: spot.x, w: spot.w, layer: spot.layer });
    setPickerOpen(false);
    // 2026-12-28：架上層數變多時新擺飾會落到畫面外 → 自動捲到那一層
    requestAnimationFrame(() => {
      const row = rackRef.current?.querySelectorAll(".studio-row")[spot.layer];
      row?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  }, [items, saveItem]);

  // ── 拖曳（pointer events：滑鼠／觸控／手寫筆共用）──
  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>, item: ShelfItem) => {
    if (e.button !== 0) return;
    justDraggedRef.current = false;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      id: item.id, startX: e.clientX, startY: e.clientY, moved: false, el: e.currentTarget,
      w: item.w, origX: item.x, targetLayer: item.layer,
      isNote: item.kind === "note", origY: item.y ?? 16, targetY: item.y ?? 16,
    };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d || d.el !== e.currentTarget) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) < 5) return;
    d.moved = true;
    d.el.classList.add("is-moving");
    d.el.style.translate = `${dx}px ${dy}px`;
    const row = rowAtY(e.clientY);
    if (row !== null) {
      d.targetLayer = row;
      setDragLayer(row);
    }
    // 2026-12-22 Fleming：便利貼可拖高一點 — 垂直位置跟著手（4–70% 層高）
    if (d.isNote) {
      const rows2 = rackRef.current?.querySelectorAll(".studio-row");
      const r = rows2?.[d.targetLayer]?.getBoundingClientRect();
      if (r && r.height > 0) {
        d.targetY = Math.min(70, Math.max(4, ((r.bottom - e.clientY) / r.height) * 100 - 8));
      }
    }
  };

  const endDrag = (e: React.PointerEvent<HTMLButtonElement>, item: ShelfItem) => {
    const d = dragRef.current;
    if (!d || d.el !== e.currentTarget) return;
    dragRef.current = null;
    d.el.classList.remove("is-moving");
    d.el.style.translate = "";
    setDragLayer(null);
    // 沒拖動 = 點擊（交給 onClick 處理，滑鼠與鍵盤共用同一條路）
    if (!d.moved) return;
    justDraggedRef.current = true;
    const width = rowWidth();
    const dxPct = ((e.clientX - d.startX) / width) * 100;
    updateItem(item.id, d.isNote
      ? { x: d.origX + dxPct, layer: d.targetLayer, y: d.targetY }
      : { x: d.origX + dxPct, layer: d.targetLayer });
  };

  const onItemKeyDown = (e: React.KeyboardEvent, item: ShelfItem) => {
    const step = e.shiftKey ? 5 : 2;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      updateItem(item.id, { x: item.x + (e.key === "ArrowRight" ? step : -step) });
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      if (e.shiftKey && item.kind === "note") {
        // Shift+↑/↓：便條在層內升高/降低（2026-12-22）
        const y = Math.min(70, Math.max(4, (item.y ?? 16) + (e.key === "ArrowUp" ? 6 : -6)));
        updateItem(item.id, { y });
        return;
      }
      const next = item.layer + (e.key === "ArrowDown" ? 1 : -1);
      if (next >= 0 && next < layers) updateItem(item.id, { layer: next });
    }
  };

  const editorIsGift = !!editor?.draft.giftId;
  const editorDecor = editor?.draft.kind === "decor" ? decorById(editor.draft.decorId) : undefined;
  const sizeMin = editor?.draft.kind === "note" ? NOTE_W_MIN : DECOR_W_MIN;
  const sizeMax = editor?.draft.kind === "note" ? NOTE_W_MAX : DECOR_W_MAX;

  const submitEditor = () => {
    if (!editor) return;
    const draft = editor.draft;
    if (draft.kind === "note" && !(draft.text ?? "").trim()) return;
    saveItem(draft, editor.id ?? undefined);
    setEditor(null);
  };

  useEffect(() => {
    if (!editor) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setEditor(null); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [editor]);

  return (
    <div className="studio-shelf" data-studio-shelf>
      {/* 工具列：復原／＋便條／＋擺飾 */}
      <div className="studio-toolbar">
        <button type="button" onClick={undo} disabled={!canUndo} title={t("studio.undo")}>↶ {t("studio.undo")}</button>
        <button type="button" onClick={() => openNoteEditor()}>＋ {t("studio.addNote")}</button>
        <button type="button" onClick={() => setPickerOpen(true)}>＋ {t("studio.addDecor")}</button>
        {/* 2026-12-22 Fleming：驚喜紀錄移上來，放擺飾鈕旁邊 */}
        <button type="button" className="studio-foot-btn" onClick={() => setLogOpen(true)} title={t("studio.surpriseLogTitle")}>
          ✨ {t("studio.surpriseLogTitle")}{surpriseLog.length > 0 && <span className="studio-count">{surpriseLog.length}</span>}
        </button>
      </div>

      <div className="studio-rack" ref={rackRef} style={{ ["--studio-layers" as string]: layers }}>
        {rows.map(r => (
          <div key={r} className={`studio-row${dragLayer === r ? " is-over" : ""}`} role="group" aria-label={`${t("studio.layer")} ${r + 1}`}>
            {byLayer[r].map(item => {
              const decor = item.kind === "decor" ? decorById(item.decorId) : undefined;
              const label = item.kind === "note" ? (item.text || t("studio.editNote")) : t(decor?.nameKey ?? "studio.addDecor");
              return (
                <button
                  key={item.id}
                  type="button"
                  className={[
                    "studio-thing",
                    item.kind === "note" ? "studio-paper" : "",
                    highlightId === item.id ? "is-highlight" : "",
                  ].filter(Boolean).join(" ")}
                  style={{
                    left: `${item.x}%`,
                    width: `${item.w}%`,
                    ...(item.kind === "note" ? {
                      ["--paper" as string]: NOTE_COLORS[(item.color ?? 0) as NoteColorIndex],
                      ...(item.y != null ? { bottom: `${item.y}%` } : {}),
                    } : {}),
                  }}
                  title={label}
                  aria-label={label}
                  onPointerDown={e => onPointerDown(e, item)}
                  onPointerMove={onPointerMove}
                  onPointerUp={e => endDrag(e, item)}
                  onPointerCancel={() => { dragRef.current = null; setDragLayer(null); }}
                  onKeyDown={e => onItemKeyDown(e, item)}
                  onClick={() => {
                    if (justDraggedRef.current) { justDraggedRef.current = false; return; }
                    openEditor(item);
                  }}
                  data-studio-decor={item.kind === "decor" ? item.decorId : undefined}
                  data-studio-item={item.id}
                >
                  {item.kind === "note" ? (
                    <span className="studio-note-text">{item.text}</span>
                  ) : decor ? (
                    <img src={decor.src} alt="" draggable={false} />
                  ) : null}
                </button>
              );
            })}
          </div>
        ))}
        {items.length === 0 && <div className="studio-empty">{t("studio.emptyShelf")}</div>}
      </div>

      {/* 2026-12-22 Fleming：驚喜紀錄移到上方工具列；底部只在儲存失敗時提示，櫃子佔滿剩餘高度 */}
      {!storageOk && (
        <div className="studio-hint studio-foot" role="status">
          <span className="studio-foot-warn">{t("studio.hintNoStore")}</span>
        </div>
      )}

      {/* 驚喜紀錄：點一下回味重播 */}
      {logOpen && (
        <div className="studio-modal-backdrop" onPointerDown={e => { if (e.target === e.currentTarget) setLogOpen(false); }}>
          <div className="studio-modal" role="dialog" aria-modal="true" aria-label={t("studio.surpriseLogTitle")}>
            <div className="studio-modal-head">
              <h3>✨ {t("studio.surpriseLogTitle")}</h3>
              <button type="button" className="studio-x" onClick={() => setLogOpen(false)} aria-label={t("studio.close")}>✕</button>
            </div>
            {/* 試播（2026-12-22：驚喜預覽工具列移除後的手動入口；P2 也拿來當測試樁） */}
            <div className="studio-log-try">
              {(Object.keys(SURPRISE_ICON) as Array<keyof typeof SURPRISE_ICON>).map(k => (
                <button key={k} type="button" className="studio-log-try-btn" onClick={() => { runSurprise(k as never); setLogOpen(false); }}>
                  {SURPRISE_ICON[k]} {t(SURPRISE_LABEL[k])}
                </button>
              ))}
              <button type="button" className="studio-log-try-btn is-random" onClick={() => { runSurprise("random"); setLogOpen(false); }}>✦ {t("studio.surpriseRandom")}</button>
            </div>
            <div className="studio-log">
              {surpriseLog.length === 0 && <p className="studio-log-empty">{t("studio.surpriseLogEmpty")}</p>}
              {surpriseLog.map((en, i) => (
                <button key={i} type="button" className="studio-log-item" onClick={() => { replaySurprise(en.kind); setLogOpen(false); }}>
                  <span>{SURPRISE_ICON[en.kind]} {t(SURPRISE_LABEL[en.kind])}</span>
                  <small>{new Date(en.at).toLocaleString()}</small>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 擺飾挑選：九件三欄縮圖（火箭需禮物取得） */}
      {pickerOpen && (
        <div className="studio-modal-backdrop" onPointerDown={e => { if (e.target === e.currentTarget) setPickerOpen(false); }}>
          <div className="studio-modal" role="dialog" aria-modal="true" aria-label={t("studio.pickDecor")}>
            <div className="studio-modal-head">
              <h3>{t("studio.pickDecor")}</h3>
              <button type="button" className="studio-x" onClick={() => setPickerOpen(false)} aria-label={t("studio.close")}>✕</button>
            </div>
            <div className="studio-grid">
              {DECOR_PICKER.map(d => (
                <button key={d.id} type="button" onClick={() => addFromPicker(d.id, d.defaultW)}>
                  <img src={d.src} alt="" />
                  {t(d.nameKey)}
                </button>
              ))}
              <button
                type="button"
                disabled={!hasGift}
                title={hasGift ? t(ROCKET_DECOR.nameKey) : t("studio.giftLocked")}
                onClick={() => addFromPicker(ROCKET_DECOR.id, ROCKET_DECOR.defaultW)}
              >
                <img src={ROCKET_DECOR.src} alt="" style={{ opacity: hasGift ? 1 : 0.35 }} />
                {t(ROCKET_DECOR.nameKey)}
                {!hasGift && <span className="studio-lock">🔒</span>}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 編輯：大小／選層／移除；便條另有文字與四色 */}
      {editor && (
        <div className="studio-modal-backdrop" onPointerDown={e => { if (e.target === e.currentTarget) setEditor(null); }}>
          <div className="studio-modal" role="dialog" aria-modal="true" aria-label={t(editorDecor?.nameKey ?? "studio.editNote")}>
            <div className="studio-modal-head">
              <h3>{editorIsGift ? t("studio.giftCard") : t(editorDecor?.nameKey ?? "studio.editNote")}</h3>
              <button type="button" className="studio-x" onClick={() => setEditor(null)} aria-label={t("studio.close")}>✕</button>
            </div>

            {editorIsGift && (
              <div className="studio-memorial">
                <p><b>{t("studio.giftFrom")}</b> {editor.draft.author ?? "—"}</p>
                <p><b>{t("studio.giftEvent")}</b> {editor.draft.event ?? t("studio.giftEventName")}</p>
                <p className="studio-memorial-text">{editor.draft.text}</p>
              </div>
            )}

            {editor.draft.kind === "note" && !editorIsGift && (
              <>
                <textarea
                  className="studio-note-input"
                  aria-label={t("studio.editNote")}
                  rows={4}
                  maxLength={NOTE_MAX_LEN}
                  placeholder={t("studio.notePlaceholder")}
                  value={editor.draft.text ?? ""}
                  style={{ background: NOTE_COLORS[(editor.draft.color ?? 0) as NoteColorIndex] }}
                  onChange={e => setEditor(s => s && ({ ...s, draft: { ...s.draft, text: e.target.value.slice(0, NOTE_MAX_LEN) } }))}
                  autoFocus
                />
                <div className="studio-row-line">
                  <span className="studio-count">{(editor.draft.text ?? "").length}/{NOTE_MAX_LEN}</span>
                  <div className="studio-swatches">
                    {NOTE_COLORS.map((c, idx) => (
                      <button
                        key={c}
                        type="button"
                        className="studio-dot"
                        style={{ background: c }}
                        aria-label={t(`studio.color.${idx + 1}`)}
                        aria-pressed={(editor.draft.color ?? 0) === idx}
                        onClick={() => setEditor(s => s && ({ ...s, draft: { ...s.draft, color: idx as NoteColorIndex } }))}
                      />
                    ))}
                  </div>
                </div>
              </>
            )}

            <p className="studio-field-label">{t("studio.size")}</p>
            <input
              type="range"
              aria-label={t("studio.size")}
              min={sizeMin}
              max={sizeMax}
              value={editor.draft.w}
              onChange={e => setEditor(s => s && ({ ...s, draft: { ...s.draft, w: Number(e.target.value) } }))}
            />

            <p className="studio-field-label">{t("studio.layer")}</p>
            <div className="studio-row-line studio-layers">
              {rows.map(r => (
                <button
                  key={r}
                  type="button"
                  className={(editor.draft.layer === r) ? "is-on" : ""}
                  onClick={() => setEditor(s => s && ({ ...s, draft: { ...s.draft, layer: r } }))}
                >
                  {t("studio.layerShort")}{r + 1}
                </button>
              ))}
            </div>

            <div className="studio-modal-actions">
              {editor.id ? (
                <button type="button" className="is-danger" onClick={() => { removeItem(editor.id!); setEditor(null); }}>
                  {t("studio.remove")}
                </button>
              ) : <span />}
              <button type="button" className="is-primary" style={{ background: accent }} onClick={submitEditor} disabled={editor.draft.kind === "note" && !editorIsGift && !(editor.draft.text ?? "").trim()}>
                {t("studio.save")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
