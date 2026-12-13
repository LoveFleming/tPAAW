/**
 * RU (Release Unit) resolver + model pricing utilities.
 *
 * 核心概念：RU = Coding app 匯入的那個專案，跟 PAAW 內部的 product tracker 無關。
 *
 * RU name 解析優先序：
 *   1. Coding app 匯入的專案（recent-projects.json）— 路徑比對，最長前綴贏
 *      匯入時的名稱就是 RU 名，不 cross-ref data/projects/
 *   2. 專案自身 metadata — package.json name 欄位
 *   3. .paaw 內的 cu-status.json 或其他 project-level 設定
 *   4. Folder basename（最後手段）
 *   5. PAAW 自身偵測（cwd 落在 PAAW_ROOT 內 → "PAAW"）
 *
 * data/projects/*.json 是 PAAW 產品開發 roadmap，不參與 RU 解析。
 * providers.json pricing 仍由此模組提供（與 RU 解析無關）。
 */
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DATA_HOME } from "../data-home.mjs";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
// lib → src → server → packages → PAAW root（4 層）
const PAAW_ROOT = join(__dirname, "..", "..", "..", "..");
const RECENT_FILE = join(DATA_HOME, "config", "recent-projects.json");
const PROVIDERS_FILE = join(DATA_HOME, "config", "providers.json");

// ── Caches ──
let _recentCache = null;
let _recentCacheAt = 0;
let _pricingCache = null;
let _pricingCacheAt = 0;
const CACHE_TTL_MS = 30_000;

// ── Recent projects loader ──
function _loadRecentProjects() {
  const now = Date.now();
  if (_recentCache && now - _recentCacheAt < CACHE_TTL_MS) return _recentCache;
  let list = [];
  try {
    list = JSON.parse(readFileSync(RECENT_FILE, "utf-8"));
  } catch {}
  _recentCache = Array.isArray(list) ? list.filter(r => r && typeof r.path === "string" && r.path) : [];
  _recentCacheAt = now;
  return _recentCache;
}

