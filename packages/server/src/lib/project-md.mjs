// lib/project-md.mjs — PROJECT.md schema v2（User Remarks + AI Overview 兩區）
//
// 2026-10-09 Fleming 需求：維運/交接/troubleshooting agent 要有專案說明可參考。
// 設計（拍板版）：
//   - 一檔兩區：USER marker 區（人寫，AI 絕不覆蓋）+ AI marker 區（CU 每次重寫）
//   - AI 區固定六小節 schema：一句話定位 / 架構與模組 / 如何建置跑測 / Feature 清單 / 維運要點 / 最新決策
//   - 生成 = 確定性事實層（.paaw 產物 + package.json）→ LLM 潤飾；LLM 失敗 fallback 純事實層
//   - 舊檔遷移：無 marker → auto-draft 簽名檔丟棄重生；人寫內容整檔搬進 USER 區
//
// 注意：路徑用 .paaw/PROJECT.md（與 context-providers projectProvider、舊 maybeWriteProjectDraft 一致）

import { join } from "node:path";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createPaawProject } from "./paaw-project.mjs";
import { loadFeatures as registryLoadFeatures } from "./feature-registry.mjs";
import { startSectionJob, readJobState, pickSections } from "./doc-gen-job.mjs";

export const USER_START = "<!-- USER:START — 人的區（AI 絕不覆蓋） -->";
export const USER_END = "<!-- USER:END -->";
// 2026-11-16 schema v3：中間加 Product Spec 區（人+AI 共寫；Fleming — spec 做在 project page，不另開頁/agent）
export const SPEC_START = "<!-- SPEC:START — Product Spec（人+AI 共寫區） -->";
export const SPEC_END = "<!-- SPEC:END -->";
export const AI_START = "<!-- AI:START — CU 自動生成區（每次重寫，人改會被覆蓋） -->";
export const AI_END = "<!-- AI:END -->";

/** Product Spec 固定 8 節 schema（2026-11-16 — 同原 spec 設計，落在 PROJECT.md） */
export const SPEC_SECTIONS = [
  "1. Product Overview — 產品定位、目標、範圍、使用情境",
  "2. Functional Requirements — 功能需求、業務規則、Acceptance Criteria",
  "3. Non-Functional Requirements — Performance、Availability、Security、Scalability",
  "4. API & Data Contract — API、Request/Response、Error Code、Schema",
  "5. Architecture Design — Components、Sequence、Integration、Data Flow",
  "6. Technical Design — Modules、Interface、核心邏輯、技術選型",
  "7. Testing Strategy — Unit、Integration、E2E、Failure Scenarios",
  "8. Operations & Observability — Metrics、Logging、Tracing、Deployment、Alerting",
];
const LEGACY_AUTO_SIGN = "🤖 CU 自動生成初稿"; // 舊 deterministic draft 的簽名

/** 分節用純標題（tab sheet / split-join 對齊這個） */
export const SPEC_SECTION_TITLES = SPEC_SECTIONS.map(s => s.split(" — ")[0]);

/**
 * 每節各自的格式 schema（2026-11-18 Fleming 定調：像 GHS spec 的 FR 條目 — 簡單、清楚、人跟 AI 都好懂；不要過度設計）
 * 生成/寫入 prompt 與 spec_write tool 共用這份格式定義。
 */
export const SPEC_SECTION_SCHEMAS = [
  {
    n: 1, title: "Product Overview",
    format: `以條列呈現，固定五塊（證據沒有的整行省略，不寫待補/待確認）：
- **定位**：一句話產品定位
- **目標**：
- **範圍內**：
- **範圍外**：
- **使用情境**：`,
  },
  {
    n: 2, title: "Functional Requirements",
    format: `每條需求一個單元，格式固定（GitHub GHS spec 同款）：

#### FR-01 — 短標題

**Requirement**

需求描述盡量條列（一個要點一行，人看得懂、好跟 AI 討論；一行講得清楚就不用長段落）：

- 要點 1
- 要點 2

**Business Rule**

- 業務規則（有才寫，没有就整塊省略，不硬造）

**Acceptance Criteria**

- 驗收條件 1
- 驗收條件 2

**References**

- ADR-004：分類骨架（有才寫；把 ADR-XXX / TASK-XXX 編號與出處收在這裡）`,
  },
  {
    n: 3, title: "Non-Functional Requirements",
    format: `每條一個單元：

#### NFR-01 — Performance / Availability / Security / Scalability（擇一當標題）

**Requirement**

需求描述。

**Acceptance Criteria**

- 驗收條件`,
  },
  {
    n: 4, title: "API & Data Contract",
    format: `先一張總表（Endpoint | Method | 用途），再逐一：

#### API-01 — POST /path

- 用途：
- Request：（JSON 範例或 schema）
- Response：（JSON 範例或 schema）
- Error Codes：HTTP status + 意義（條列）`,
  },
  {
    n: 5, title: "Architecture Design",
    // 2026-11-23 Fleming 二次定調：5-8 節很少改 — 寫策略方向就好，不展開細節；功能需求（第 2 節）才是重點
    format: `只寫策略方向，幾條短句即可（這節很少改，不展開細節）：
- 架構組成：一句話描述（幾個大塊、怎麼分工）
- 關鍵流程：mermaid sequenceDiagram 最多一張（真正核心的那條），或一句話帶過
- 對外整合：有外部系統才點名（谁對谁、什麼協議），没有就省略`,
  },
  {
    n: 6, title: "Technical Design",
    format: `只寫策略方向，幾條短句即可：
- 技術棧：一行講完（語言/框架/DB/部署）
- 模組切分：一句話描述切分原則
- 已定調的決策：有才寫（一決策一句話），没有就省略`,
  },
  {
    n: 7, title: "Testing Strategy",
    format: `一段話講完：測試分幾層、各層重點是什麼、目前涵蓋概況。不列逐案例表。`,
  },
  {
    n: 8, title: "Operations & Observability",
    // 2026-11-26 Fleming：維運節要提環境變數怎麼使用（有在用的逐一列，沒有就省略）
    format: `一段話講完：怎麼部署、log 放哪/怎麼看、有没有監控告警（没有就說没有）。有實際機制才展開。

環境變數（程式有在讀的才列，没有就整塊省略）：
- \`VAR_NAME\`：用途、預設值（没設會怎样）、在哪設（.env / shell export / 啟動參數），各一行`,
  },
];

