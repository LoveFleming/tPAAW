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

// 預設批次預算（2026-12-11 收緊：公司 4 批還是有一批 timeout → 切更細）
// route 檔優先分批：20 routes 或 10000 chars 就切一批；單檔 route 太多（>12）再按檔內切段；
// 其餘非 route 檔最多再給 6 批，避免 token 無上限。
// 另加「逾時自動對半切批」（autoSplit）：某批 timeout/504/輸出被截斷 → 當場切成兩批重跑，
// 最多切 4 層（一個檔案／一條 route 是最小單位，切不動就記失敗讓人工只重跑該批）。
export const API_MAP_BATCH_DEFAULTS = {
  maxRoutesPerBatch: 20,
  maxCharsPerBatch: 10000,
  maxRoutesPerFile: 12,  // 單一檔案的路由數超過就切成多段（巨型 routes/index 檔就是 timeout 元兇）
  maxMiscBatches: 6,
  timeoutMs: 300_000, // 每批 LLM timeout 預設 5 分鐘
  maxRetries: 2,
  autoSplit: true,   // 愈時／截斷自動對半切批重跑
  maxSplitDepth: 4,  // 最多切幾層（1→2→4→8→16 批）
};

// 公司端可只改 .env 調批次（不用改 code、不用重 build）：
//   PAAW_API_MAP_MAX_ROUTES / PAAW_API_MAP_MAX_CHARS / PAAW_API_MAP_MAX_ROUTES_PER_FILE
//   PAAW_API_MAP_MAX_MISC / PAAW_API_MAP_TIMEOUT_MS / PAAW_API_MAP_RETRIES
//   PAAW_API_MAP_AUTO_SPLIT=0 可關掉自動切批
const _ENV_KEYS = {
  maxRoutesPerBatch: "PAAW_API_MAP_MAX_ROUTES",
  maxCharsPerBatch: "PAAW_API_MAP_MAX_CHARS",
  maxRoutesPerFile: "PAAW_API_MAP_MAX_ROUTES_PER_FILE",
  maxMiscBatches: "PAAW_API_MAP_MAX_MISC",
  timeoutMs: "PAAW_API_MAP_TIMEOUT_MS",
  maxRetries: "PAAW_API_MAP_RETRIES",
};
function _envCfg() {
  const out = {};
  for (const [k, envKey] of Object.entries(_ENV_KEYS)) {
    const v = Number(process.env[envKey]);
    if (Number.isFinite(v) && v > 0) out[k] = v;
  }
  if (process.env.PAAW_API_MAP_AUTO_SPLIT === "0") out.autoSplit = false;
  return out;
}

/** 值不值得切批重跑（愈時、連線被切、輸出被 gateway 截断→ 解析失敗） */
// 注意：不要只看 504 — 公司 gateway 斷線有時是 fetch failed / socket disconnected / headers timeout。
const _SPLIT_WORTHY = /timeout|timed out|ETIMEDOUT|UND_ERR|ECONNRESET|ECONNABORTED|EPIPE|EAI_AGAIN|socket|network|disconnect|terminated|aborted|fetch failed|50[234]|gateway|解析失敗|INVALID_JSON|HTML_RESPONSE|contentLen=/i;

// ── 測試檔判定（與 tree-sitter-parser formatCondensed 同一套 — 測試檔的 routes 是假信號）──
function _isTestFile(fp) {
  return /(^|\/)tests?\//.test(fp)
    || /(^|\/)(?:[\w.-]*_test\.(?:go|py|rs|java|[cm]?[jt]sx?)|[\w.-]*\.(?:test|spec)\.[cm]?[jt]sx?|test_[\w.-]*\.py|test[-_][\w.-]*|[\w.-]*Tests?\.java)$/.test(fp);
}

