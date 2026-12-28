/**
 * studioScenes — My Studio v2 場景定義（單一真相）
 *
 * 七張全景照由 Fleming 2026-12-27 交接包提供（assets/studio/scenes）。
 * 加一個場景 = 加一張圖 + 一筆設定，不用動元件。
 * themeId 穩定、不當 React key 使用（切景不重掛工作區）。
 */

import forestImg from "../../../assets/studio/scenes/forest.webp";
import teaImg from "../../../assets/studio/scenes/tea.webp";
import lakeImg from "../../../assets/studio/scenes/lake.webp";
import zenImg from "../../../assets/studio/scenes/zen.webp";
import seaImg from "../../../assets/studio/scenes/sea.webp";
import officeImg from "../../../assets/studio/scenes/office.webp";
import greenImg from "../../../assets/studio/scenes/green.webp";

export interface StudioScene {
  /** 穩定 id（舊版 0/1/2 對應 forest/tea/lake） */
  id: string;
  name: string;
  /** 場景選單的副標 */
  blurb: string;
  image: string;
  /** 主題色（沿用原型 data-s token） */
  accent: string;
  wood: string;
  paper: string;
  /** 桌上便條的垂直位置（%） */
  noteTop: number;
  /** 此場景預設不顯示桌面便條（右下入口仍保留） */
  hideNotes?: boolean;
  partnerId: string;
  partnerName: string;
  /** 對應 PAAW coding crew id（談心走 companion/chat，不帶工作上下文） */
  crewId: string;
  /** 角落 AI 創作時可用的眼前物件（2026-12-28 v2.1；只送名稱，不送照片或私人內容） */
  objects: string;
  /** 人物熱區（相對畫面 %，v2.2）：依圖上實際 rendered rect 給，沒給就用右側預設區 */
  hot?: { x1: number; x2: number; y1: number; y2: number };
}

export const STUDIO_SCENES: StudioScene[] = [
  {
    // 2026-12-28 v2.2：換新人物（Rainy）、無火箭的空桌全景；熱區照圖上實際 rect
    id: "forest", name: "日式山林", blurb: "霧面松綠 · 淺木", image: forestImg,
    accent: "#26563e", wood: "#263e34", paper: "#eef3e8", noteTop: 49,
    partnerId: "rainy", partnerName: "Rainy", crewId: "coding.developer",
    objects: "山霧、蕨葉、木窗、桌燈、山景杯",
    hot: { x1: 80, x2: 97, y1: 41, y2: 81 },
  },
  {
    // 2026-12-28 v2.2：換新茶室全景（新人物小春、桌上多了筆電），熱區照人物位置
    id: "tea", name: "茶道", blurb: "暖紙墨綠 · 竹葉", image: teaImg,
    accent: "#515e29", wood: "#43311d", paper: "#fcf3dc", noteTop: 14,
    partnerId: "xiaochun", partnerName: "小春", crewId: "coding.developer",
    objects: "茶筅、石燈、青苔",
    hot: { x1: 78, x2: 99, y1: 40, y2: 80 },
  },
  {
    id: "lake", name: "印度湖畔", blurb: "砂岩孔雀綠 · 拱窗", image: lakeImg,
    accent: "#165850", wood: "#4a2c18", paper: "#fff0d4", noteTop: 49,
    partnerId: "priya", partnerName: "Priya", crewId: "coding.developer",
    objects: "湖面、金盞花、黃銅壺",
  },
  {
    // 2026-12-28：換新禪風全景（新人物若寧坐右側帶筆電）
    id: "zen", name: "中國禪風", blurb: "宣紙青玉 · 遠山", image: zenImg,
    accent: "#365a50", wood: "#32251e", paper: "#f4eee0", noteTop: 65, hideNotes: true,
    partnerId: "ruoning", partnerName: "若寧", crewId: "coding.architect",
    objects: "白梅、山水、掛軸",
    hot: { x1: 78, x2: 99, y1: 43, y2: 88 },
  },
  {
    // 2026-12-28：換新海景全景（新人物 Emily，右後方帶筆電）
    id: "sea", name: "藍天海景", blurb: "透光白 · 深海藍", image: seaImg,
    accent: "#155783", wood: "#184663", paper: "#edf8ff", noteTop: 30,
    partnerId: "emily", partnerName: "Emily", crewId: "coding.tester",
    objects: "帆船、海風、白雲",
    hot: { x1: 80, x2: 98, y1: 48, y2: 88 },
  },
  {
    id: "office", name: "明亮辦公室", blurb: "冷灰淺木 · 天際線", image: officeImg,
    accent: "#435470", wood: "#323c49", paper: "#faf8f3", noteTop: 25,
    partnerId: "xiaoqing", partnerName: "小晴", crewId: "coding.tester",
    objects: "窗景、模型、書",
  },
  {
    id: "green", name: "植物牆", blurb: "蕨葉綠 · 胡桃木", image: greenImg,
    accent: "#315e37", wood: "#233526", paper: "#eff5db", noteTop: 24,
    partnerId: "priya", partnerName: "Priya", crewId: "coding.developer",
    objects: "蕨葉、玻璃瓶、陽光",
  },
];

/** v1 的 0/1/2 對應 forest/tea/lake（舊資料相容） */
const LEGACY_INDEX: Record<string, string> = { "0": "forest", "1": "tea", "2": "lake" };

export const DEFAULT_SCENE_ID = "lake";

export function sceneById(id: string | undefined | null): StudioScene {
  const key = id == null ? "" : LEGACY_INDEX[String(id)] || String(id);
  return STUDIO_SCENES.find(s => s.id === key) || STUDIO_SCENES[2];
}

export function sceneIndexById(id: string | undefined | null): number {
  const s = sceneById(id);
  return Math.max(0, STUDIO_SCENES.findIndex(x => x.id === s.id));
}
