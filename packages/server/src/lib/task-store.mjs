/**
 * task-store.mjs — task 儲存唯一入口（2026-11-29 Phase B 完成版：db-first，TASKS.json 已淘汰）
 *
 * 演進：
 *   v1（2026-11-29 早）：TASKS.json 檔案加鎖+備份 —— 止血覆寫事故
 *   v2（同日中）：db 為真相 + TASKS.json 當 deprecated export 相容鏡像
 *   v3（本版，Fleming 定調「直接淘汰」）：讀取端全數改讀 db（lib/task-source.mjs），
 *               TASKS.json 不再產生；首次存取遷移後刪除（見 task-source.ensureTasksDbFirst）。
 *
 * 介面：withTaskFileLock / mutateTasks / writeTasksSafe / readTasksStrict /
 *       nextTaskId / tasksFilePath（tasksFilePath 僅供清理/顯示用途）
 */

const LOCKS = new Map(); // projectPath -> Promise chain（async mutex）

/** 序列化同專案的 task 讀改寫。 */
export function withTaskFileLock(projectPath, fn) {
  const prev = LOCKS.get(projectPath) || Promise.resolve();
  const run = prev.then(() => fn(), undefined); // 錯誤不阻斷後續排隊者
  LOCKS.set(projectPath, run.then(() => {}, () => {})); // 尾巴必吞錯，避免 unhandled rejection
  return run;
}

import { join } from "path";
export function tasksFilePath(projectPath) {
  return join(projectPath, ".paaw", "tasks", "TASKS.json");
}

/** db 讀取（真相）。回傳 { tasks, raw }；raw = { tasks, loopMode } wrapper 形狀。 */
export async function readTasksStrict(projectPath) {
  const { getTasksPayload } = await import("./task-source.mjs");
  const payload = getTasksPayload(projectPath);
  return { tasks: payload.tasks, raw: payload };
}

/**
 * 鎖內讀改寫（db transaction）。mutate(tasks, raw) 可為 async；就地改或回傳新陣列。
 */
export async function mutateTasks(projectPath, mutate) {
  return withTaskFileLock(projectPath, async () => {
    const { tasks, raw } = await readTasksStrict(projectPath);
    const mutated = await mutate(tasks, raw);
    const finalTasks = Array.isArray(mutated) ? mutated : tasks;
    const payload = { tasks: finalTasks, updatedAt: new Date().toISOString() };
    if (raw?.loopMode) payload.loopMode = raw.loopMode;
    const { saveTasks } = await import("./coding-db/tasks.repo.mjs");
    const ru = String(projectPath).replace(/\\/g, "/").split("/").pop() || "default";
    saveTasks(projectPath, payload, ru); // transaction 內 replace 全量
    return finalTasks;
  });
}

/** 直接整檔落盤（db）。呼叫端已持有最新 tasks 陣列時用這個。 */
export async function writeTasksSafe(projectPath, tasks, config) {
  const payload = { tasks, updatedAt: new Date().toISOString() };
  if (config?.loopMode) payload.loopMode = config.loopMode;
  return withTaskFileLock(projectPath, async () => {
    const { saveTasks } = await import("./coding-db/tasks.repo.mjs");
    const ru = String(projectPath).replace(/\\/g, "/").split("/").pop() || "default";
    saveTasks(projectPath, payload, ru);
  });
}

/**
 * 編號計算（集中一處）：現有最大 TASK-xxx 編號 + 1（鎖內從 db 現況算，不撞號）。
 */
export function nextTaskId(tasks) {
  const nums = (tasks || []).map(t => parseInt(String(t?.id || "").replace(/^TASK-/, ""), 10) || 0);
  return `TASK-${String((nums.length ? Math.max(...nums) : 0) + 1).padStart(3, "0")}`;
}
