/**
 * dfo-gen.mjs — DFO 分段生成（2026-12-10 Fleming）
 *
 * 原本 `/api/coding-dfo/generate` = 一次 LLM 生 4 節巨型 JSON（timeout 600s × retry 2 × 外層 3 次），
 * 公司端 provider gateway 300s 就切 → 永遠跑不完。改成分 4 節、每節一次 LLM：
 * - 證據只做一次（scan / error-codes / c4 / features / TASKS+ADR+CHANGELOG / package.json / git log / 檔案樹）
 * - 每節只餵「這一節真正需要的證據」，輸出小 → 不會被 gateway timeout
 * - 每節寫完立刻 writeDfo（partial merge，其他節保留舊內容）＋ 狀態檔 → 可只重跑失敗節
 */

import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { exec as _exec } from "child_process";
import { promisify } from "util";
import { fileURLToPath } from "url";
import { createPaawProject } from "./paaw-project.mjs";
import { readDfo, writeDfo, DFO_SECTIONS } from "./dfo.mjs";
import { scanProjectFiles } from "../routes/coding-health.mjs";

const execAsync = promisify(_exec);
const __dirname = fileURLToPath(new URL(".", import.meta.url));

export const DFO_STATE_REL = "dfo/gen-state.json";
export const DFO_IDS = DFO_SECTIONS.map((s) => s.id);

/** prompt 載入：.paaw override > packages 內建 */
export function loadDfoPrompt(root) {
  const override = join(root, ".paaw", "prompts", "code-understanding", "gen-dfo.md");
  if (existsSync(override)) {
    try { return readFileSync(override, "utf-8"); } catch {}
  }
  return readFileSync(join(__dirname, "..", "prompts", "code-understanding", "gen-dfo.md"), "utf-8");
}

const CAP = (s, n) => {
  const v = String(s || "");
  if (!v.trim()) return "";
  return v.length > n ? `${v.slice(0, n)}\n…（內容過長已截斷，原始 ${v.length} 字）` : v;
};

/** 一次性蒐證（不重複讀檔） */
export async function collectDfoEvidence(root) {
  const paaw = createPaawProject(root);
  const read = async (rel) => { try { return (await paaw.readFile(rel)) || ""; } catch { return ""; } };
  const [scan, errorCodes, c4, features] = await Promise.all([
    read("scan.json"),
    read("error-codes.json"),
    read("c4-model.json"),
    read("features/FEATURES.json"),
  ]);
  let docEvidence = "";
  try {
    const { docEvidenceBlock } = await import("./doc-evidence.mjs");
    docEvidence = docEvidenceBlock(root) || "";
  } catch {}
  let pkg = "";
  try { pkg = readFileSync(join(root, "package.json"), "utf-8"); } catch {}
  let gitLog = "";
  try {
    const { stdout } = await execAsync("git log --oneline -40", { cwd: root, timeout: 15000 });
    gitLog = stdout;
  } catch {}
  let tree = "";
  try { tree = String(await scanProjectFiles(root)); } catch {}
  return { scan, errorCodes, c4, features, docEvidence, pkg, gitLog, tree };
}

/** 每節只給相關證據（避免每節都送全量 → token 爆、輸出慢） */
function evidenceFor(id, ev) {
  const parts = [];
  const add = (label, content, cap = 20000) => {
    const c = CAP(content, cap);
    if (c.trim()) parts.push(`--- ${label} ---\n${c}`);
  };
  if (id === "overview") {
    add("C4 MODEL（system / containers / externalSystems / relationships）", ev.c4, 30000);
    add("SCAN（專案盤點）", ev.scan, 12000);
    add("package.json", ev.pkg, 8000);
    add("檔案樹（前段）", ev.tree, 8000);
    add("git log（最近 40）", ev.gitLog, 6000);
    add("FEATURES", ev.features, 8000);
  } else if (id === "operations") {
    add("package.json（scripts / deps / engines）", ev.pkg, 12000);
    add("SCAN（啟動方式 / 端口 / 服務）", ev.scan, 12000);
    add("TASKS / ADR / CHANGELOG / KNOWN ISSUES / 人的備註", ev.docEvidence, 25000);
    add("檔案樹（前段 — 找 scripts / config / docker / compose）", ev.tree, 6000);
  } else if (id === "troubleshooting") {
    add("ERROR CODES（byFeature + unmapped 全清單 — 本節主體，一筆都不能漏）", ev.errorCodes, 150000);
    add("TASKS / ADR / CHANGELOG / KNOWN ISSUES / 人的備註", ev.docEvidence, 30000);
    add("git log（最近 40 — 對照近期修過的坑）", ev.gitLog, 6000);
    add("SCAN（元件 / 服務）", ev.scan, 8000);
  } else if (id === "handover") {
    add("TASKS / ADR / CHANGELOG / KNOWN ISSUES / 人的備註", ev.docEvidence, 30000);
    add("C4 MODEL（containers → 目錄 / 入口檔對應）", ev.c4, 20000);
    add("檔案樹（前段）", ev.tree, 8000);
    add("package.json", ev.pkg, 8000);
    add("FEATURES", ev.features, 8000);
  }
  return parts.join("\n\n");
}

