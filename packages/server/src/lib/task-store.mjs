/**
 * task-store.mjs — task 儲存唯一入口（2026-11-29 Phase B：db-first，Fleming 定調）
 *
 * 演進：
 *   v1（同日早）：TASKS.json 檔案加鎖+備份 —— 止血覆寫事故
 *   v2（本版）：SQLite coding.db task/task_detail 為唯一真相（transaction + 單調編號），
 *               TASKS.json 降級為「deprecated 相容 export」：
 *               每次寫入後自動原子重導出，供尚未搬遷的 ~30 處讀檔 legacy 程式使用。
 *               ⚠️ 讀取端全數改讀 db 後（下一波），export 與本檔案引用將直接刪除。
 *
 * 介面（不變，呼叫端無感）：
 *   withTaskFileLock / mutateTasks / writeTasksSafe / readTasksStrict /
 *   nextTaskId / tasksFilePath
 *
 * 首次存取自動遷移：db 無 task 且 TASKS.json 存在 → 整檔 import 進 db（一次）。
 */

import { readFile, writeFile, mkdir, copyFile, rename } from "fs/promises";
import { existsSync } from "fs";
import { join } from "path";

const LOCKS = new Map(); // projectPath -> Promise chain（async mutex）

/** 序列化同專案的 task 讀改寫。 */
export function withTaskFileLock(projectPath, fn) {
  const prev = LOCKS.get(projectPath) || Promise.resolve();
  const run = prev.then(() => fn(), undefined); // 錯誤不阻斷後續排隊者
  LOCKS.set(projectPath, run.then(() => {}, () => {})); // 尾巴必吞錯，避免 unhandled rejection
  return run;
}

export function tasksFilePath(projectPath) {
  return join(projectPath, ".paaw", "tasks", "TASKS.json");
}

// ── db 存取（lazy import 避免載入順序問題）──

async function _dbMod() {
  return import("./coding-db/index.mjs"); // saveTasks, readTasks, openCodingDb
}

const MIGRATED = new Set(); // process 內已遷移的 projectPath

/** 首次存取：db 空 + 檔案有 → 整檔 import 進 db（標記 kv，僅一次） */
async function _ensureMigrated(projectPath) {
  if (MIGRATED.has(projectPath)) return;
  const { readTasks, openCodingDb } = await _dbMod();
  const tasksFile = tasksFilePath(projectPath);
  let filePayload = null;
  if (existsSync(tasksFile)) {
    try { filePayload = JSON.parse(await readFile(tasksFile, "utf-8")); } catch { /* 壞檔視為無 */ }
  }
  const db = openCodingDb(projectPath);
  const ru = _ru(projectPath);
  const kv = db.prepare("SELECT value FROM kv WHERE key=?").get("tasks_db_first");
  const already = kv ? JSON.parse(kv.value) : null;
  const dbCount = db.prepare("SELECT COUNT(*) c FROM task WHERE ru=?").get(ru).c;
  if (dbCount === 0 && filePayload && Array.isArray(filePayload.tasks) && filePayload.tasks.length) {
    const { saveTasks } = await _dbMod();
    saveTasks(projectPath, filePayload, ru); // 檔案 → db 一次性搬入
  }
  db.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?,?,?)")
    .run("tasks_db_first", JSON.stringify({ migratedAt: new Date().toISOString() }), new Date().toISOString());
  MIGRATED.add(projectPath);
}

function _ru(projectPath) {
  return String(projectPath).replace(/\\/g, "/").split("/").pop() || "default";
}

/**
 * db 讀取（Phase B 真相）。回傳 { tasks, raw }；raw = { tasks, loopMode } wrapper 形狀。
 * readTasks 回 null（無資料）時 → 空。
 */
async function _readFromDb(projectPath) {
  await _ensureMigrated(projectPath);
  const { readTasks } = await _dbMod();
  const d = readTasks(projectPath);
  if (!d) return { tasks: [], raw: { tasks: [] } };
  return { tasks: d.tasks, raw: { tasks: d.tasks, loopMode: d.loopMode } };
}

