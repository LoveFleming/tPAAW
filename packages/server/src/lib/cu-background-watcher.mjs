/**
 * cu-background-watcher.mjs — CU 每日定時全量（2026-12-01 Fleming 改版）
 *
 * 舊版（2026-11-21）：每 4h 巡检所有 RU 自呼 cu-status → stale 就自动重跑。
 * Fleming 2026-12-01 回饋：「整天一直跑不是我要的」→ 改制：
 *
 * - 🌙 每日一次「定時全量」：時間可由 UI 設定（預設 00:00），內容 = 對所有已 import
 *   專案跑 `ai-initial?force=1` 全量重跑（等同 CU 視窗「🔄 全量重跑」按鈕）；
 *   從沒跑過 CU 的 RU 跑首次 ai-initial（非 force）。
 * - 2026-12-10 Fleming：**只跑有新 commit 但還沒重掃的 RU** — 上次掃描後 HEAD 沒變就跳過，
 *   不然每天全量重跑白燒 token。判斷依據 `.paaw/cu-scan.json`（每次掃描記錄起始 HEAD + 結果）；
 *   上次跑出錯誤（ok:false）仍會重試，避免一次失敗就永遠不掃。
 *   覆寫用環境變數 `CU_SCHEDULE_RUN_UNCHANGED=1`（忽略 commit 一律全量）。
 *   非 git 專案 fallback：比對檔案樹最大 mtime 與上次掃描時間。
 * - 🤖 增量（delta）一律不自動觸發（2026-12-02 Fleming：連 import/開專案也不要）
 *   — CU 只跑每日定時全量 + 手動按鈕。
 * - 設定檔：`data/config/cu-schedule.json` = { "enabled": true, "time": "00:00" }
 *   UI 透過 /api/coding-project/cu-schedule 讀寫，改完即時 re-arm。
 *
 * 安全設計：
 * - timer unref() — 不阻擋 process 正常退出
 * - 逐專案 sequential + 失敗續跑 — 一個壞不掉整輪
 * - 排程時間改了即時生效（rearmCuWatcher 由 API 呼叫）
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync } from "fs";
import { join, dirname } from "path";
import { execFileSync } from "child_process";
import { DATA_HOME, REPO_ROOT } from "../data-home.mjs";
import { PORT } from "../routes/shared.mjs";

const DEFAULT_TIME = "00:00"; // 每日 00:00（Fleming 2026-12-01 指定晚上 12 點）
const PER_PROJECT_GAP_MS = 5_000; // 專案間隔 5 秒，避免瞬間連發
const WATCH_TAG = "[cu-watch]";

const SCHEDULE_FILE = join(DATA_HOME, "config", "cu-schedule.json");

let _running = false;
let _scheduleTimer = null;

/** 讀取排程設定（不存在/壞檔 → 預設 enabled + 00:00） */
export function readCuSchedule() {
  try {
    const cfg = JSON.parse(readFileSync(SCHEDULE_FILE, "utf-8"));
    const time = typeof cfg.time === "string" && /^\d{1,2}:\d{2}$/.test(cfg.time) ? cfg.time : DEFAULT_TIME;
    return { enabled: cfg.enabled !== false, time };
  } catch {
    return { enabled: true, time: DEFAULT_TIME };
  }
}

/** 寫入排程設定（cu-schedule API 用） */
export function writeCuSchedule(cfg) {
  const next = { enabled: cfg.enabled !== false, time: /^\d{1,2}:\d{2}$/.test(String(cfg.time)) ? cfg.time : DEFAULT_TIME };
  mkdirSync(dirname(SCHEDULE_FILE), { recursive: true });
  writeFileSync(SCHEDULE_FILE, JSON.stringify(next, null, 2));
  return next;
}

/** 收集所有要跑的 project root（recent-projects.json + workspaces.json + PAAW_ROOT） */
function _collectProjectRoots() {
  const paths = new Set([REPO_ROOT]);
  const readList = (p, pick) => {
    try {
      const arr = JSON.parse(readFileSync(p, "utf-8"));
      if (Array.isArray(arr)) for (const item of arr) {
        const v = pick(item);
        if (typeof v === "string" && v) paths.add(v);
      }
    } catch {}
  };
  readList(join(DATA_HOME, "config", "recent-projects.json"), (r) => r?.path);
  readList(join(DATA_HOME, "workspaces.json"), (r) => r?.path ?? null);
  try {
    const ws = JSON.parse(readFileSync(join(DATA_HOME, "workspaces.json"), "utf-8"));
    if (Array.isArray(ws?.directories)) for (const d of ws.directories) if (typeof d === "string" && d) paths.add(d);
  } catch {}
  return [...paths].filter((p) => existsSync(p));
}

