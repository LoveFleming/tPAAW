/**
 * api-tests-link.mjs — API map 重跑後「測試連結」修復（2026-12-14 Fleming）
 *
 * 病例：Fleming 重跑 API Map 後，Release Manager 證據矩陣的 unit test 全部 ✗。
 * 根因：CU api-map 的 LLM 輸出 schema 是 `"tests": []`（prompt 沒有要求填測試），
 *       而 `saveApiFeatures()` 是「全量替換」→ 重跑一次就把所有 API 的 tests 清空。
 *       測試事實其實一直在 `.paaw/code-intelligence/test-code-map.json`（tree-sitter 掃的）。
 *
 * 對策（事實靠程式，不靠 LLM）：
 *   1. 落庫前用 test-code-map 把「測試檔 → 生產檔」join 回每個 API 的 tests（只補不覆蓋）
 *   2. apiId 以 entry 為 key 沿用舊 id — 重跑不再換號（RR / review board / task 參照不會斷）
 */
import { readFileSync } from "fs";
import { join } from "path";

const _norm = (p) => String(p || "").replace(/\\/g, "/").replace(/^\.\//, "").trim();

/** 讀 test-code-map.json（優先）或 test-intelligence.json → Map<productionFile, Set<testFile>> */
export function loadTestCodeIndex(root) {
  const candidates = ["test-code-map.json", "test-intelligence.json"];
  for (const name of candidates) {
    let raw;
    try { raw = JSON.parse(readFileSync(join(root, ".paaw", "code-intelligence", name), "utf-8")); } catch { continue; }
    const idx = new Map();
    const pairs = [];
    if (Array.isArray(raw?.mappings)) {
      for (const m of raw.mappings) pairs.push([m.productionFile, m.testFile]);
    } else if (Array.isArray(raw?.testToCode)) {
      for (const t of raw.testToCode) {
        for (const m of t.matches || []) pairs.push([m.file || m.path, t.testFile]);
      }
    }
    for (const [prod, test] of pairs) {
      const p = _norm(prod);
      const t = _norm(test);
      if (!p || !t) continue;
      if (!idx.has(p)) idx.set(p, new Set());
      idx.get(p).add(t);
    }
    if (idx.size > 0) return { index: idx, source: name };
  }
  return { index: new Map(), source: null };
}

/**
 * 把測試檔 join 回 API 的 tests（只補空 / 補缺，不刪不覆蓋既有值）。
 * @returns {{ apis: any[], linked: number, filled: number, source: string|null }}
 */
export function linkTestsToApis(root, apis) {
  const { index, source } = loadTestCodeIndex(root);
  const list = Array.isArray(apis) ? apis : [];
  let linked = 0;
  let filled = 0;
  const out = list.map((a) => {
    const prev = Array.isArray(a?.tests) ? a.tests.map(_norm).filter(Boolean) : [];
    const set = new Set(prev);
    for (const f of a?.codeFiles || []) {
      for (const t of index.get(_norm(f)) || []) set.add(t);
    }
    const tests = [...set].sort();
    if (tests.length) linked++;
    if (tests.length > prev.length) filled++;
    return { ...a, tests };
  });
  return { apis: out, linked, filled, source };
}

/**
 * apiId 沿用：以 entry 為 key 對回舊 id（重跑 api-map 不換號）。
 * 舊表不存在 / 表空 / 讀取失敗 → 原樣回傳。
 */
export async function preserveApiIds(root, apis) {
  const list = Array.isArray(apis) ? apis : [];
  let rows = [];
  try {
    const { openCodingDb } = await import("./coding-db/connection.mjs");
    const db = openCodingDb(root);
    rows = db.prepare("SELECT id, entry FROM api_features").all();
  } catch { return { apis: list, reused: 0 }; }
  const byEntry = new Map(rows.map((r) => [String(r.entry), String(r.id)]));
  const used = new Set();
  let reused = 0;
  const out = list.map((a) => {
    const old = byEntry.get(String(a?.entry));
    if (old && !used.has(old)) { used.add(old); reused++; return { ...a, id: old }; }
    return a;
  });
  return { apis: out, reused };
}

/** 落庫前統一處理：沿用舊 id + 補測試連結 */
export async function prepareApiFeaturesForSave(root, apis) {
  const preserved = await preserveApiIds(root, apis);
  const linked = linkTestsToApis(root, preserved.apis);
  return { apis: linked.apis, reusedIds: preserved.reused, linked: linked.linked, filled: linked.filled, testSource: linked.source };
}

/**
 * 即時修復既有資料：不重跑 LLM，直接把 test-code-map 的測試 join 回 coding.db。
 * 用在「已經重跑 api-map、tests 被洗成空」的專案。
 * @returns {{ ok: boolean, apis: number, withTests: number, filled: number, source: string|null }}
 */
export async function relinkApiTests(root) {
  const { readApiFeatures } = await import("./coding-db/reads.mjs");
  const { saveApiFeatures, buildFileApiMap } = await import("./coding-db/api-features.repo.mjs");
  const { writeDoc } = await import("./coding-db/docs.repo.mjs");
  const apis = readApiFeatures(root);
  if (!apis.length) return { ok: false, apis: 0, withTests: 0, filled: 0, source: null };
  const r = linkTestsToApis(root, apis);
  saveApiFeatures(root, r.apis);
  writeDoc(root, "fileApiMap", { files: buildFileApiMap(r.apis), updatedAt: new Date().toISOString() });
  return {
    ok: true,
    apis: r.apis.length,
    withTests: r.apis.filter((a) => (a.tests || []).length > 0).length,
    filled: r.filled,
    source: r.source,
  };
}
