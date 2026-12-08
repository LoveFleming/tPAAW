/** api-map-batch — API Map 分批生成（2026-12-08 Fleming 需求）
 *
 * 問題：公司端 api-map 單次 LLM 全量輸出一直 504 — 大專案一次要生成幾百個 entry 的巨型 JSON，
 * provider gateway 在生成完成前就 timeout。
 *
 * 改制：tree-sitter 檔案信號分小批 → 每批一次 LLM（輸出小、生成快、504 機率低）
 * → 合併去重落庫（saveApiFeatures + fileApiMap + api-map.json，與舊單發版同一套寫入）。
 *
 * 支援：
 * - 批次狀態持久化（.paaw/cu-batches/api-map.json）+ 每批結果檔（.paaw/cu-batches/api-map.b##.json）
 * - 只重跑失敗批 / 指定批 / 全部（不用整個 step 重來）
 * - 每批 timeout 可調（預設 5 分鐘；批次輸出小，通常遠快於此）
 *
 * runMode：
 * - "fresh"  ：（重新）規劃批次，全部 pending（source 改變時自動採此路）
 * - "resume" ：沿用既有 state，只跑 status !== "done" 的批
 * - "failed" ：只重跑 status === "error" 的批
 * - "all"    ：全部批重跑（計畫沿用）
 * - number / number[]：重跑指定批
 */
import { join } from "path";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { _extractJsonArray, cuLog } from "../routes/coding-helpers.mjs";

export const API_MAP_BATCH_DIR = "cu-batches";
export const API_MAP_BATCH_STATE_FILE = "api-map.json";

// 預設批次預算：route 檔優先分批，40 routes 或 15000 chars 就切一批；
// 其餘非 route 檔（非 route 進入點信號）最多再給 4 批，避免 token 無上限
export const API_MAP_BATCH_DEFAULTS = {
  maxRoutesPerBatch: 40,
  maxCharsPerBatch: 15000,
  maxMiscBatches: 4,
  timeoutMs: 300_000, // 每批 LLM timeout 預設 5 分鐘
  maxRetries: 2,
};

// ── 測試檔判定（與 tree-sitter-parser formatCondensed 同一套 — 測試檔的 routes 是假信號）──
function _isTestFile(fp) {
  return /(^|\/)tests?\//.test(fp)
    || /(^|\/)(?:[\w.-]*_test\.(?:go|py|rs|java|[cm]?[jt]sx?)|[\w.-]*\.(?:test|spec)\.[cm]?[jt]sx?|test_[\w.-]*\.py|test[-_][\w.-]*|[\w.-]*Tests?\.java)$/.test(fp);
}

/** 單檔 condensed 行（與 formatCondensed 同格式 — 逐檔輸出才能分批） */
function _condensedLineForFile(file) {
  const parts = [];
  if (file.exports?.length) parts.push("↑" + file.exports.map(e => `${e.isDefault ? "★" : ""}${e.name}`).join(","));
  if (file.imports?.length) parts.push("↓" + file.imports.map(i => i.source).join(","));
  const routes = (!_isTestFile(file.file || "") && file.routes?.length) ? file.routes : [];
  if (routes.length) parts.push("⚡" + routes.map(r => `${r.method} ${r.path}`).join(" | "));
  if (file.components?.length) parts.push("⚛" + file.components.map(c => c.name).join(","));
  if (file.functions?.length) parts.push("ƒ" + file.functions.map(f => f.name).join(","));
  if (file.classes?.length) parts.push("⊕" + file.classes.map(c => c.name).join(","));
  if (!parts.length) return null;
  return { file: file.file, line: `${file.file} → ${parts.join(" | ")}`, routes };
}