// ── deprecated 相容 export（檔案）。讀取端全數搬遷後刪除本節 ──

const KEEP_BACKUPS = 10;

async function _backupExport(tasksFile) {
  if (!existsSync(tasksFile)) return;
  const dir = join(tasksFile, "..");
  try {
    await copyFile(tasksFile, join(dir, "TASKS.json.bak"));
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    await copyFile(tasksFile, join(dir, `TASKS.json.bak-${ts}`));
    const { readdir } = await import("fs/promises");
    const baks = (await readdir(dir)).filter(f => /^TASKS\.json\.bak-/.test(f)).sort();
    for (const old of baks.slice(0, Math.max(0, baks.length - KEEP_BACKUPS))) {
      await rename(join(dir, old), join(dir, "_trash-" + old)).catch(() => {});
    }
  } catch { /* 備份失敗不擋寫入 */ }
}

/** db 寫入後重導出 TASKS.json（原子寫）。best-effort — 失敗不影響 db 真相。 */
async function _writeExport(projectPath, payload) {
  try {
    const tasksFile = tasksFilePath(projectPath);
    const tasksDir = join(projectPath, ".paaw", "tasks");
    await _backupExport(tasksFile);
    if (!existsSync(tasksDir)) await mkdir(tasksDir, { recursive: true });
    const tmp = tasksFile + ".tmp-" + process.pid;
    await writeFile(tmp, JSON.stringify(payload, null, 2), "utf-8");
    await rename(tmp, tasksFile);
  } catch { /* export 失敗安靜跳過：db 才是真相 */ }
}

// ── 對外 API ──

/**
 * 讀取（db-first）。注意：Phase B 起這裡讀 db，不讀檔案。
 * 壞檔保護移到遷移階段（壞檔視為無，不會被無聲覆寫 —— export 每次都是全量原子重寫）。
 */
export async function readTasksStrict(projectPath) {
  return _readFromDb(projectPath);
}

/**
 * 鎖內讀改寫（db transaction + export 重導出）。
 * mutate(tasks, raw) 可為 async；就地改或回傳新陣列。
 */
export async function mutateTasks(projectPath, mutate) {
  return withTaskFileLock(projectPath, async () => {
    const { tasks, raw } = await _readFromDb(projectPath);
    const mutated = await mutate(tasks, raw);
    const finalTasks = Array.isArray(mutated) ? mutated : tasks;
    const payload = { tasks: finalTasks, updatedAt: new Date().toISOString() };
    if (raw?.loopMode) payload.loopMode = raw.loopMode;
    const { saveTasks } = await _dbMod();
    saveTasks(projectPath, payload, _ru(projectPath)); // transaction 內 replace 全量
    await _writeExport(projectPath, payload);
    return finalTasks;
  });
}

/** 直接整檔落盤（db-first + export）。呼叫端已持有最新 tasks 陣列時用這個。 */
export async function writeTasksSafe(projectPath, tasks, config) {
  const payload = { tasks, updatedAt: new Date().toISOString() };
  if (config?.loopMode) payload.loopMode = config.loopMode;
  return withTaskFileLock(projectPath, async () => {
    const { saveTasks } = await _dbMod();
    saveTasks(projectPath, payload, _ru(projectPath));
    await _writeExport(projectPath, payload);
  });
}

/**
 * 編號計算（集中一處）：現有最大 TASK-xxx 編號 + 1。
 * （Phase B：在鎖內從 db 現況計算，天然不撞號）
 */
export function nextTaskId(tasks) {
  const nums = (tasks || []).map(t => parseInt(String(t?.id || "").replace(/^TASK-/, ""), 10) || 0);
  return `TASK-${String((nums.length ? Math.max(...nums) : 0) + 1).padStart(3, "0")}`;
}
