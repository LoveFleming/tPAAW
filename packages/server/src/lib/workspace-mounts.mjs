/**
 * workspace-mounts.mjs — 📁 File Mounts（外部掛載目錄）單一解析來源
 *
 * 2026-12-28（Fleming 回報）：
 *   在 coding app 側邊欄「＋ 加入目錄」寫的是 **PAAW 全域** data/workspaces.json；
 *   但 RU agent 的工具（file_read / glob / grep / reference_read / bash 沙箱）只讀
 *   **本 RU（專案）** 的 <rootDir>/data/workspaces.json，有那份就不看全域 →
 *   新加的掛載目錄 agent 永遠看不到（learning-space 案例：專案檔只列 agent-sre、tPAAW，
 *   全域檔新增的 Yuanbao-DevKit 被整個忽略）。
 *
 * 修正：兩個來源「合併」讀取（本 RU 優先、全域補上），去重、只留本機真的存在的目錄。
 * 這樣任一處新增掛載，agent 下一次 tool 呼叫就看得到（不需重開 session）。
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DATA_HOME } from "../data-home.mjs";

/** 讀一份 workspaces.json 的 directories（容忍 {directories:[...]} 與純陣列兩種格式） */
function readDirs(file) {
  try {
    if (!existsSync(file)) return [];
    const raw = JSON.parse(readFileSync(file, "utf-8"));
    const arr = Array.isArray(raw) ? raw : (Array.isArray(raw?.directories) ? raw.directories : []);
    return arr.map((d) => (typeof d === "string" ? d : (d?.path ?? null))).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * 合併「本 RU（專案）掛載」＋「PAAW 全域掛載」。
 * @param {string} [projDir] 專案/RU 根目錄（會讀 <projDir>/data/workspaces.json）。省略時只讀全域。
 * @returns {string[]} 本機真的存在、去重後的目錄清單
 */
export function loadWorkspaceMounts(projDir) {
  const files = [];
  if (projDir) files.push(resolve(projDir, "data", "workspaces.json"));
  files.push(resolve(DATA_HOME, "workspaces.json"));

  const out = [];
  const seen = new Set();
  for (const f of files) {
    for (const d of readDirs(f)) {
      let abs;
      try { abs = resolve(d); } catch { continue; }
      if (seen.has(abs)) continue;
      seen.add(abs);
      try { if (existsSync(abs)) out.push(abs); } catch { /* 忽略不存在/讀不到的 */ }
    }
  }
  return out;
}
