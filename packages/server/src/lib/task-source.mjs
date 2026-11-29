/**
 * task-source.mjs — task db-first 同步讀取入口（2026-11-29 Phase B 完成：TASKS.json 淘汰）
 *
 * 讀取端統一改這裡（sync，node:sqlite 本來就 sync）：
 *   getTasksPayload(root) → { tasks, loopMode }（db 真相）
 *   getTasksArray(root)  → tasks 陣列
 *
 * 首次存取自動遷移：db 無 task 且 TASKS.json 存在 → import 進 db → **刪除 TASKS.json**
 * （Fleming 2026-11-29 定調：檔案直接淘汰，不留 export 鏡像）
 */
import { join } from "path";
import { existsSync, readFileSync, rmSync } from "fs";
import { openCodingDb } from "./coding-db/connection.mjs";
import { saveTasks } from "./coding-db/tasks.repo.mjs";
import { readTasks } from "./coding-db/reads.mjs";

const MIGRATED = new Set();

function _ru(projectPath) {
  return String(projectPath).replace(/\\/g, "/").split("/").pop() || "default";
}

/** 確保 db-first 遷移完成（冪等；kv tasks_db_first 標記）。遷移成功後刪 TASKS.json。 */
export function ensureTasksDbFirst(projectPath) {
  if (MIGRATED.has(projectPath)) return;
  const db = openCodingDb(projectPath);
  const ru = _ru(projectPath);
  const kv = db.prepare("SELECT value FROM kv WHERE key=?").get("tasks_db_first");
  if (!kv) {
    const tasksFile = join(projectPath, ".paaw", "tasks", "TASKS.json");
    let payload = null;
    if (existsSync(tasksFile)) {
      try { payload = JSON.parse(readFileSync(tasksFile, "utf-8")); } catch { /* 壞檔視為無 */ }
    }
    const dbCount = db.prepare("SELECT COUNT(*) c FROM task WHERE ru=?").get(ru).c;
    if (payload && Array.isArray(payload.tasks) && payload.tasks.length && dbCount === 0) {
      saveTasks(projectPath, payload, ru);
      // 遷移成功 → 檔案淘汰（2026-11-29 Fleming）
      try { rmSync(tasksFile); } catch {}
    }
    db.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?,?,?)")
      .run("tasks_db_first", JSON.stringify({ migratedAt: new Date().toISOString() }), new Date().toISOString());
  }
  MIGRATED.add(projectPath);
}

/** db 讀取：{ tasks, loopMode }。無資料 → { tasks: [] }。 */
export function getTasksPayload(projectPath) {
  ensureTasksDbFirst(projectPath);
  const d = readTasks(projectPath);
  return d ?? { tasks: [] };
}

/** db 讀取：tasks 陣列。 */
export function getTasksArray(projectPath) {
  return getTasksPayload(projectPath).tasks;
}
