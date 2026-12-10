/**
 * model-pref.mjs — 使用者「各功能選過的 model」偏好（2026-12-10）
 *
 * 背景（Fleming）：Release Manager 製作 Release Info / Prod Spec / DFO 時，
 * 應該用 RM 那個 model selector（sideChat.rm）選的 model，而不是系統預設。
 *
 * 儲存位置：`{DATA_HOME}/config/user.json` 的 `preferences`（ModelSelector PUT /api/user/preferences）
 * 值格式：`"{providerId}/{modelId}"`（callProjectLLM 已支援解析）
 */

import { readFileSync } from "fs";
import { join } from "path";
import { DATA_HOME } from "../data-home.mjs";

/** 讀某個 feature 的 model 偏好（沒有/壞檔 → null） */
export function getFeatureModel(feature) {
  try {
    const u = JSON.parse(readFileSync(join(DATA_HOME, "config", "user.json"), "utf-8"));
    const v = u?.preferences?.[feature];
    return typeof v === "string" && v.trim() ? v.trim() : null;
  } catch { return null; }
}

/** 純函式：明確傳入 > 偏好 > null（供測試） */
export function pickDocModel(explicit, pref) {
  const a = typeof explicit === "string" ? explicit.trim() : "";
  if (a) return a;
  const b = typeof pref === "string" ? pref.trim() : "";
  return b || null;
}

/**
 * Release Manager 文件生成用 model：
 * body.model（UI 目前選的）> user preference `sideChat.rm`（auto 觸發時）> null（走系統預設）
 */
export function docModel(explicit) {
  return pickDocModel(explicit, getFeatureModel("sideChat.rm"));
}
