/**
 * studioAssets — 三夥伴工作室素材與夥伴定義
 *
 * 素材來源：Fleming 12-22 附件 /tmp/three-partners/assets（已 copy 進 src/assets/studio，不覆寫既有頭像）。
 * 夥伴 id / 場景 / 示範便條依附件 agents.json；正式 activeAgentId 對應見 AGENT_ID_MAP。
 */

import xiaoweiImg from "../../assets/studio/xiaowei_spec_architect.webp";
import divyaImg from "../../assets/studio/divya_qa_engineer.webp";
import priyaImg from "../../assets/studio/priya_node_developer.webp";
import bonsaiImg from "../../assets/studio/bonsai.webp";
import booksImg from "../../assets/studio/books.webp";
import catImg from "../../assets/studio/cat.webp";
import crownImg from "../../assets/studio/crown.webp";
import lampImg from "../../assets/studio/lamp.webp";
import mountainImg from "../../assets/studio/mountain.webp";
import mugImg from "../../assets/studio/mug.webp";
import pothosImg from "../../assets/studio/pothos.webp";
import teaImg from "../../assets/studio/tea.webp";
import rocketImg from "../../assets/studio/rocket.svg";
import changImg from "../../assets/studio/chang_autobiography.webp";
import lobsterImg from "../../assets/studio/openclaw_lobster.webp";
import kingImg from "../../assets/studio/yuanbao-king.png";
import coffeeImg from "../../assets/studio/paaw-coffee.png";

export interface PartnerDef {
  /** agents.json 的示範鍵（非分頁順序） */
  id: string;
  name: string;
  role: string;
  scene: string;
  /** 示範便條文字（DEMO-ONLY，正式版由 LLM 產生） */
  note: string;
  photo: string;
  /** 對應 PAAW 正式 activeAgentId（找不到時保留原圖即可） */
  agentIds: string[];
}

export const PARTNERS: PartnerDef[] = [
  {
    id: "xiaowei_spec_architect",
    name: "林曉薇",
    role: "規格架構師",
    scene: "茶道工作室",
    note: "把兩條連線的時間線畫出來，問題就清楚多了。先喝口茶吧。",
    photo: xiaoweiImg,
    agentIds: ["architect", "coding.architect", "spec", "xiaowei"],
  },
  {
    id: "divya_qa_engineer",
    name: "Divya",
    role: "QA 工程師",
    scene: "竹庭水院",
    note: "重現一次靠運氣，能穩定重現就是進展。這一步值得記下來。",
    photo: divyaImg,
    agentIds: ["qa", "coding.qa", "divya", "tester"],
  },
  {
    id: "priya_node_developer",
    name: "Priya",
    role: "Node.js 開發工程師",
    scene: "山林辦公室",
    note: "昨天卡住的地方，今天已經能穩定重現了。週末還要去爬山嗎？",
    photo: priyaImg,
    agentIds: ["developer", "coding.developer", "priya", "node"],
  },
];

export const DEFAULT_PARTNER_ID = PARTNERS[0].id;

/** 由 PAAW 的 activeAgentId 找對應夥伴；找不到回預設（不依分頁順序） */
export function partnerForAgent(agentKey?: string | null): PartnerDef {
  if (!agentKey) return PARTNERS[0];
  const key = agentKey.toLowerCase();
  const hit = PARTNERS.find(p => p.agentIds.some(a => key === a || key.endsWith(a) || key.includes(a)));
  return hit ?? PARTNERS[0];
}

export interface DecorDef {
  id: string;
  /** i18n key */
  nameKey: string;
  src: string;
  /** 需由禮物取得（火箭） */
  giftOnly?: boolean;
  /** 預設寬度（架寬百分比） */
  defaultW: number;
}

/** 可選擺飾（火箭需禮物取得，不在三欄選單內） */
export const DECOR_CATALOG: DecorDef[] = [
  { id: "yuanbaoKing", nameKey: "studio.decor.yuanbaoKing", src: kingImg, defaultW: 30 },
  { id: "afternoonCoffee", nameKey: "studio.decor.afternoonCoffee", src: coffeeImg, defaultW: 42 },
  { id: "crown", nameKey: "studio.decor.crown", src: crownImg, defaultW: 27 },
  { id: "bonsai", nameKey: "studio.decor.bonsai", src: bonsaiImg, defaultW: 39 },
  { id: "books", nameKey: "studio.decor.books", src: booksImg, defaultW: 30 },
  { id: "chang", nameKey: "studio.decor.chang", src: changImg, defaultW: 30 },
  { id: "lobster", nameKey: "studio.decor.lobster", src: lobsterImg, defaultW: 27 },
  { id: "tea", nameKey: "studio.decor.tea", src: teaImg, defaultW: 48 },
  { id: "cat", nameKey: "studio.decor.cat", src: catImg, defaultW: 30 },
  { id: "frame", nameKey: "studio.decor.frame", src: mountainImg, defaultW: 49 },
  { id: "lamp", nameKey: "studio.decor.lamp", src: lampImg, defaultW: 28 },
  { id: "pothos", nameKey: "studio.decor.pothos", src: pothosImg, defaultW: 32 },
  { id: "mug", nameKey: "studio.decor.mug", src: mugImg, defaultW: 24 },
];

export const ROCKET_DECOR: DecorDef = {
  id: "rocket",
  nameKey: "studio.decor.rocket",
  src: rocketImg,
  giftOnly: true,
  defaultW: 21,
};

export function decorById(id?: string): DecorDef | undefined {
  if (!id) return undefined;
  if (id === ROCKET_DECOR.id) return ROCKET_DECOR;
  return DECOR_CATALOG.find(d => d.id === id);
}