/**
 * 2026-11-28：AI 寫 spec 常漏 ```mermaid 圖欄（裸 mermaid/flowchart 行）→ UI 永遠不畫圖。
 * 讀取時自動補圍欄（幂等：已在圍欄內的不動）— 不必重新產生內容。
 */
const _MERMAID_DIAG_START = /^(flowchart|graph|sequenceDiagram|stateDiagram-v2|classDiagram|erDiagram|mindmap|timeline|gantt)\b/;
export function fenceBareMermaid(md) {
  if (!md || !/^(flowchart|graph|sequenceDiagram|stateDiagram-v2|classDiagram|erDiagram|mindmap|timeline|gantt)\b/m.test(md)) return md;
  const lines = md.split("\n");
  const isTerm = (l) => l.trim() === "" || l.trim() === "---" || l.startsWith("#") || l.startsWith("**") || l.startsWith("- ") || l.trim().startsWith("```");
  const out = [];
  let inFence = false; // 追蹤既有 ``` code fence（含 ```mermaid）— 已圍欄的不動
  let i = 0;
  while (i < lines.length) {
    const t = lines[i].trim();
    if (t.startsWith("```")) { inFence = !inFence; out.push(lines[i]); i++; continue; }
    if (!inFence && _MERMAID_DIAG_START.test(t)) {
      out.push("```mermaid", lines[i]); i++;
      while (i < lines.length && !isTerm(lines[i])) { out.push(lines[i]); i++; }
      out.push("```");
      continue;
    }
    out.push(lines[i]); i++;
  }
  return out.join("\n");
}

/** 把 spec markdown 切成 8 節內容（無標題的空字串）— tab sheet 用（2026-11-16 Fleming） */
export function splitSpecSections(specMd) {
  const parts = new Array(8).fill("");
  if (!specMd) return parts;
  specMd = fenceBareMermaid(specMd); // 2026-11-28：裸 mermaid 自動補圍欄 — UI 才畫得出圖
  const lines = specMd.split("\n");
  let idx = -1;
  for (const line of lines) {
    const m = line.match(/^##\s+(\d)\.\s/);
    if (m) {
      const n = parseInt(m[1], 10);
      idx = n >= 1 && n <= 8 ? n - 1 : -1;
      continue;
    }
    if (idx >= 0) parts[idx] += line + "\n";
  }
  return parts.map(p => p.split("\n").filter(l => l.trim() !== "（尚未撰寫 — 跟右邊林曉薇討論後按「✍️ 曉薇寫入本節」，或手動編輯）").join("\n").trim());
}

/** 8 節内容合回 spec markdown */
export function joinSpecSections(parts) {
  const L = [];
  for (let i = 0; i < 8; i++) {
    L.push(`## ${SPEC_SECTION_TITLES[i]}`);
    const c = (parts[i] || "").trim();
    L.push(c || "（尚未撰寫 — 跟右邊林曉薇討論後按「✍️ 曉薇寫入本節」，或手動編輯）");
    L.push("");
  }
  return L.join("\n").trim();
}

/** 讀林曉薇 spec side chat 對話歷史當寫入依據：active.json 優先， fallback 最新 s-*.json */
// ── Product Spec 版本快照（2026-11-21 Fleming：spec 也要能選版本，代號對準 RR）──
// 每次 spec 寫入（AI 全填 / 單節 / spec_write）→ 快照 .paaw/spec/versions/{代號}.json
// 代號規則同 DFO：首次 "initial"；有 RR 帶 rr id；同代號多次寫 → 代號~2、~3（不可變）
export function specVersionsDir(root) { return join(root, ".paaw", "spec", "versions"); }

export function listSpecVersions(root) {
  const dir = specVersionsDir(root);
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter(f => /^[\w][\w.\-]*\.json$/.test(f))
      .map(f => ({ version: f.replace(/\.json$/, ""), file: f, _mtime: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => a._mtime - b._mtime)
      .map(({ _mtime, ...v }) => v);
  } catch { return []; }
}

export function readSpecVersion(root, version) {
  const list = listSpecVersions(root);
  if (!list.length) return null;
  const v = version || list[list.length - 1].version;
  try { return JSON.parse(readFileSync(join(specVersionsDir(root), `${v}.json`), "utf-8")); } catch { return null; }
}

/** 快照目前的 spec（8 節）；label = RR id 或省略（沿用前代號 / 首次 initial） */
export function snapshotSpec(root, label, by) {
  let md = null;
  for (const cand of [join(root, ".paaw", "project", "PROJECT.md"), join(root, ".paaw", "PROJECT.md")]) {
    try { md = readFileSync(cand, "utf-8"); break; } catch {}
  }
  if (!md) return null;
  const parts = splitSpecSections(parseProjectMd(md).specSection || "");
  if (!parts.some(p => String(p || "").trim())) return null; // 空 spec 不快照
  const list = listSpecVersions(root);
  const prevLabel = list.length ? list[list.length - 1].version.replace(/~\d+$/, "") : null;
  // 2026-11-21 Fleming：一個代號只留一版 — 同代號覆寫，不產生 ~2/~3 中途版
  const version = String(label || prevLabel || "initial").replace(/[^\w.\-]/g, "_");
  try {
    mkdirSync(specVersionsDir(root), { recursive: true });
    let codeCommit = null;
    try { codeCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, timeout: 5000 }).toString().trim(); } catch {}
    const snap = { version, updatedAt: new Date().toISOString(), updatedBy: by || "ai", ...(codeCommit ? { codeCommit } : {}), sections: parts };
    writeFileSync(join(specVersionsDir(root), `${version}.json`), JSON.stringify(snap, null, 2), "utf-8");
    return snap;
  } catch { return null; }
}