// ── Path normalize ──
function _normPath(p) {
  return String(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

// ── Package.json name reader ──
function _readPackageJsonName(dirPath) {
  try {
    const pkg = JSON.parse(readFileSync(join(dirPath, "package.json"), "utf-8"));
    return pkg.name || null;
  } catch {
    return null;
  }
}

// ── Pricing loader（與 RU 解析無關，保留給 token 成本計算）──
function _loadPricing() {
  const now = Date.now();
  if (_pricingCache && now - _pricingCacheAt < CACHE_TTL_MS) return _pricingCache;
  const map = new Map(); // key: model id (lowercase) → { input, cached, output } USD per 1M tokens
  try {
    const cfg = JSON.parse(readFileSync(PROVIDERS_FILE, "utf-8"));
    for (const prov of Object.values(cfg.providers || {})) {
      for (const m of prov.models || []) {
        if (!m.pricing) continue;
        const price = {
          input: Number(m.pricing.inputPerMillion ?? m.pricing.input ?? 0) || 0,
          output: Number(m.pricing.outputPerMillion ?? m.pricing.output ?? 0) || 0,
          // 2026-12-13：cache read 價格（Z.ai 官方 5.1: input 1.4 / cached 0.26 / output 4.4）。
          // 沒設 cached 就退回 input（寧可高估，不可低估）。
          cached: Number(m.pricing.cachedInputPerMillion ?? m.pricing.cachedInput ?? m.pricing.cached ?? m.pricing.inputPerMillion ?? m.pricing.input ?? 0) || 0,
        };
        map.set(String(m.id).toLowerCase(), price);
        const short = String(m.id).split("/").pop().toLowerCase();
        if (!map.has(short)) map.set(short, price);
      }
    }
  } catch {}
  _pricingCache = map;
  _pricingCacheAt = now;
  return map;
}

/**
 * Resolve RU (Release Unit) name from a working directory path.
 *
 * RU = Coding app 匯入的那個專案。用專案 root 的 folder name 當 RU 名。
 * 不用 recent-projects.json name、不用 package.json name — 這兩個會抓錯。
 *
 * Match priority:
 *   1. Coding app 匯入專案（recent-projects.json）— 路徑比對，取 folder basename
 *   2. PAAW 自身偵測（cwd 落在 PAAW_ROOT 內 → "PAAW"）
 *   3. Folder basename（最後手段）
 *   4. 空白 → "-"
 *
 * @param {string} cwd
 * @returns {string} project name (never null — blank → "-")
 */
export function resolveRuName(cwd) {
  if (!cwd) return "-";
  const norm = _normPath(cwd);

  // ── 1. Coding app 匯入專案：路徑比對（最長前綴贏）→ 取 folder basename ──
  const recent = _loadRecentProjects();
  let best = null; // { rp }
  for (const r of recent) {
    const rp = _normPath(r.path);
    if (!rp) continue;
    if (norm === rp || norm.startsWith(rp + "/")) {
      if (!best || rp.length > best.rp.length) best = { rp };
    }
  }
  if (best) {
    const base = best.rp.split("/").filter(Boolean).pop() || "";
    if (base) return base;
  }

  // ── 2. PAAW 自身偵測（在 basename 之前 — 避免 PAAW 內的子目錄誤判）──
  const paawRoot = _normPath(process.env.PAAW_ROOT || PAAW_ROOT);
  if (paawRoot && (norm === paawRoot || norm.startsWith(paawRoot + "/"))) {
    return "PAAW";
  }

  // ── 3. Folder basename ──
  const segments = norm.split("/").filter(Boolean);
  const basename = segments[segments.length - 1] || "";
  if (basename) return basename;

  return "-";
}

/**
 * Get pricing (USD per 1M tokens) for a model id.
 * @param {string} modelId e.g. "z-ai/glm-5.1" or "glm-5.1"
 * @returns {{input:number, cached:number, output:number}|null}
 */
export function getModelPricing(modelId) {
  if (!modelId) return null;
  const map = _loadPricing();
  return map.get(String(modelId).toLowerCase()) || null;
}

/**
 * Calculate cost in USD from an OpenAI-style usage object.
 * @param {{prompt_tokens?:number, completion_tokens?:number}|null} usage
 * @param {{input:number, cached?:number, output:number}} pricing
 * @returns {number} cost USD (0 if unknown pricing)
 */
export function calcCostUsd(usage, pricing) {
  if (!usage || !pricing) return 0;
  // 兩種 key 都吃（2026-10-08 修）：cost.mjs/es-shipper 傳 {prompt, completion}，
  // LLM 原始 usage 是 {prompt_tokens, completion_tokens} — 之前只讀後者，估算路徑永遠 $0
  const inTok = usage.prompt_tokens ?? usage.prompt ?? 0;
  const outTok = usage.completion_tokens ?? usage.completion ?? 0;
  // 2026-12-13：cache read 不能再用 input 全價算（GLM 5.1 cached 0.26 vs input 1.4）。
  // 接受三種 cached 位置：usage.cached_tokens（_aggregateUsage 正規化）、
  // usage.prompt_tokens_details.cached_tokens（原始 OpenAI/Z.ai）、usage.cached。
  const cachedTok = usage.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.cached ?? 0;
  const uncachedTok = Math.max(0, inTok - cachedTok);
  const cachedPrice = pricing.cached ?? pricing.input;
  return (uncachedTok / 1_000_000) * pricing.input
    + (cachedTok / 1_000_000) * cachedPrice
    + (outTok / 1_000_000) * pricing.output;
}

/**
 * Cost for a single LLM step: model + usage → USD.
 *
 * 2026-12-13：優先採 provider 回傳的 usage.cost（OpenRouter 等會回實際計費金額，
 * 已含 cache read 折扣）。之前的報表只用 providers.json 牌價估算，快取命中率高時
 * 會高估 3-5 倍（實測：今日實際 $0.73、牌價估算 $2.91）。
 * 沒有 usage.cost 的 provider 才退回牌價估算。
 */
export function stepCostUsd(model, usage) {
  if (!usage) return 0;
  if (typeof usage.cost === "number" && Number.isFinite(usage.cost)) return usage.cost;
  return calcCostUsd(usage, getModelPricing(model));
}
