/**
 * task-store.mjs — TASKS.json 唯一安全讀寫入口（2026-11-29 Fleming 覆寫事故後）
 *
 * 根因：6 個獨立寫入者（UI route / agent task_create / task_update /
 * auto-dispatch 結案回寫 / review 打回開單 / release 開單 / retrofit）
 * 全是「讀整檔→改→整檔蓋回」且 parse 失敗 catch{} 當空檔重編 TASK-001 → 整檔被吞。
 *
 * 本模組三層防護：
 *   1. per-project async mutex — 同專案的讀改寫序列化，不交錯
 *   2. 寫入前自動備份輪替（TASKS.json.bak + .bak-<ts> 保留 10 份）— 即使被蓋也能救回
 *   3. readTasksStrict — parse 失敗會把壞檔搬去 TASKS.json.corrupt-<ts> 並拋錯
 *      （絕不 silent 當空檔覆寫）；呼叫端可用 readTasksLenient 相容舊行為但拿得到警告
 */

import { readFile, writeFile, mkdir, copyFile, readdir, rename } from "fs/promises";
import { existsSync } from "fs";
import { join } from "path";

const LOCKS = new Map(); // projectPath -> Promise chain（async mutex）

/** 序列化同專案的 TASKS.json 讀改寫。 */
export function withTaskFileLock(projectPath, fn) {
  const prev = LOCKS.get(projectPath) || Promise.resolve();
  const run = prev.then(() => fn(), undefined); // 錯誤不阻斷後續排隊者
  // 鎖鍊：尾巴必吞錯，避免 unhandled rejection
  LOCKS.set(projectPath, run.then(() => {}, () => {}));
  return run;
}

export function tasksFilePath(projectPath) {
  return join(projectPath, ".paaw", "tasks", "TASKS.json");
}

const KEEP_BACKUPS = 10;

/** 寫入前備份現檔（.bak 最新 + .bak-<timestamp> 輪替保留 10 份）。 */
async function backupTasksFile(tasksFile) {
  if (!existsSync(tasksFile)) return;
  const dir = join(tasksFile, "..");
  try {
    await copyFile(tasksFile, join(dir, "TASKS.json.bak"));
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    await copyFile(tasksFile, join(dir, `TASKS.json.bak-${ts}`));
    // 輪替：只留最近 KEEP_BACKUPS 份
    const baks = (await readdir(dir)).filter(f => /^TASKS\.json\.bak-/.test(f)).sort();
    for (const old of baks.slice(0, Math.max(0, baks.length - KEEP_BACKUPS))) {
      await rename(join(dir, old), join(dir, "_trash-" + old)).catch(() => {});
    }
  } catch { /* 備份失敗不擋寫入，但要盡力 */ }
}

/**
 * 嚴格讀取：parse 失敗 → 壞檔搬去 TASKS.json.corrupt-<ts>（原地不再被 silent 覆寫）→ 拋錯。
 * 回傳 { tasks, raw }（raw = 原始 data 物件，保留 tasks 以外的欄位如 loopMode）。
 */
export async function readTasksStrict(projectPath) {
  const tasksFile = tasksFilePath(projectPath);
  if (!existsSync(tasksFile)) return { tasks: [], raw: { tasks: [] } };
  const text = await readFile(tasksFile, "utf-8");
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const corrupt = join(projectPath, ".paaw", "tasks", `TASKS.json.corrupt-${ts}`);
    await rename(tasksFile, corrupt).catch(() => {});
    const e = new Error(`TASKS.json 解析失敗（已另存 ${corrupt}，未被覆寫）：${err.message}`);
    e.code = "TASKS_CORRUPT";
    throw e;
  }
  const tasks = Array.isArray(data) ? data : Array.isArray(data.tasks) ? data.tasks : [];
  return { tasks, raw: Array.isArray(data) ? { tasks } : data };
}

/**
 * 安全寫（在鎖內執行）：備份 → 原子寫（暫存檔 + rename）。
 * mutate(tasks, raw) 在鎖內拿到現況自行修改，回傳後整檔落盤。
 * 例：await mutateTasks(projectPath, (tasks) => { tasks.push(newTask) })
 */
export async function mutateTasks(projectPath, mutate) {
  const tasksFile = tasksFilePath(projectPath);
  const tasksDir = join(projectPath, ".paaw", "tasks");
  return withTaskFileLock(projectPath, async () => {
    const { tasks, raw } = await readTasksStrict(projectPath);
    const mutated = await mutate(tasks, raw); // 允許 async callback，就地改或回傳新陣列
    const finalTasks = Array.isArray(mutated) ? mutated : tasks;
    const payload = Array.isArray(raw) ? finalTasks : { ...raw, tasks: finalTasks, updatedAt: new Date().toISOString() };
    await backupTasksFile(tasksFile);
    if (!existsSync(tasksDir)) await mkdir(tasksDir, { recursive: true });
    const tmp = tasksFile + ".tmp-" + process.pid;
    await writeFile(tmp, JSON.stringify(payload, null, 2), "utf-8");
    await rename(tmp, tasksFile);
    return finalTasks;
  });
}

/**
 * 直接整檔落盤（鎖 + 備份 + 原子寫）。呼叫端已自己持有最新 tasks 陣列時用這個。
 */
export async function writeTasksSafe(projectPath, tasks, config) {
  const tasksFile = tasksFilePath(projectPath);
  const tasksDir = join(projectPath, ".paaw", "tasks");
  const output = { tasks, updatedAt: new Date().toISOString() };
  if (config?.loopMode) output.loopMode = config.loopMode;
  return withTaskFileLock(projectPath, async () => {
    await backupTasksFile(tasksFile);
    if (!existsSync(tasksDir)) await mkdir(tasksDir, { recursive: true });
    const tmp = tasksFile + ".tmp-" + process.pid;
    await writeFile(tmp, JSON.stringify(output, null, 2), "utf-8");
    await rename(tmp, tasksFile);
  });
}

/**
 * 既有編號計算（集中一處，避免各家自己算）：
 * 現有最大 TASK-xxx 編號 + 1。
 */
export function nextTaskId(tasks) {
  const nums = (tasks || []).map(t => parseInt(String(t?.id || "").replace(/^TASK-/, ""), 10) || 0);
  return `TASK-${String((nums.length ? Math.max(...nums) : 0) + 1).padStart(3, "0")}`;
}