async function readSpecAiConversation(paaw) {
  const dir = "coding-memory/conversations/coding.spec-side";
  const readJson = async (rel) => {
    try { return JSON.parse(await paaw.readFile(rel)); } catch { return null; }
  };
  let conv = await readJson(`${dir}/active.json`);
  if (!conv || !Array.isArray(conv.messages) || !conv.messages.length) {
    try {
      const { readdir } = await import("fs/promises");
      const { join } = await import("node:path");
      const names = (await readdir(join(paaw.paawDir, dir))).filter(n => n.startsWith("s-") && n.endsWith(".json")).sort();
      if (names.length) conv = await readJson(`${dir}/${names[names.length - 1]}`);
    } catch {}
  }
  const msgs = Array.isArray(conv?.messages) ? conv.messages : (Array.isArray(conv) ? conv : []);
  return msgs.filter(m => (m.role === "user" || m.role === "assistant") && m.content).slice(-60);
}

const stripCodeFence = (c) => (c || "").replace(/^```(?:markdown)?\s*\n?/m, "").replace(/\n?```\s*$/m, "").trim();

/** 共用：單節生成 prompt（帶各節 schema 格式 — 2026-11-18 Fleming） */
function buildSectionPrompt(index, transcript, facts, extra = "", existing = "") {
  const schema = SPEC_SECTION_SCHEMAS[index];
  const title = SPEC_SECTIONS[index];
  return `你是林曉薇（Product Spec 協作助理）。根據下方「與人的討論紀錄（含人貼上的內容）」和「專案事實」，寫出 Product Spec 的其中一節。

目標 section：## ${title}

本節固定格式（照這個 schema 寫，不要自創結構）：
${schema.format}

嚴格規則：
- 人貼的內容/決定最優先，原汁原味收錄（可整理排版，不得改意思）；其次專案事實（apiDetail/errorCodeDetail 是決定性證據，當完整範圍用，不得遺漏 API）
- 你是唯一作者：人只訂 schema、不逐項確認 — 所有欄位由你依證據寫完；嚴禁出現「資料待補」「待人確認」「待討論」等字樣。證據没有的資訊：該行省略或寫「—」，不可留空待補
- AI 更新必須參考現有內容（若有）：以現有內容為基礎增補與修正 — 保留仍正確的段落與 ID 編號，只補缺漏、修正與證據衝突處，不要整份重寫
- 第 2 節：FR 從 apiDetail 的 bizLogic/processFlow 提煉，每支 API/feature 至少一條 FR，驗收條件從 validation 寫
- 第 4 節：apiDetail 每支 API 都要出現（總表 + 逐一 API-XX）；Request/Response 依 validation/dataTouch/bizLogic 整理成 schema/範例；Error Codes 用 errorCodeDetail 全列（code/message/HTTP status/檔案；code=null 列 message+kind）
- 除了 code 證據，也要參考 facts.docEvidence：TASKS（做過什麼、為什麼）、ADR / 技術決策（已定調的架構與取捨）、CHANGELOG / KNOWN ISSUES（近期變動與坑）、人的備註（最優先）。優先序：人的備註 > ADR > code 現況；三者衝突時以人/ADR 為準並在必要處註明現況差異
- 不得捏造事實；專案事實沒有的 API/feature/error code 不要發明
- ID 編號（FR-01 等）延續遞增，不要重號
- 2026-11-30 Fleming：ADR-XXX / TASK-XXX 等內部編號「不得」出現在 Requirement / Business Rule / Acceptance Criteria 內文 — 人看內容會被干擾。這些出處一律收在每條 FR 最後的 **References** 區塊（一條一行：編號＋一句話講它是什麼）；没有引用就不寫 References 區塊，内文也不要提「沿用 ADR-XXX」「TASK-XXX 流程」這類字眼（改用白話描述行為本身）。⚠️ 這條優先於「原汁原味收錄」：人貼的内容裡出現 ADR/TASK 編號時，描述照收，但編號一律抽到 References（例如人寫「沿用 ADR-004 骨架」→ 内文寫「沿用既有的年級→學期→科目→章節分類架構」，References 補一行「ADR-004：分類骨架」）
- 流程/架構/互動盡量附 mermaid 圖（mermaid 圍籬：flowchart / sequenceDiagram / stateDiagram-v2）— 但第 5-8 節只畫最關鍵一張，不重複畫多張
- 2026-11-23 Fleming：八節輕重有别 — 第 2 節 FR 是重點，寫具體完整；第 5-8 節很少改，只寫策略方向幾條短句，不展開細節；不湊篇幅；能用一行講清楚的不要展開成表格；没有實質機制的整塊省略，不硬造。但環境變數是維運硬事實（2026-11-26 Fleming）：第 8 節的環境變數照 facts.envVars 逐一列出，不適用「只寫策略方向」短句規則；envVars 没有的環境變數不得發明
- 只輸出這一節的 markdown 本體：不加 ## 標題（外層會加）、不包 \`\`\` 圍籬、無前言結語${extra}
${transcript ? `
與人的討論紀錄（最新在後，可能含人貼上的規格內容）：
${transcript}` : "\n（尚無討論紀錄 — 完全依專案事實寫完，不留待補）"}

${existing ? `\n這一節現有內容（最新已寫版本 — 以此為基礎更新，不要重寫掉正確內容）：\n${existing.slice(0, 6000)}` : ""}

專案事實（JSON）：
${JSON.stringify(facts, null, 2)}`;
}

