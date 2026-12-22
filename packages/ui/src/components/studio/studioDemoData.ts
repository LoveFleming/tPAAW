/**
 * studioDemoData — 【DEMO-ONLY】三夥伴工作室 P1 的示範資料
 *
 * 這整支檔案都是「預覽用的固定資料」，P2 會拆掉並改成：
 *   - 便條／笑話／場景 → coding-companion.mjs 的宣告式 JSON 契約（silence / show）
 *   - 里程碑禮物 → 後端已驗證事件 ID（無真實 Release 不給火箭）
 * 因此這裡的文字不得被當成正式產品文案，也不得寫入真實工作事件。
 *
 * 內容來源：附件 PAAW-Three-Partners.html 的示範文字 + agents.json 的 note。
 */

import { BASE_LAYERS, type ShelfItem } from "./studioTypes";

/** 便條紙卡標題（示範） */
export const DEMO_NOTE_TITLE = "留給你的便條";
/** 笑話紙卡標題（示範） */
export const DEMO_JOKE_TITLE = "茶歇時間";
/** 上線禮物紙卡標題（示範） */
export const DEMO_GIFT_TITLE = "第一次上線的紀念";

/** 短笑話（示範；正式版由 LLM 產生，不輪播罐頭訊息） */
export const DEMO_JOKES = [
  "我的程式終於很穩定了。每次都在同一行出錯。",
  "今天第一個通過的測試，是咖啡機的開機測試。",
  "我把 Bug 寫進待辦清單，這下它終於有一個固定的重現位置了。",
  "重現一次靠運氣，能穩定重現就是進展。所以我們現在很有進展。",
];

/** 上線禮物紀念文字（示範；正式版取實際 Release Unit 事件） */
export const DEMO_GIFT_TEXT =
  "第一個 Release Unit 順利上線。留一枚小火箭，紀念我們一起走過的這一步。";

/** 示範禮物 id：預覽收藏與真實里程碑分開保存，P2 會換成後端事件 ID */
export const DEMO_GIFT_ID = "demo:first-release";
export const DEMO_GIFT_EVENT = "首次 Production Release（示範）";

/**
 * 初始架子（示範）：四層、便條×2 + 松樹／相框／皇冠／橘貓／紙燈／茶具。
 * workHint：目前工作文字（P1 由呼叫端帶入作用中分頁名稱，沒有就沿用示範句）。
 */
export function demoInitialShelf(workHint?: string): ShelfItem[] {
  const now = Date.now();
  const note1 = workHint?.trim() ? workHint.trim().slice(0, 40) : "驗證 WAL 寫入";
  return [
    { id: "seed-bonsai", kind: "decor", decorId: "bonsai", x: 76, w: 39, layer: 0, createdAt: now },
    { id: "seed-note-1", kind: "note", text: `今天先做好一件事\n${note1}`, color: 0, x: 31, w: 54, layer: 0, createdAt: now },
    { id: "seed-frame", kind: "decor", decorId: "frame", x: 30, w: 49, layer: 1, createdAt: now },
    { id: "seed-crown", kind: "decor", decorId: "crown", x: 78, w: 27, layer: 1, createdAt: now },
    { id: "seed-cat", kind: "decor", decorId: "cat", x: 22, w: 30, layer: 2, createdAt: now },
    { id: "seed-note-2", kind: "note", text: "慢三秒，再開口。\n週末去爬山！", color: 1, x: 63, w: 52, layer: 2, createdAt: now },
    { id: "seed-lamp", kind: "decor", decorId: "lamp", x: 18, w: 28, layer: 3, createdAt: now },
    { id: "seed-tea", kind: "decor", decorId: "tea", x: 65, w: 48, layer: 3, createdAt: now },
  ];
}

export const DEMO_BASE_LAYERS = BASE_LAYERS;