/** 單檔 condensed 行（與 formatCondensed 同格式 — 逐檔輸出才能分批）
 *  2026-12-11：回傳**陣列**。單檔 route 太多時按檔內切成多段（同一檔案多段分屬不同批），
 *  避免一個巨型 routes 檔自己就是一批 → 還是超過 gateway timeout。
 *  非 route 結構信號（↑↓⚛ƒ⊕）只放在第一段，不重複膨脹 token。 */
function _condensedEntriesForFile(file, cfg) {
  const routes = (!_isTestFile(file.file || "") && file.routes?.length) ? file.routes : [];
  const seg = [];
  if (file.exports?.length) seg.push("↑" + file.exports.map(e => `${e.isDefault ? "★" : ""}${e.name}`).join(","));
  if (file.imports?.length) seg.push("↓" + file.imports.map(i => i.source).join(","));
  if (file.components?.length) seg.push("⚛" + file.components.map(c => c.name).join(","));
  if (file.functions?.length) seg.push("ƒ" + file.functions.map(f => f.name).join(","));
  if (file.classes?.length) seg.push("⊕" + file.classes.map(c => c.name).join(","));

  if (!routes.length) {
    if (!seg.length) return [];
    return [{ file: file.file, line: `${file.file} → ${seg.join(" | ")}`, routes: [] }];
  }
  const per = Math.max(1, Number(cfg?.maxRoutesPerFile) || 12);
  const routeStrs = routes.map(r => `${r.method} ${r.path}`);
  const groups = [];
  for (let i = 0; i < routeStrs.length; i += per) groups.push(routeStrs.slice(i, i + per));
  return groups.map((g, i) => ({
    file: file.file,
    line: `${file.file} → ⚡${g.join(" | ")}${i === 0 && seg.length ? " | " + seg.join(" | ") : ""}`,
    routes: g.map(s => { const sp = s.indexOf(" "); return { method: s.slice(0, sp), path: s.slice(sp + 1) }; }),
  }));
}