async function callAndStrip(callLLM, prompt) {
  const r = await callLLM({ messages: [{ role: "user", content: prompt }], temperature: 0.3, maxTokens: 16384, thinking: { type: "disabled" } });
  return stripCodeFence(r?.content);
}

/**
 * 林曉薇寫入單一 section（2026-11-16 Fleming — 人不用寫，AI 觸發頁面更新）
 * 依據：跟曉薇的討論對話 + 專案事實（.paaw 產物）。LLM 失敗回 null 不寫。
 */
export async function generateSpecSection(root, index, opts = {}) {
  if (!(index >= 0 && index < 8)) throw new Error("bad index");
  if (!opts.callLLM) return null; // 無 LLM 管線不寫入（间單拒絕，不破壞檔案）
  const paaw = createPaawProject(root);
  const [conversation, facts] = await Promise.all([readSpecAiConversation(paaw), collectFacts(root)]);
  const title = SPEC_SECTIONS[index];
  const transcript = conversation.map(m => `${m.role === "user" ? "人" : "曉薇"}: ${m.content}`).join("\n\n").slice(-24000);
  // 2026-11-21 Fleming：AI 更新要參考現有內容（有就以此為基礎增補修正，不重寫掉）
  const existing = await paaw.readFile("PROJECT.md");
  const parsed = parseProjectMd(existing);
  const parts = splitSpecSections(parsed.specSection || "");
  const content = await callAndStrip(opts.callLLM, buildSectionPrompt(index, transcript, facts, "", parts[index] || ""));
  if (!content) return null;
  // 寫入：只動這一節
  parts[index] = content;
  const specSection = joinSpecSections(parts);
  let name = facts.name || "Project";
  await paaw.writeFile("PROJECT.md", buildProjectMd(name, null, null, specSection));
  const snap = snapshotSpec(root, opts.label, opts.by || "ai:section");
  return { written: true, index, content, version: snap?.version || null };
}

/**
 * 一次填整份 spec（2026-11-18 Fleming：人把 project 內容貼給右邊曉薇 → 一鍵/AI 觸發填好全部 8 節）
 * 2026-12-10 改制：逐節生成 + **每節寫完立刻落盤**（不再全部跑完才寫）— 單節失敗不連坐其他節。
 * @returns {{written:boolean, sections:number[], failed?:number[]}}
 */
export async function generateFullSpec(root, opts = {}) {
  if (!opts.callLLM) return { written: false, reason: "no-llm" };
  const { facts, transcript } = await prepareSpecContext(root);
  const oldParts = await readSpecParts(root);
  const written = [];
  const failed = [];
  let lastVersion = null;
  let lastContent = "";
  for (let i = 0; i < 8; i++) {
    // 前一節結果帶入下一節 prompt，避免 ID 編號/内容重複（FR-01 起頭等）
    const prev = i > 0 && lastContent ? `\n\n（前一節 ${SPEC_SECTION_TITLES[i - 1]} 已寫内容，供參考保持一致、ID 不重號）：\n${lastContent.slice(0, 2000)}` : "";
    try {
      const c = await callAndStrip(opts.callLLM, buildSectionPrompt(i, transcript, facts, prev, oldParts[i] || ""));
      if (!c) { failed.push(i + 1); continue; }
      lastVersion = await writeSpecSection(root, i, c, { label: opts.label, by: opts.by || "ai:full", name: facts.name });
      written.push(i + 1);
      lastContent = c;
    } catch { failed.push(i + 1); }
  }
  if (!written.length) return { written: false, reason: "all-failed", failed };
  return { written: true, sections: written, failed: failed.length ? failed : undefined, version: lastVersion };
}

// ── 分段生成 job（2026-12-10 Fleming：公司端整份跑不完 → 每節獨立 + 可只重跑失敗節）──
export const SPEC_FILL_STATE_REL = "spec/fill-state.json";
const SPEC_INDEXES = [1, 2, 3, 4, 5, 6, 7, 8];

