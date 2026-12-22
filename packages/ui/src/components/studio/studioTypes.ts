/**
 * studioTypes — 三夥伴工作室 P1 的型別與常數
 *
 * 這裡只放「資料形狀」與 UX 上限，不放任何示範文案（示範資料見 studioDemoData.ts）。
 * 規格來源：PAAW-Three-Partners START-HERE.md §2（左側我的一角）與 §4（驚喜系統）。
 */

/** 便條顏色：奶黃 / 蜜桃 / 嫩綠 / 淺藍（順序即 UI 色票順序） */
export const NOTE_COLORS = ["#ffec9f", "#ffcfae", "#cde1ba", "#cde4ef"] as const;
export type NoteColorIndex = 0 | 1 | 2 | 3;

/** 便條字數上限（spec §2：最多 120 字） */
export const NOTE_MAX_LEN = 120;
/** 復原步數上限（spec §2：最近 40 次操作） */
export const UNDO_LIMIT = 40;

/** 擺飾寬度（架寬百分比）：18–56；便條 38–85 */
export const DECOR_W_MIN = 18;
export const DECOR_W_MAX = 56;
export const NOTE_W_MIN = 38;
export const NOTE_W_MAX = 85;

/** 基本架層數（收到第一件禮物時新增第五層） */
export const BASE_LAYERS = 4;

export type ShelfItemKind = "decor" | "note";

export interface ShelfItem {
  id: string;
  kind: ShelfItemKind;
  /** decor：擺飾 id（見 studioAssets DECOR_CATALOG） */
  decorId?: string;
  /** note：便條文字（≤120 字） */
  text?: string;
  /** note：色票索引 */
  color?: NoteColorIndex;
  /** 水平中心位置（架寬百分比 0–100） */
  x: number;
  /** 寬度（架寬百分比） */
  w: number;
  /** 架層索引（0 = 最上層） */
  layer: number;
  /** 便條垂直位置：距層底百分比（4–70；越大越高。2026-12-22 Fleming：便利貼可拖高一點） */
  y?: number;
  /** 署名夥伴（便條／禮物） */
  author?: string;
  /** 禮物 id：同一 giftId 只定位既有物件，不重複收取 */
  giftId?: string;
  /** 禮物對應的里程碑事件名稱（沒有真實事件時為示範值） */
  event?: string;
  createdAt: number;
}

export type SurpriseKind = "butterfly" | "fireflies" | "note" | "joke" | "gift";

export interface SurpriseEffect {
  seq: number;
  kind: SurpriseKind;
  /** P2（2026-12-22）：LLM 生成的便條/笑話文字（demo 沒有時走 studioDemoData） */
  note?: string;
  /** P2：紙卡從哪一角出 — left=使用者木架區 / right=夥伴照片區（預設） */
  corner?: "left" | "right";
}

export interface GiftPayload {
  giftId: string;
  event: string;
  text: string;
  author: string;
  /** 紀念卡文字（沒有真實日期就省略 date） */
  date?: string;
}