const SECTION_FOCUS = {
  overview: "必附一張 mermaid 架構圖（graph TD），並把 C4 的 containers 與對外連線（外部服務 / DB / 第三方程式）畫進去；有 C4 就要寫，不能省略。",
  operations: "例行維運：部署 / 重啟 / 備份 / 健康檢查 / log 位置與查看方式 / 常用指令。指令要能直接照抄執行。",
  troubleshooting: "ERROR CODES 是這一節的主體：byFeature 全部列出（按功能分組、每筆一行：code / HTTP / 訊息 / kind / 來源檔案）、unmapped 也全列；每類錯誤寫症狀 → 根因 → 處置。可附 mermaid 排查決策圖。",
  handover: "新人 / AI 接手 10 分鐘上手：專案結構導覽、開發工作流（誰開 task 誰派工）、關鍵檔案、地雷區；C4 container 對應到哪些目錄 / 入口檔要講清楚。",
};

export function buildDfoSectionPrompt(id, ev, opts = {}) {
  const def = DFO_SECTIONS.find((s) => s.id === id);
  const title = def?.title || id;
  const base = loadDfoPrompt(opts.root || process.cwd());
  const cur = opts.currentSection ? CAP(opts.currentSection, 8000) : "";
  const prev = opts.prevSummary ? CAP(opts.prevSummary, 1200) : "";
  return `${base}

## ⚠️ 本次任務模式：只寫一節（單節生成）
忽略上面「你要產出」段落裡的 JSON 陣列格式。這次**只寫一節**：\`${id}\`（${title}）。

本節重點：
${SECTION_FOCUS[id] || ""}
${prev ? `\n前一節已寫內容摘要（保持一致、ID 不重號）：\n${prev}\n` : ""}${cur ? `\n這一節現有內容（以此為基礎增補修正，不要重寫掉正確內容）：\n${cur}\n` : ""}
## 這次只給這一節需要的證據
${evidenceFor(id, ev)}

## 輸出格式（嚴格）
- 只輸出這一節的 markdown 本體
- 不要 JSON、不要 \`\`\` 外層圍籬、不要 \`## ${title}\` 這類節標題、不要任何前言或結語
- 繁體中文，技術名詞保留英文`;
}

/** 模型若無視指令仍回 JSON / 帶節標題 / 包圍籬 → 機械正規化 */
export function normalizeDfoSection(content, id) {
  let c = String(content || "").trim();
  if (!c) return "";
  // 1) 若回的是 JSON（含 sections）
  if (c.startsWith("{") || c.startsWith("```json")) {
    const cleaned = c.replace(/^\s*```(?:json)?\s*\n?/m, "").replace(/\n?```\s*$/m, "").trim();
    try {
      const p = JSON.parse(cleaned);
      const arr = Array.isArray(p?.sections) ? p.sections : null;
      const hit = arr?.find((s) => s?.id === id);
      if (hit?.markdown) return normalizeDfoSection(hit.markdown, id);
    } catch {}
  }
  // 2) 脫圍籬
  c = c.replace(/^\s*```(?:markdown|md)?\s*\n?/m, "").replace(/\n?```\s*$/m, "").trim();
  // 3) 去掉開頭重複的節標題（## 系統全景 / # 系統全景）
  const def = DFO_SECTIONS.find((s) => s.id === id);
  if (def) {
    const t = def.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    c = c.replace(new RegExp(`^#{1,3}\\s*${t}\\s*\\n+`), "").trim();
  }
  return c;
}

/**
 * 單節生成 + 立刻寫入（partial merge；AI:SKIP 區塊由 writeDfo 機械保留）
 * @returns {{chars:number, version:string}}
 */
export async function generateDfoSection(root, id, ev, opts = {}) {
  const prompt = buildDfoSectionPrompt(id, ev, {
    root,
    currentSection: opts.currentSection || "",
    prevSummary: opts.prevSummary || "",
  });
  const r = await opts.callLLM({
    messages: [{ role: "user", content: prompt }],
    temperature: 0,
    thinking: { type: "disabled" },
  });
  const md = normalizeDfoSection(r?.content, id);
  if (!md.trim()) throw new Error(`AI 回應為空（${id}）`);
  const dfo = writeDfo(root, [{ id, markdown: md }], opts.by || "greta:generate", opts.rr || null);
  return { chars: md.length, version: dfo.version };
}

/** 給 job runner 用：讀現行版 → 每節生成時帶入該節舊內容 + 前一節摘要 */
export async function makeDfoSectionRunner(root, ev, opts = {}) {
  const prevDfo = (() => { try { return readDfo(root); } catch { return null; } })();
  const oldById = new Map((prevDfo?.sections || []).map((s) => [s.id, s.markdown || ""]));
  let lastMarkdown = "";
  return async (id) => {
    const idx = DFO_IDS.indexOf(id);
    const prevSummary = idx > 0 ? lastMarkdown.slice(0, 1200) : "";
    const res = await generateDfoSection(root, id, ev, {
      callLLM: opts.callLLM,
      rr: opts.rr,
      by: opts.by,
      currentSection: oldById.get(id) || "",
      prevSummary,
    });
    // 後一節要參考前一節（用最新寫入內容）
    try {
      const cur = readDfo(root);
      lastMarkdown = cur?.sections?.find((s) => s.id === id)?.markdown || "";
    } catch { lastMarkdown = ""; }
    return res;
  };
}