export function readSpecFillState(root) {
  return readJobState(root, SPEC_FILL_STATE_REL, "spec");
}

async function prepareSpecContext(root) {
  const paaw = createPaawProject(root);
  const [conversation, facts] = await Promise.all([readSpecAiConversation(paaw), collectFacts(root)]);
  const transcript = conversation.map(m => `${m.role === "user" ? "人" : "曉薇"}: ${m.content}`).join("\n\n").slice(-60000);
  return { paaw, facts, transcript };
}

async function readSpecParts(root) {
  const paaw = createPaawProject(root);
  const existing = await paaw.readFile("PROJECT.md");
  return splitSpecSections(parseProjectMd(existing).specSection || "");
}

/** 只寫這一節（其他節從檔案重讀，保留最新狀態）→ 快照 */
async function writeSpecSection(root, idx, content, opts = {}) {
  const paaw = createPaawProject(root);
  const parts = await readSpecParts(root);
  parts[idx] = content;
  let name = opts.name || root.split(/[\\/]/).pop() || "Project";
  await paaw.writeFile("PROJECT.md", buildProjectMd(name, null, null, joinSpecSections(parts)));
  const snap = snapshotSpec(root, opts.label, opts.by || "ai:section");
  return snap?.version || null;
}

/**
 * 啟動 spec 分段填寫 job（背景）：每節一次 LLM、寫完立刻落盤、狀態可續跑。
 * @param {object} opts { callLLM, label, by, sections?: number[]|'failed'|'all', timeoutMs }
 */
export async function startSpecFillJob(root, opts = {}) {
  if (!opts.callLLM) return { started: false, reason: "no-llm" };
  const prev = readSpecFillState(root);
  const order = pickSections(prev, opts.sections, SPEC_INDEXES.map(String));
  let ctxP = null;
  const getCtx = () => ctxP || (ctxP = prepareSpecContext(root));

  const runSection = async (idStr) => {
    const idx = Number(idStr) - 1;
    const { facts, transcript } = await getCtx();
    const parts = await readSpecParts(root);
    const prevSummary = idx > 0 && parts[idx - 1]
      ? `\n\n（前一節 ${SPEC_SECTION_TITLES[idx - 1]} 已寫内容，供參考保持一致、ID 不重號）：\n${parts[idx - 1].slice(0, 2000)}`
      : "";
    const content = await callAndStrip(
      opts.callLLM,
      buildSectionPrompt(idx, transcript, facts, prevSummary, parts[idx] || ""),
    );
    if (!content) return { error: "AI 回覆空" };
    const version = await writeSpecSection(root, idx, content, { label: opts.label, by: opts.by || "ai:full", name: facts.name });
    return { chars: content.length, version };
  };

  return startSectionJob({
    kind: "spec", root, stateRel: SPEC_FILL_STATE_REL, order,
    rr: opts.label, by: opts.by || "ai:full", runSection,
    meta: { timeoutMs: opts.timeoutMs || null },
  });
}

function sliceBetween(md, startMark, endMark) {
  const s = md.indexOf(startMark);
  const e = md.indexOf(endMark);
  if (s === -1 || e === -1 || e < s) return null;
  return md.slice(s + startMark.length, e).replace(/^\s*\n/, "").replace(/\n\s*$/, "");
}