/** 規劃批次：route 檔在前（主信號），非 route 檔在後（輔助批，有上限） */
export function buildApiMapBatchPlan(parsedResult, opts = {}) {
  const cfg = { ...API_MAP_BATCH_DEFAULTS, ...opts };
  const perFile = (parsedResult?.files || []).map(_condensedLineForFile).filter(Boolean);
  const routeFiles = perFile.filter(f => f.routes.length > 0);
  const miscFiles = perFile.filter(f => f.routes.length === 0);

  const batches = [];
  const _push = (files, kind) => {
    let cur = null, curRoutes = 0, curChars = 0;
    for (const f of files) {
      const lineLen = f.line.length + 1;
      if (cur && ((kind === "routes" && (curRoutes + f.routes.length > cfg.maxRoutesPerBatch)) || curChars + lineLen > cfg.maxCharsPerBatch)) { batches.push(cur); cur = null; curRoutes = 0; curChars = 0; }
      if (!cur) cur = { kind, files: [], routes: [] };
      cur.files.push(f.file); cur.routes.push(...f.routes.map(r => `${r.method} ${r.path}`));
      curRoutes += f.routes.length; curChars += lineLen;
    }
    if (cur) batches.push(cur);
  };
  // 先補 lines 欄位容器
  const _mk = (files, kind) => files.map(f => ({ ...f }));
  _push(routeFiles, "routes");
  const routeBatchCount = batches.length;
  const miscCap = miscFiles.length ? Math.min(cfg.maxMiscBatches, Math.ceil(miscFiles.reduce((a, f) => a + f.line.length, 0) / cfg.maxCharsPerBatch)) : 0;
  if (miscCap > 0) {
    // 上限內的 misc 才進計畫（其餘丟棄並記錄）
    const budget = miscCap * cfg.maxCharsPerBatch;
    let used = 0; const kept = [];
    for (const f of miscFiles) { if (used + f.line.length > budget) break; used += f.line.length; kept.push(f); }
    _push(kept, "misc");
  }
  // 補行文字與 id
  const lineByFile = new Map(perFile.map(f => [f.file, f.line]));
  let idx = 0;
  for (const b of batches) {
    b.id = `b${String(idx).padStart(2, "0")}`;
    b.index = idx;
    b.text = b.files.map(f => lineByFile.get(f)).filter(Boolean).join("\n");
    b.status = "pending"; b.error = null; b.entries = 0; b.savedAt = null;
    idx++;
  }
  return {
    batches,
    signature: JSON.stringify(batches.map(b => [b.kind, b.files])),
    meta: {
      routeBatches: routeBatchCount,
      miscBatches: batches.length - routeBatchCount,
      routeCount: routeFiles.reduce((a, f) => a + f.routes.length, 0),
      fileCount: perFile.length,
      droppedMiscFiles: Math.max(0, miscFiles.length - batches.slice(routeBatchCount).reduce((a, b) => a + b.files.length, 0)),
    },
  };
}

// ── state 持久化 ──
function _batchDir(root) { return join(root, ".paaw", API_MAP_BATCH_DIR); }
export function readApiMapBatchState(root) {
  try {
    const raw = readFileSync(join(_batchDir(root), API_MAP_BATCH_STATE_FILE), "utf-8");
    const s = JSON.parse(raw);
    if (!Array.isArray(s?.batches)) return null;
    return s;
  } catch { return null; }
}
function _writeApiMapBatchState(root, state) {
  const dir = _batchDir(root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, API_MAP_BATCH_STATE_FILE), JSON.stringify(state, null, 2));
}
function _batchResultFile(root, batchId) { return join(_batchDir(root), `api-map.${batchId}.json`); }

