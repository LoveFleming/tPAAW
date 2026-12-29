// ── 場景自適應玻璃（2026-12-29 Fleming）──────────────────────────
// 問題：工作區透明疊在場景上，每個場景 wood 背景色不同（將來還會加新的），
//       寫死的玻璃色/透明度在有些場景下文字對比不足 → 內容吃力。
// 解法：程式判斷場景背景亮度，自動算出「文字可讀」所需的玻璃濃度下限
//       （WCAG 相對亮度 + 對比度 ≥ 4.5:1）。換任何場景都不用改程式。
// ─────────────────────────────────────────────────────────────────

export type Rgb = { r: number; g: number; b: number };

const PAPER_TINT: Rgb = { r: 250, g: 247, b: 239 }; // 淺色玻璃（聊天/內容面：配深字）
const DARK_TINT: Rgb = { r: 14, g: 39, b: 42 };     // 深色玻璃（頂欄/頁籤列：配白字）
const INK: Rgb = { r: 23, g: 43, b: 48 };           // 深色文字（--sg-ink）
const WHITE: Rgb = { r: 255, g: 255, b: 255 };

export function hexToRgb(hex: string): Rgb {
  let h = (hex || "").trim().replace(/^#/, "");
  if (h.length === 3) h = h.split("").map(c => c + c).join("");
  const n = parseInt(h || "000000", 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/** sRGB channel → linear */
function lin(c: number): number {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/** WCAG 相對亮度（0=全黑, 1=全白） */
export function relLum({ r, g, b }: Rgb): number {
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG 對比度（≥4.5 大約是舒適可讀） */
export function contrast(a: Rgb, b: Rgb): number {
  const la = relLum(a), lb = relLum(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/** fg 以 alpha 蓋在 bg 上的合成色（不透明近似 — 玻璃層都有 blur，實際更均勻） */
export function mix(fg: Rgb, bg: Rgb, alpha: number): Rgb {
  const a = Math.min(1, Math.max(0, alpha));
  return {
    r: Math.round(fg.r * a + bg.r * (1 - a)),
    g: Math.round(fg.g * a + bg.g * (1 - a)),
    b: Math.round(fg.b * a + bg.b * (1 - a)),
  };
}

/** 找最小 alpha 讓 mix(fg,bg,alpha) 對 text 的對比 ≥ target（往濃的方向找，找不到回 1） */
function minAlphaFor(fg: Rgb, bg: Rgb, text: Rgb, target: number, from = 0): number {
  for (let a = from; a <= 1.0001; a += 0.01) {
    if (contrast(mix(fg, bg, a), text) >= target) return Math.min(1, a);
  }
  return 1;
}

export type SceneGlass = {
  /** 聊天/內容面（深字）：確保對 INK ≥ 4.5:1 的最小濃度 */
  chatAlpha: number;
  /** 深色玻璃面（白字）：確保對白 ≥ 4.6:1 的最小濃度 */
  paneAlpha: number;
  /** 訊息泡泡（深字）的最小濃度 */
  bubbleAlpha: number;
  /** 場景亮度（0–1，debug/顯示用） */
  woodLum: number;
};

/**
 * 依場景背景色計算玻璃濃度下限。
 * - wood 深：淺玻璃一點點濃度就夠 → 保持通透見景
 * - wood 亮或居中：自動加濃到文字對比達標
 * - 回傳值是「下限」：使用者 density 滑桿/專注模式要更濃就用更濃的
 */
export function computeSceneGlass(woodHex: string): SceneGlass {
  const wood = hexToRgb(woodHex);
  // 淺色內容面（深字）：從很淡開始找，確保 INK 讀得清楚
  const chatAlpha = minAlphaFor(PAPER_TINT, wood, INK, 4.5, 0.05);
  // 深色 bars（白字）：基底 .72 起跳（視覺設定），不夠再加濃
  const paneAlpha = Math.max(0.72, minAlphaFor(DARK_TINT, wood, WHITE, 4.6, 0.72));
  // 訊息泡泡（淺底深字）：基底 .86 起跳
  const bubbleAlpha = Math.max(0.86, minAlphaFor(PAPER_TINT, wood, INK, 4.5, 0.86));
  return {
    chatAlpha: Math.round(chatAlpha * 100) / 100,
    paneAlpha: Math.round(paneAlpha * 100) / 100,
    bubbleAlpha: Math.round(bubbleAlpha * 100) / 100,
    woodLum: Math.round(relLum(wood) * 1000) / 1000,
  };
}

/** CSS 用 rgb triplet，如 "250 247 239" */
export const GLASS_TINTS = {
  paper: `${PAPER_TINT.r} ${PAPER_TINT.g} ${PAPER_TINT.b}`,
  dark: `${DARK_TINT.r} ${DARK_TINT.g} ${DARK_TINT.b}`,
};
