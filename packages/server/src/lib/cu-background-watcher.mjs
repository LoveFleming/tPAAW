/**
 * cu-background-watcher.mjs — CU 每日定時全量（2026-12-01 Fleming 改版）
 *
 * 舊版（2026-11-21）：每 4h 巡检所有 RU 自呼 cu-status → stale 就自动重跑。
 * Fleming 2026-12-01 回饋：「整天一直跑不是我要的」→ 改制：
 *
 * - 🌙 每日一次「定時全量」：時間可由 UI 設定（預設 00:00），內容 = 對所有已 import
 *   專案跑 `ai-initial?force=1` 全量重跑（等同 CU 視窗「🔄 全量重跑」按鈕）；
 *   從沒跑過 CU 的 RU 跑首次 ai-initial（非 force）。
 * - 🚀 增量（delta）只由「import 專案」或「重新進入 PAAW 開專案」觸發
 *   （cu-status?auto=1 — route 端 gating，見 coding.mjs）。
 * - 設定檔：`data/config/cu-schedule.json` = { "enabled": true, "time": "00:00" }
 *   UI 透過 /api/coding-project/cu-schedule 讀寫，改完即時 re-arm。
 *
 * 安全設計：
 * - timer unref() — 不阻擋 process 正常退出
 * - 逐專案 sequential + 失敗續跑 — 一個壞不掉整輪
 * - 排程時間改了即時生效（rearmCuWatcher 由 API 呼叫）
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { join, dirname } from "path";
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

/** 每日一輪：全部 RU 全量重跑（force）＋ 從沒跑過的跑首次 ＋ 文件自動保鮮 */
async function _runDailyFullSweep() {
  if (_running) return;
  _running = true;
  try {
    const roots = _collectProjectRoots();
    if (roots.length === 0) return;
    console.log(`${WATCH_TAG} 🌙 每日定時全量開始 — ${roots.length} 個 RU（force=1 全量重跑）`);
    const maxDocUpdates = parseInt(process.env.DOC_AUTO_MAX_PER_SWEEP || "", 10) || 2;
    let docUpdates = 0;
    for (const root of roots) {
      const neverRan = !existsSync(join(root, ".paaw", "cu-status.json"));
      try {
        if (neverRan) {
          console.log(`${WATCH_TAG} 🧠 首次 CU：${root}`);
          await _runAiInitial(root, false);
          console.log(`${WATCH_TAG} 🧠 首次 CU 完成：${root}`);
        } else {
          console.log(`${WATCH_TAG} 🔄 全量重跑：${root}`);
          await _runAiInitial(root, true);
          console.log(`${WATCH_TAG} 🔄 全量重跑完成：${root}`);
        }
      } catch (e) { console.warn(`${WATCH_TAG} CU 失敗 (${root}):`, e.message); }
      // 文件自動保鮮（DFO 跟著 code 走；spec 預設 7 天一次）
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
    console.log(`${WATCH_TAG} 🌙 每日定時全量結束`);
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