/** 規劃批次：route 檔在前（主信號），非 route 檔在後（輔助批，有上限） */
export function buildApiMapBatchPlan(parsedResult, opts = {}) {
  const cfg = { ...API_MAP_BATCH_DEFAULTS, ..._envCfg(), ...opts };
  const perFile = (parsedResult?.files || []).flatMap(f => _condensedEntriesForFile(f, cfg));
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

// ── 自動切批（2026-12-11）：某批 timeout / 被切 / 輸出被截断 → 當場對半切成兩批重跑──
/** 解構 condensed 行：頭段（file → ）+ ⚡ 之後的 routes（可能跨多個 " | " 段） */
function _parseCondensedLine(line) {
  const segs = String(line || "").split(" | ");
  for (let i = 0; i < segs.length; i++) {
    const at = segs[i].indexOf("⚡");
    if (at < 0) continue;
    const routes = [segs[i].slice(at + 1)];
    // routes 會緊接在後面的 segment（本例的 condensed 格式：GET /x | POST /y | ↑exports…）
    let j = i + 1;
    for (; j < segs.length && /^[A-Z]{3,7}\s+\//.test(segs[j].trim()); j++) routes.push(segs[j].trim());
    return { segs, routeStart: i, prefix: segs[i].slice(0, at), routes: routes.filter(Boolean) };
  }
  return { segs, routeStart: -1, prefix: "", routes: [] };
}

/** 用指定的 routes 子集重建同一行（保留 ↑↓⚛ƒ⊕ 訊噪） */
function _lineWithRoutes(parsed, rs) {
  const segs = parsed.segs.slice();
  segs[parsed.routeStart] = `${parsed.prefix}⚡${rs.join(" | ")}`;
  if (parsed.routes.length > 1) segs.splice(parsed.routeStart + 1, parsed.routes.length - 1);
  return segs.join(" | ");
}

/** 把批次 text 對半切（多行 → 按行切；單行單檔 → 按 route 切）。切不動回 null。 */
function _splitBatchText(text) {
  const lines = String(text || "").split("\n").filter(l => l.trim());
  if (!lines.length) return null;
  if (lines.length >= 2) {
    const total = lines.reduce((a, l) => a + l.length + 1, 0);
    let acc = 0, cut = 0;
    for (let i = 0; i < lines.length - 1; i++) {
      acc += lines[i].length + 1;
      if (acc >= total / 2) { cut = i + 1; break; }
    }
    if (!cut) cut = Math.ceil(lines.length / 2);
    const a = lines.slice(0, cut), b = lines.slice(cut);
    return (a.length && b.length) ? [{ lines: a }, { lines: b }] : null;
  }
  // 單行（單一檔案）→ 只能切 route；非 route 行切不動
  const parsed = _parseCondensedLine(lines[0]);
  if (parsed.routeStart < 0 || parsed.routes.length < 2) return null;
  const h = Math.ceil(parsed.routes.length / 2);
  return [
    { lines: [_lineWithRoutes(parsed, parsed.routes.slice(0, h))] },
    { lines: [_lineWithRoutes(parsed, parsed.routes.slice(h))] },
  ];
}

/** 切完的半批 → { text, files, routes }（files/routes 抽回来給 state/UI 用） */
function _halfMeta(lines) {
  const files = [], routes = [];
  for (const ln of lines) {
    files.push(ln.split(" → ")[0]);
    for (const r of _parseCondensedLine(ln).routes) routes.push(r);
  }
  return { text: lines.join("\n"), files, routes };
}

/** 新批次的 id / index（不動既有批的 id，否則已完成批的結果檔會對不上而資料掉失） */
function _nextBatchSlot(state) {
  const maxIdx = (state.batches || []).reduce((a, b) => Math.max(a, Number(b.index) >= 0 ? Number(b.index) : -1), -1);
  const used = new Set((state.batches || []).map(b => b.id));
  let n = (state.batches || []).length;
  let id = `b${String(n).padStart(2, "0")}`;
  while (used.has(id)) { n++; id = `b${String(n).padStart(2, "0")}`; }
  return { id, index: maxIdx + 1 };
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
  // 2026-12-14：沿用舊 apiId + 用 test-code-map 補回 tests（重跑不再把 unit 洗成 ✗）
  const { prepareApiFeaturesForSave } = await import("./api-tests-link.mjs");
  const prepared = await prepareApiFeaturesForSave(root, clean);
  const finalApis = prepared.apis;
  const { saveApiFeatures, buildFileApiMap } = await import("./coding-db/api-features.repo.mjs");
  const { writeDoc } = await import("./coding-db/docs.repo.mjs");
  const now = new Date().toISOString();
  saveApiFeatures(root, finalApis);
  writeDoc(root, "fileApiMap", { files: buildFileApiMap(finalApis), updatedAt: now });
  const json = JSON.stringify(finalApis, null, 2);
  if (paaw) await paaw.writeFile("api-map.json", json);
  else writeFileSync(join(root, ".paaw", "api-map.json"), json);
  return finalApis;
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
  const cfg = { ...API_MAP_BATCH_DEFAULTS, ..._envCfg() };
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
  // queue 可成長：某批 timeout 自動切成兩批時會把新批 push 進來（見 catch）
  const queue = state.batches.filter(target);
  const total = state.batches.length;
  onProgress(`API Map 分批：共 ${total} 批，本次跑 ${queue.length} 批（每批 ${Math.round(cfg.maxRoutesPerBatch)} routes / ${Math.round(cfg.maxCharsPerBatch)} chars 上限 · timeout ${Math.round(cfg.timeoutMs / 60000)} 分 · 逾時自切${cfg.autoSplit ? "開" : "關"}）`);
  log("api-map", `[batch] plan=${total} batches（${state.meta.routeBatches} route + ${state.meta.miscBatches} misc, ${state.meta.routeCount} routes）run=${queue.length} mode=${effRunMode} split=${cfg.autoSplit ? cfg.maxSplitDepth : "off"}${rebuilt ? " (rebuilt)" : ""}`);

  let doneCount = state.batches.filter(b => b.status === "done").length;
  let splitCount = 0;
  for (let qi = 0; qi < queue.length; qi++) {
    const b = queue[qi];
    b.status = "running"; b.error = null;
    state.updatedAt = new Date().toISOString();
    _writeApiMapBatchState(root, state);
    onProgress(`API Map 分批 ${b.index + 1}/${queue.length}（${b.files.length} 檔 · ${b.routes.length} routes）LLM 生成中...`);
    const _t0 = Date.now();
    try {
      const batchPrompt = [
        promptTemplate,
        `\n\n--- PROJECT CONTEXT ---\n${projectContext || ""}`,
        sharedContextText ? `\n${sharedContextText}` : "",
        `\n\n--- SOURCE ANALYSIS (Tree-sitter) — 本批檔案（Batch ${b.index + 1}/${queue.length}）---\n${b.text}`,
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
      onProgress(`API Map 分批 ${b.index + 1}/${queue.length} ✅（${b.entries} entries · ${Math.round((Date.now() - _t0) / 1000)}s）`);
    } catch (err) {
      const errMsg = String(err?.message || err);
      const depth = Number(b.splitDepth) || 0;
      // ── 自動切批（2026-12-11）：timeout / 504 / 輸出被截断 → 對半切成兩批重跑（不動既有批 id）
      const canSplit = !!cfg.autoSplit && depth < (Number(cfg.maxSplitDepth) || 0) && _SPLIT_WORTHY.test(errMsg);
      const halves = canSplit ? _splitBatchText(b.text) : null;
      if (halves) {
        const h1 = _halfMeta(halves[0].lines), h2 = _halfMeta(halves[1].lines);
        const slot = _nextBatchSlot(state);
        const nb = {
          kind: b.kind, files: h2.files, routes: h2.routes, text: h2.text,
          id: slot.id, index: slot.index, status: "pending", error: null, entries: 0, savedAt: null,
          splitDepth: depth + 1, splitFrom: b.id,
        };
        b.text = h1.text; b.files = h1.files; b.routes = h1.routes;
        b.status = "pending"; b.error = null; b.splitDepth = depth + 1;
        state.batches.push(nb);
        queue.push(nb);
        splitCount++;
        state.updatedAt = new Date().toISOString();
        _writeApiMapBatchState(root, state);
        log("api-map", `[batch] ${b.id} ${errMsg.slice(0, 80)} → ✂️ 切成 ${b.id}(${b.routes.length || b.files.length}) + ${nb.id}(${nb.routes.length || nb.files.length}) 重跑第 ${depth + 1} 層`);
        onProgress(`✂️ 批次 ${b.index + 1} 失敗（${errMsg.slice(0, 60)}）→ 自動對半切成兩批重跑（第 ${depth + 1} 層）`);
        qi--; // 同一位置重跑（已縮小）
        continue;
      }
      b.status = "error"; b.error = errMsg;
      log("api-map", `[batch] ${b.id} failed: ${b.error}`);
      onProgress(`API Map 分批 ${b.index + 1}/${queue.length} ❌ ${b.error}${canSplit ? "（已到最小單位，切不動）" : ""}`);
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
  state.splitCount = splitCount;
  state.updatedAt = new Date().toISOString();
  _writeApiMapBatchState(root, state);
  const failed = state.batches.filter(b => b.status === "error").map(b => b.index);
  const totalNow = state.batches.length;
  log("api-map", `[batch] merged ${clean.length} entries（${doneCount}/${totalNow} 批 done${splitCount ? `，自動切批 ${splitCount} 次` : ""}${failed.length ? `，失敗批：${failed.join(", ")}` : ""}）`);
  onProgress(`API Map 合併完成：${clean.length} entries（${doneCount}/${totalNow} 批${splitCount ? ` · 自動切批 ${splitCount} 次` : ""}）${failed.length ? ` — ${failed.length} 批失敗可只重跑` : ""}`);
  return { state, clean, failed };
}