/** 讀某批的結果 entries（raw LLM 輸出陣列，未正規化） */
function _readBatchResult(root, batchId) {
  try {
    const v = JSON.parse(readFileSync(_batchResultFile(root, batchId), "utf-8"));
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

/** 正規化 + 去重 + 編 id（與舊單發版同邏輯：A<todayStamp>-001 起，entry 全域唯一） */
export function normalizeApiMapEntries(rawList, prefix) {
  const seen = new Set();
  const clean = [];
  for (const a of rawList || []) {
    if (!a || typeof a.entry !== "string" || !a.entry.trim()) continue;
    const entry = a.entry.trim();
    if (seen.has(entry)) continue;
    seen.add(entry);
    clean.push({
      id: `${prefix}${String(clean.length + 1).padStart(3, "0")}`,
      category: a.category || "uncategorized",
      entry, name: a.name || entry,
      description: a.description || null, bizLogic: a.bizLogic || null,
      processFlow: Array.isArray(a.processFlow) ? a.processFlow : [],
      validation: Array.isArray(a.validation) ? a.validation : [],
      dataTouch: Array.isArray(a.dataTouch) ? a.dataTouch : [],
      aiUnderstanding: "",
      codeFiles: Array.isArray(a.codeFiles) ? a.codeFiles : [],
      tests: Array.isArray(a.tests) ? a.tests : [],
      severity: a.severity || null, custom: {},
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
  }
  return clean;
}

/** 合併所有 done 批的結果 → 落庫（api_features + fileApiMap + api-map.json） */
export async function mergeAndSaveApiMap(root, paaw, rawEntries) {
  const { todayStamp } = await import("./feature-registry.mjs");
  const prefix = `A${todayStamp()}-`;
  const clean = normalizeApiMapEntries(rawEntries, prefix);
  const { saveApiFeatures, buildFileApiMap } = await import("./coding-db/api-features.repo.mjs");
  const { writeDoc } = await import("./coding-db/docs.repo.mjs");
  const now = new Date().toISOString();
  saveApiFeatures(root, clean);
  writeDoc(root, "fileApiMap", { files: buildFileApiMap(clean), updatedAt: now });
  const json = JSON.stringify(clean, null, 2);
  if (paaw) await paaw.writeFile("api-map.json", json);
  else writeFileSync(join(root, ".paaw", "api-map.json"), json);
  return clean;
}

/**
 * 分批跑 API Map。回傳 { state, clean, failed: [batchId...] }。
 * 不丟例外（單批失敗落 state.error，整體以 failed 陣列呈現 — 部分成果照常落庫）。
 */
export async function runApiMapBatches({
  root, paaw, parsedResult,
  promptTemplate, projectContext, sharedContextText = "",
  callLLM, // async ({messages}) => { content }
  runMode = "fresh", // fresh | resume | failed | all | number | number[]
  timeoutMs, maxRetries,
  onProgress = () => {}, // (msg) => void
  log = cuLog,
}) {
  const cfg = { ...API_MAP_BATCH_DEFAULTS };
  if (timeoutMs) cfg.timeoutMs = Number(timeoutMs) || cfg.timeoutMs;
  if (maxRetries !== undefined) cfg.maxRetries = Number(maxRetries);

  // ── 規劃/沿用 state ──
  let state = readApiMapBatchState(root);
  let plan = parsedResult ? buildApiMapBatchPlan(parsedResult) : null;
  if (!plan && state) plan = { batches: state.batches.map(b => ({ ...b, lines: undefined })), signature: state.signature, meta: state.meta };
  if (!plan) throw new Error("無法規劃 API Map 批次（parsedResult 與既有 state 皆缺）");
  const sourceChanged = state && state.signature !== plan.signature;
  if (!state || sourceChanged || runMode === "fresh") {
    const oldState = sourceChanged ? state : null;
    if (oldState) log("api-map", `[batch] 原始碼已變更（signature 不同）→ 重新規劃 ${plan.batches.length} 批（檔案集相同的批保留舊結果）`);
    state = {
      version: 1, signature: plan.signature, createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(), meta: plan.meta, batches: plan.batches,
    };
    // 重建時：檔案集完全相同的批保留舊結果（原始碼沒動的部分不重燒 token）
    if (oldState) {
      const oldByFiles = new Map(oldState.batches.map(b => [JSON.stringify(b.files), b]));
      for (const b of state.batches) {
        const old = oldByFiles.get(JSON.stringify(b.files));
        if (old && old.status === "done" && old.entries > 0) { b.status = "done"; b.entries = old.entries; b.savedAt = old.savedAt; }
      }
    }
    state._justRebuilt = true; // 個批重跑語意退回 resume（見下方 target 選批）
  } else {
    // 沿用既有 state 的批（含結果狀態）；只更新 meta
    state.meta = plan.meta;
  }

  // ── 決定要跑哪些批 ──
  // 重建計畫時（source 變了）failed/指定批重跑退回 resume 語意：新計畫裡那些批是 pending，照舊只跑未完成的
  const rebuilt = !!state._justRebuilt;
  delete state._justRebuilt;
  const effRunMode = rebuilt && runMode !== "all" ? "resume" : runMode;
  const target = (b) => {
    if (effRunMode === "resume") return b.status !== "done";
    if (effRunMode === "failed") return b.status === "error";
    if (effRunMode === "all" || effRunMode === "fresh") return true;
    if (typeof effRunMode === "number") return b.index === effRunMode;
    if (Array.isArray(effRunMode)) return effRunMode.includes(b.index);
    return b.status !== "done";
  };
  const toRun = state.batches.filter(target);
  const total = state.batches.length;
  onProgress(`API Map 分批：共 ${total} 批，本次跑 ${toRun.length} 批（每批 timeout ${Math.round(cfg.timeoutMs / 60000)} 分鐘）`);
  log("api-map", `[batch] plan=${total} batches（${state.meta.routeBatches} route + ${state.meta.miscBatches} misc, ${state.meta.routeCount} routes）run=${toRun.length} mode=${effRunMode}${rebuilt ? " (rebuilt)" : ""}`);

  let doneCount = state.batches.filter(b => b.status === "done").length;
  for (const b of toRun) {
    b.status = "running"; b.error = null;
    state.updatedAt = new Date().toISOString();
    _writeApiMapBatchState(root, state);
    onProgress(`API Map 分批 ${b.index + 1}/${total}（${b.files.length} 檔 · ${b.routes.length} routes）LLM 生成中...`);
    const _t0 = Date.now();
    try {
      const batchPrompt = [
        promptTemplate,
        `\n\n--- PROJECT CONTEXT ---\n${projectContext || ""}`,
        sharedContextText ? `\n${sharedContextText}` : "",
        `\n\n--- SOURCE ANALYSIS (Tree-sitter) — 本批檔案（Batch ${b.index + 1}/${total}）---\n${b.text}`,
        `\n\n--- BATCH DIRECTIVE ---\n本次只分析上面 SOURCE ANALYSIS 列出的檔案（本批 ${b.files.length} 檔）。只為這些檔案中出現的進入點產生 row；⚡ routes 每一條都必須有對應 row。若本批完全沒有後端進入點，輸出 []。輸出仍為單一 JSON array（格式規則同上）。`,
      ].filter(Boolean).join("");
      const result = await callLLM({
        messages: [{ role: "user", content: batchPrompt }],
        temperature: 0,
        thinking: { type: "disabled" },
      }, { timeoutMs: cfg.timeoutMs, maxRetries: cfg.maxRetries });
      const content = result?.content || "";
      const apis = _extractJsonArray(content);
      if (!Array.isArray(apis)) {
        // 空回應/短說明文 = 本批無進入點（misc 批常見）→ 合法 done
        const bare = content.replace(/```(?:json)?/g, "").trim();
        if (bare === "[]" || (content.trim().length < 300 && !content.includes("[")) ) {
          b.status = "done"; b.entries = 0;
        } else {
          throw new Error(`批次輸出解析失敗（contentLen=${content.length}）`);
        }
      } else {
        writeFileSync(_batchResultFile(root, b.id), JSON.stringify(apis, null, 2));
        b.status = "done"; b.entries = apis.length;
      }
      b.savedAt = new Date().toISOString();
      if (b.status === "done") doneCount++;
      log("api-map", `[batch] ${b.id} done in ${Math.round((Date.now() - _t0) / 1000)}s（${b.entries} entries）`);
      onProgress(`API Map 分批 ${b.index + 1}/${total} ✅（${b.entries} entries · ${Math.round((Date.now() - _t0) / 1000)}s）`);
    } catch (err) {
      b.status = "error"; b.error = String(err?.message || err);
      log("api-map", `[batch] ${b.id} failed: ${b.error}`);
      onProgress(`API Map 分批 ${b.index + 1}/${total} ❌ ${b.error}`);
    }
    state.updatedAt = new Date().toISOString();
    _writeApiMapBatchState(root, state);
  }

  // ── 合併落庫（只用 done 批的結果）──
  const rawEntries = [];
  for (const b of state.batches) {
    if (b.status === "done" && b.entries > 0) rawEntries.push(..._readBatchResult(root, b.id));
  }
  const clean = await mergeAndSaveApiMap(root, paaw, rawEntries);
  state.entryCount = clean.length;
  state.updatedAt = new Date().toISOString();
  _writeApiMapBatchState(root, state);
  const failed = state.batches.filter(b => b.status === "error").map(b => b.index);
  log("api-map", `[batch] merged ${clean.length} entries（${doneCount}/${total} 批 done${failed.length ? `，失敗批：${failed.join(", ")}` : ""}）`);
  onProgress(`API Map 合併完成：${clean.length} entries（${doneCount}/${total} 批）${failed.length ? ` — ${failed.length} 批失敗可只重跑` : ""}`);
  return { state, clean, failed };
}