/** 自呼 ai-initial（force=1 全量 / 無 force = 首次）— 讀完整個 SSE 流才算完成 */
async function _runAiInitial(root, force) {
  const { Agent, fetch: uFetch } = await import("undici");
  const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
  let model = null;
  try { model = JSON.parse(readFileSync(join(root, ".paaw", "cu-model.json"), "utf-8"))?.model || null; } catch {}
  const r = await uFetch(
    `http://127.0.0.1:${PORT}/api/coding-project/ai-initial?path=${encodeURIComponent(root)}${force ? "&force=1" : ""}`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: model || undefined }), dispatcher },
  );
  if (r.body) { const rd = r.body.getReader(); while (true) { const { done } = await rd.read(); if (done) break; } }
  try {
    const { importCodingDb } = await import("./coding-db/import.mjs");
    importCodingDb(root);
  } catch {}
}

/** 目前 HEAD（非 git repo → null） */
function _gitHead(root) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root, timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
    }).toString().trim() || null;
  } catch { return null; }
}

const SCAN_STAMP_REL = join(".paaw", "cu-scan.json");

/** 上次掃描記錄（{ codeCommit, at, ok, errors, mode }） */
function _readScanStamp(root) {
  try { return JSON.parse(readFileSync(join(root, SCAN_STAMP_REL), "utf-8")); } catch { return null; }
}

function _writeScanStamp(root, data) {
  try {
    mkdirSync(join(root, ".paaw"), { recursive: true });
    writeFileSync(join(root, SCAN_STAMP_REL), JSON.stringify(data, null, 2));
  } catch (e) { console.warn(`${WATCH_TAG} 寫入 cu-scan.json 失敗 (${root}):`, e.message); }
}

/** cu-status.json 裡有 error 的步驟（判斷上次掃描是否真的成功） */
function _cuStepErrors(root) {
  try {
    const st = JSON.parse(readFileSync(join(root, ".paaw", "cu-status.json"), "utf-8"));
    return Object.entries(st?.steps || {}).filter(([, s]) => s?.status === "error").map(([k]) => k);
  } catch { return ["cu-status 讀取失敗"]; }
}

/** 非 git 專案的 fallback：檔案樹最大 mtime（不讀內容、不花 token） */
function _maxTreeMtime(root) {
  const SKIP = new Set([".git", "node_modules", ".paaw", "dist", "build", ".next", "coverage", ".cache", "vendor"]);
  let max = 0, seen = 0;
  const walk = (dir, depth) => {
    if (depth > 8 || seen > 20000) return;
    let ents = [];
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (SKIP.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) { walk(p, depth + 1); continue; }
      try {
        seen++;
        const m = statSync(p).mtimeMs;
        if (m > max) max = m;
      } catch {}
    }
  };
  walk(root, 0);
  return max;
}

/**
 * 這次是否真的需要重掃？
 * - git repo：HEAD 與上次掃描記錄不同 → 需要（stamp 不存在也算需要，升級後首輪跑一次）
 * - 非 git：檔案樹最大 mtime 晚於上次掃描時間 → 需要
 */
/**
 * 這次是否真的需要重掃？（純判斷，供測試）
 * - git repo：HEAD 與上次掃描記錄不同 → 需要（stamp 不存在也算需要，升級後首輪跑一次）
 * - 非 git：檔案樹最大 mtime 晚於上次掃描時間 → 需要
 */
export function shouldRescanByStamp({ head, stamp, treeMtime = 0 }) {
  if (head) return !stamp?.codeCommit || stamp.codeCommit !== head;
  const lastAt = stamp?.at ? Date.parse(stamp.at) : 0;
  if (!lastAt) return true;
  return treeMtime > lastAt;
}

function _hasCodeChanged(root, head, stamp) {
  return shouldRescanByStamp({ head, stamp, treeMtime: head ? 0 : _maxTreeMtime(root) });
}