/** 骨架行剝除（marker/註解/schema 標籤/區塊標題）— marker 路徑也要用，防「## 📌 User Remarks」每輪重生成疊一層（2026-11-08 browser 實測抓到 10 層） */
const stripSkeletonLines = (s) => s.split("\n").filter(l => {
  const t = l.trim();
  if (/^<!--[\s\S]*-->$/.test(t)) return false;
  if (/^>\s*📄\s*Schema v2/.test(l)) return false;
  if (/^##\s*📌\s*User Remarks$/.test(t)) return false;
  if (/^##\s*🤖\s*AI Overview$/.test(t)) return false;
  if (/^##\s*📄\s*Product Spec$/.test(t)) return false;
  if (/^>\s*📄\s*Schema v3/.test(t)) return false;
  return true;
}).join("\n").replace(/\n{3,}/g, "\n\n").trim();

/** 解析 PROJECT.md → 三區（user / spec / ai）。無 marker 的舊檔做遷移判定（人寫→USER 區；auto-draft→丟棄） */
export function parseProjectMd(md) {
  if (!md || !md.trim()) return { userSection: "", specSection: "", aiSection: "", migrated: false };
  const user = sliceBetween(md, USER_START, USER_END);
  const spec = sliceBetween(md, SPEC_START, SPEC_END);
  const ai = sliceBetween(md, AI_START, AI_END);
  if (user !== null || spec !== null || ai !== null) {
    const stripSpecPlaceholder = (s) => (s && /^（尚未撰寫/.test(s.trim()) ? "" : s);
    return {
      userSection: user ? stripSkeletonLines(user) : "",
      specSection: spec ? stripSpecPlaceholder(stripSkeletonLines(spec)) : "",
      aiSection: ai ? stripSkeletonLines(ai) : "",
      migrated: false,
    };
  }
  // 舊格式遷移
  if (md.includes(LEGACY_AUTO_SIGN)) {
    return { userSection: "", aiSection: "", migrated: true }; // auto-draft：全丟，重生 AI 區
  }
  // 人寫過的（或 placeholder）→ 整檔內容搬進 USER 區保護
  // 2026-10-09 防滾雪球：marker 被剝掉的 schema v2 檔（公司端回存常見）再 migrate 會把整包骨架
  // 一層層疊進 USER 區 — 偵測 v2 特徵時按標題切兩區，不用「整檔當人寫」
  const hasV2 = /^##\s*📌\s*User Remarks/m.test(md) || /^##\s*🤖\s*AI Overview/m.test(md) || /^>\s*📄\s*Schema v2/m.test(md);
  const stripSkeleton = stripSkeletonLines;
  if (hasV2) {
    const mUser = md.match(/[\s\S]*?^##\s*📌\s*User Remarks[^\n]*\n([\s\S]*?)(?=^##\s*🤖\s*AI Overview|\s*$)/m);
    const mAi = md.match(/^##\s*🤖\s*AI Overview[^\n]*\n([\s\S]*)/m);
    return { userSection: mUser ? stripSkeleton(mUser[1]) : "", specSection: "", aiSection: mAi ? stripSkeleton(mAi[1]) : "", migrated: true };
  }
  const stripped = stripSkeleton(md);
  // 剝完只剩 H1 專案名（或空）→ 沒有人寫內容，當全新檔重生
  const onlyTitle = stripped.split("\n").filter(l => l.trim()).every(l => /^#\s+\S/.test(l.trim()));
  if (!stripped || onlyTitle) return { userSection: "", specSection: "", aiSection: "", migrated: true };
  return { userSection: stripped, specSection: "", aiSection: "", migrated: true };
}

/** 合成整檔（2026-11-16 晚：User Remarks 區也移除 — Fleming；只剩 Product Spec） */
export function buildProjectMd(name, userSection, aiSection, specSection = "") {
  // userSection/aiSection 參數保留相容（忽略不寫）
  const ts = new Date().toISOString().slice(0, 16).replace("T", " ");
  const L = [];
  L.push(`# ${name}`);
  L.push("");
  L.push(`> 📄 Product Spec · 上次更新 ${ts} · 人+AI 共寫`);
  L.push("");
  L.push(SPEC_START);
  L.push("## 📄 Product Spec");
  L.push("");
  L.push(specSection?.trim() || "（尚未撰寫 — 人跟 AI 在 Prod Spec 頁共寫；import 專案首次 CU 可生成初稿，或按 ✨）");
  L.push("");
  L.push(SPEC_END);
  L.push("");
  return L.join("\n");
}

/** 確定性事實層收集（來源：.paaw 產物 + package.json — 不掃 repo，零成本） */
async function collectFacts(root) {
  const paaw = createPaawProject(root);
  const readJson = async (rel) => {
    try { return JSON.parse((await paaw.readFile(rel)) || "null"); } catch { return null; }
  };
  // 2026-11-01 API-first：API features 來源 = coding.db api_features（feature map 退役）
  const { readApiFeatures } = await import("./coding-db/reads.mjs");
  const apiFeats = readApiFeatures(root) || [];
  const [ti, ec, ciSum] = await Promise.all([
    readJson("code-intelligence/test-intelligence.json"),
    readJson("error-codes.json"),
    readJson("code-intelligence/summary.json"),
  ]);

  let pkg = null;
  try { pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")); } catch {}

  // DECISIONS.md 最近 3 則 ADR 標題
  let adrTitles = [];
  try {
    const md = (await paaw.readFile("DECISIONS.md")) || "";
    adrTitles = (md.match(/^##\s+(ADR-\d+):.*$/gm) || []).slice(-3).reverse().map(l => l.replace(/^##\s+/, ""));
  } catch {}

  const features = apiFeats.map(a => ({ id: a.id, name: a.name, desc: a.description || "", codeFiles: (a.codeFiles || []).length, apis: 1 }));
  // 2026-11-21 Fleming：spec 產出全靠 AI 讀 code — API Map 明細 + 錯誤碼全清單是決定性證據，當範圍給 AI 才不會漏
  const clip = (s, n) => (s == null ? "" : String(s).slice(0, n));
  const apiDetail = apiFeats.slice(0, 40).map(a => ({
    id: a.id, entry: a.entry, method: a.method || (a.entry || "").split(" ")[0], name: a.name, category: a.category,
    description: clip(a.description, 300),
    bizLogic: clip(a.bizLogic, 400),
    processFlow: (a.processFlow || []).slice(0, 8).map(s => ({ action: clip(s.action || s, 120), detail: clip(s.detail, 160), file: s.file })),
    validation: (a.validation || []).slice(0, 8).map(v => ({ field: v.field, rule: clip(v.rule, 200), on: v.on, fail: v.fail })),
    dataTouch: (a.dataTouch || []).slice(0, 6).map(d => clip(typeof d === "string" ? d : JSON.stringify(d), 150)),
    codeFiles: (a.codeFiles || []).slice(0, 5),
  }));
  const errorCodeDetail = [];
  for (const bf of (ec?.byFeature || [])) {
    for (const c of (bf.codes || []).slice(0, 30)) errorCodeDetail.push({ feature: clip(bf.featureName, 60), code: c.code, message: clip(c.message, 150), kind: c.kind, httpStatus: c.httpStatus ?? null, file: c.file });
  }
  for (const c of (ec?.unmapped || []).slice(0, 20)) errorCodeDetail.push({ feature: "（未對應 feature）", code: c.code, message: clip(c.message, 150), kind: c.kind, httpStatus: c.httpStatus ?? null, file: c.file });
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  const knownFw = [["next", "Next.js"], ["react", "React"], ["vue", "Vue"], ["svelte", "Svelte"], ["express", "Express"], ["fastify", "Fastify"], ["nestjs", "NestJS"], ["@nestjs/core", "NestJS"], ["electron", "Electron"], ["vite", "Vite"], ["tailwindcss", "Tailwind CSS"]];
  const frameworks = knownFw.filter(([k]) => deps[k]).map(([, n]) => n);
  const scripts = pkg?.scripts ? Object.entries(pkg.scripts).filter(([k]) => ["dev", "dev:ui", "dev:server", "build", "start", "start:prod", "test", "typecheck", "lint"].includes(k)) : [];

  // 2026-11-21 Fleming：文件寫作要參考 task / ADR / changelog / 人的備註
  let docEvidence = [];
  try {
    const { collectDocEvidence } = await import("./doc-evidence.mjs");
    docEvidence = collectDocEvidence(root);
  } catch {}

  // 2026-11-26 Fleming：維運節要提環境變數怎麼使用 — 掃 code 的 process.env / import.meta.env 當證據（No answer without evidence）
  let envVars = [];
  try {
    const { walkSourceFiles } = await import("./cu-source-scan.mjs");
    const { files } = walkSourceFiles(root, { maxFiles: 800 });
    const seen = new Map(); // name -> { files:Set, usage }
    const RE = /(?:process\.env|import\.meta\.env)\.([A-Za-z_][A-Za-z0-9_]*)/g;
    for (const f of files.slice(0, 800)) {
      if (!/\.(mjs|js|cjs|ts|tsx|mts|cts)$/.test(f)) continue;
      let content;
      try { content = readFileSync(f, "utf-8"); } catch { continue; }
      if (!content.includes(".env.")) continue;
      for (const line of content.split("\n")) {
        if (line.includes(".env.")) {
          RE.lastIndex = 0;
          let m;
          while ((m = RE.exec(line)) !== null) {
            const name = m[1];
            const rel = f.split(/[\\/]/).slice(-3).join("/"); // 最後三段即可定位
            if (!seen.has(name)) seen.set(name, { name, files: new Set(), usage: line.trim().slice(0, 160) });
            seen.get(name).files.add(rel);
          }
        }
      }
    }
    envVars = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, 60)
      .map(e => ({ name: e.name, usage: e.usage, files: [...e.files].slice(0, 3) }));
  } catch {}

  return {
    docEvidence,
    name: pkg?.name || root.split(/[\\/]/).pop() || "Project",
    description: pkg?.description || null,
    frameworks,
    scripts,
    features: features.map(f => ({ id: f.id, name: f.name, desc: f.description || "", codeFiles: f.codeFiles?.length || 0, apis: f.apis?.length || 0 })),
    apiDetail,
    errorCodeDetail: errorCodeDetail.slice(0, 120),
    tests: ti?.stats ? { files: ti.stats.totalTestFiles, byType: ti.stats.byType || {}, coverage: ti.stats.coverageRate } : null,
    errorCodes: ec?.stats?.uniqueCodes ?? null,
    codeIntel: ciSum ? { functions: ciSum.callGraph?.totalFunctions, symbols: ciSum.symbolIndex?.total } : null,
    envVars,
    adrTitles,
  };
}

/**
 * Product Spec 初稿（8 節 schema，evidence 優先）
 * 2026-11-16 Fleming：spec 做在 PROJECT.md / project page — import 專案首次（spec 空且有 code）
 * CU 收尾自動生一版；新專案（無 code）不生，留給人+AI 共寫。
 */
export async function generateSpecDraft(root, opts = {}) {
  const facts = await collectFacts(root);
  const hasCode = (facts.features?.length || 0) > 0 || (facts.codeIntel?.functions || 0) > 0 || (facts.codeIntel?.symbols || 0) > 0;
  if (!hasCode) return { generated: false, reason: "no-code", specSection: "" };

  const schemas = SPEC_SECTION_SCHEMAS;
  // 2026-11-21 Fleming：AI 更新時參考現有內容（有就以此為基礎增補，不整份重寫）
  let existingSpec = "";
  try { existingSpec = parseProjectMd((await createPaawProject(root).readFile("PROJECT.md")) || "").specSection || ""; } catch {}
  let specSection = null;
  let source = "deterministic";
  if (opts.callLLM) {
    try {
      const schemaNote = schemas.map(s => `## ${SPEC_SECTIONS[s.n - 1]}\n格式：\n${s.format}`).join("\n\n");
      const prompt = `你是 release unit 的 spec 工程師。根據下方「事實資料」寫 PRODUCT Spec 初稿（code→spec 反向生成）。

嚴格規則：
- 你是唯一作者：人只訂 schema、不逐項確認 — 全部內容由你依證據寫完，嚴禁出現「資料待補」「待人確認」「待討論」字樣；證據沒有的資訊該行省略或寫「—」
- apiDetail 是 API 的決定性完整範圍：第 4 節每支 API 都要寫（總表 + 逐一，Request/Response 依 validation/dataTouch/bizLogic 整理）；第 2 節每支 API/feature 至少一條 FR（bizLogic/processFlow 提煉，validation 寫驗收條件）；Error Codes 用 errorCodeDetail 全列（code/message/HTTP status/檔案）
- 不得把 ADR-XXX / TASK-XXX 等內部編號寫進 Requirement / Business Rule / Acceptance Criteria 內文 — 一律收在各條 FR 的 **References** 區塊；内文用白話描述行為本身
- 不得捏造；事實資料沒有的不發明
- 固定八個二級標題照抄，每節照各自的格式 schema 寫：
${schemaNote}
- 不包 \`\`\` 圍籬、不加 # 一級標題、無前言結語
${existingSpec ? `- 現有 spec 內容如下 — 以它為基礎更新：保留仍正確的內容與 ID，只補缺漏、修正與證據衝突處\n\n現有 spec 內容（最新版）：\n${existingSpec.slice(0, 12000)}` : ""}

事實資料（JSON）：
${JSON.stringify(facts, null, 2)}`;
      const r = await opts.callLLM({ messages: [{ role: "user", content: prompt }], temperature: 0.2, maxTokens: 8192, thinking: { type: "disabled" } });
      let c = r?.content?.trim() || "";
      if (c) {
        c = c.replace(/^```(?:markdown)?\s*\n?/m, "").replace(/\n?```\s*$/m, "").trim();
        specSection = c;
        source = "llm";
      }
    } catch { /* fallback */ }
  }
  if (!specSection) {
    // 確定性 fallback：骨架 + 事實能填的填
    const L = [];
    L.push(`## 1. Product Overview`);
    L.push(facts.description ? `- ${facts.description}` : "- 技術栈：" + facts.frameworks.join(" / "));
    L.push("");
    L.push(`## 2. Functional Requirements`);
    if (facts.features.length) for (const f of facts.features.slice(0, 30)) L.push(`- [${f.id}] ${f.name}${f.desc ? " — " + f.desc.slice(0, 60) : ""}`);
    // LLM 失敗 fallback：FR 只列 feature 清單（真資料），無 feature 就省略
    L.push("");
    for (const t of ["3. Non-Functional Requirements", "4. API & Data Contract", "5. Architecture Design", "6. Technical Design", "7. Testing Strategy", "8. Operations & Observability"]) {
      L.push(`## ${t}`);
      L.push("");
      L.push("");
    }
    // 第 4 節 fallback：API 總表 + 錯誤碼全清單（deterministic 真資料，不是佔位）
    if ((facts.apiDetail || []).length) {
      const i4 = L.indexOf("## 4. API & Data Contract");
      if (i4 > -1) {
        const api = ["| Endpoint | Method | 用途 |", "|---|---|---|",
          ...facts.apiDetail.slice(0, 40).map(a => `| ${a.entry} | ${a.method} | ${a.name} |`)];
        if ((facts.errorCodeDetail || []).length) {
          api.push("", `**Error Codes**（${facts.errorCodeDetail.length} 筆；code=(inline) 表 throw 字串）`);
          for (const c of facts.errorCodeDetail.slice(0, 60)) api.push(`- ${c.code ?? "(inline)"}${c.httpStatus ? ` HTTP ${c.httpStatus}` : ""} ${c.message}（${c.file || "—"}）`);
        }
        L.splice(i4 + 1, 0, ...api);
      }
    }
    if (facts.frameworks.length) L.splice(L.indexOf("## 5. Architecture Design") + 1, 0, `- 技術栈：${facts.frameworks.join(" / ")}`);
    if (facts.tests) { const i = L.indexOf("## 7. Testing Strategy"); if (i > -1) L.splice(i + 1, 0, `- 測試：${facts.tests.files} 檔，coverage ${facts.tests.coverage ?? "—"}`); }
    specSection = L.join("\n").trim();
  }
  return { generated: true, reason: "draft", specSection, source };
}

/**
 * 重生成 PROJECT.md（AI 區重寫、USER/SPEC 區原樣保留；import 首次 spec 空且 opts.specDraft 時生 spec 初稿）
 * @param {string} root project root
 * @param {{ callLLM?: Function, model?: string, specDraft?: boolean }} opts callLLM: coding.mjs callProjectLLM 同簽名
 * @returns {Promise<{written:boolean, reason:string, features:number, aiSource:"llm"|"deterministic", specDraft?:{generated:boolean, source:string}}>}
 */
export async function regenerateProjectMd(root, opts = {}) {
  const paaw = createPaawProject(root);
  const existing = await paaw.readFile("PROJECT.md");
  const parsed = parseProjectMd(existing);
  const facts = await collectFacts(root);

  // 2026-11-16 晚：AI Overview 區移除 — 不再生成；重點只剩 spec 初稿 + 檔案遷移

  // Spec 初稿：只在 spec 區空且明確要求（CU 收尾 import 場景 / 手動 ✨）時生
  let specSection = parsed.specSection || "";
  let specDraftInfo;
  if (!specSection && opts.specDraft) {
    const d = await generateSpecDraft(root, opts);
    specDraftInfo = { generated: d.generated, source: d.source };
    if (d.generated) specSection = d.specSection;
  }

  const next = buildProjectMd(facts.name, null, null, specSection);

  // diff-write：內容相同就不動檔案 mtime（git 友善）
  if (existing === next) return { written: false, reason: "identical", features: facts.features.length, specDraft: specDraftInfo };
  await paaw.writeFile("PROJECT.md", next);
  return {
    written: true,
    reason: existing ? (parsed.migrated ? "migrated" : "updated") : "created",
    features: facts.features.length,
    specDraft: specDraftInfo,
  };
}