/** 每日一輪：只跑「有新 commit 但還沒重掃」的 RU；沒變就跳過（2026-12-10 Fleming 省 token） */
async function _runDailyFullSweep() {
  if (_running) return;
  _running = true;
  try {
    const roots = _collectProjectRoots();
    if (roots.length === 0) return;
    const forceAll = process.env.CU_SCHEDULE_RUN_UNCHANGED === "1";
    console.log(`${WATCH_TAG} 🌙 每日定時全量開始 — ${roots.length} 個 RU（只跑有新 commit 的專案${forceAll ? "；⚠️ CU_SCHEDULE_RUN_UNCHANGED=1 忽略變更" : ""}）`);
    const maxDocUpdates = parseInt(process.env.DOC_AUTO_MAX_PER_SWEEP || "", 10) || 2;
    let docUpdates = 0;
    let skipped = 0, ran = 0;
    for (const root of roots) {
      const neverRan = !existsSync(join(root, ".paaw", "cu-status.json"));
      const head = _gitHead(root);
      const stamp = _readScanStamp(root);
      const changed = neverRan ? true : _hasCodeChanged(root, head, stamp);
      const retry = !neverRan && stamp && stamp.ok === false; // 上次掃描有錯 → 重試
      if (!neverRan && !forceAll && !changed && !retry) {
        skipped++;
        console.log(`${WATCH_TAG} ⏭️ 跳過（HEAD 未變，上次掃描 ${stamp?.at || "?"}）：${root}`);
        continue;
      }
      ran++;
      const headAtStart = head; // 掃描的是這個 commit；中途有人 commit 也不影響下輪判斷（下輪會再跑）
      try {
        if (neverRan) {
          console.log(`${WATCH_TAG} 🧠 首次 CU：${root}`);
          await _runAiInitial(root, false);
          console.log(`${WATCH_TAG} 🧠 首次 CU 完成：${root}`);
        } else {
          console.log(`${WATCH_TAG} 🔄 全量重跑（${retry ? "上次有錯誤重試" : "有新 commit"}）：${root}`);
          await _runAiInitial(root, true);
          console.log(`${WATCH_TAG} 🔄 全量重跑完成：${root}`);
        }
        const errs = _cuStepErrors(root);
        _writeScanStamp(root, {
          codeCommit: headAtStart, at: new Date().toISOString(),
          ok: errs.length === 0, errors: errs, mode: neverRan ? "initial" : "full",
        });
        if (errs.length) console.warn(`${WATCH_TAG} ⚠️ 完成但有步驟失敗（${errs.join(", ")}）— 下一輪會重試：${root}`);
      } catch (e) {
        console.warn(`${WATCH_TAG} CU 失敗 (${root}):`, e.message);
        _writeScanStamp(root, { codeCommit: headAtStart, at: new Date().toISOString(), ok: false, errors: [e.message], mode: neverRan ? "initial" : "full" });
      }
      // 文件自動保鮮（DFO 跟著 code 走；spec 預設 7 天一次）— 自己會比 codeCommit，沒變不會叫 LLM
      if (docUpdates < maxDocUpdates && !neverRan) {
        try {
          const { autoRefreshDocs } = await import("./doc-autorefresh.mjs");
          const r = await autoRefreshDocs(root);
          if (/^(updated|created)/.test(r.dfo) || /^updated/.test(r.spec)) {
            docUpdates++;
            console.log(`${WATCH_TAG} 📄 ${root}: dfo=${r.dfo} spec=${r.spec}（本輪第 ${docUpdates}/${maxDocUpdates} 個）`);
          }
        } catch (e) { console.warn(`${WATCH_TAG} 文件保鮮失敗 (${root}):`, e.message); }
      }
      await new Promise((ok) => setTimeout(ok, PER_PROJECT_GAP_MS));
    }
    console.log(`${WATCH_TAG} 🌙 每日定時全量結束 — 跑 ${ran}、跳過 ${skipped}（無新 commit）`);
  } finally {
    _running = false;
  }
}

/** 計算距離下次 HH:MM 的毫秒數 */
function _msUntil(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  const now = new Date();
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
  if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1); // 已過 → 明天
  return target.getTime() - now.getTime();
}

/** 排一次 timer（內部用；每次重排都重讀設定檔 → UI 改時間即時生效） */
function _arm() {
  if (_scheduleTimer) { clearTimeout(_scheduleTimer); _scheduleTimer = null; }
  const { enabled, time } = readCuSchedule();
  if (!enabled) {
    console.log(`${WATCH_TAG} ⏸️ 每日定時全量已停用（cu-schedule.json）`);
    return;
  }
  const delayMs = _msUntil(time);
  _scheduleTimer = setTimeout(() => {
    _runDailyFullSweep().catch((e) => console.warn(`${WATCH_TAG} sweep error:`, e.message));
    _arm(); // 跑完（或失敗）排明天
  }, delayMs);
  _scheduleTimer.unref();
  const at = new Date(Date.now() + delayMs).toLocaleString();
  console.log(`${WATCH_TAG} 🌙 每日定時全量已排程 — 每天 ${time}（下次：${at}，增量 delta 只在 import/開專案時觸發）`);
}

/** 啟動（paaw-server listen 後呼叫一次） */
export function startCuBackgroundWatcher() {
  _arm();
}

/** UI 改設定後即時重排（cu-schedule API 呼叫） */
export function rearmCuBackgroundWatcher() {
  _arm();
}
