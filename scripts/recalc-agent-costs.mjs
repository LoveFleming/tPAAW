#!/usr/bin/env node
/**
 * recalc-agent-costs.mjs — 回填 agent-logs/index.json 的成本（一次性 migration）
 *
 * 原因（2026-12-13）：舊版 agent-exec-logger 只用 providers.json 牌價估算，
 * 忽略 provider 回傳的 usage.cost（OpenRouter 實際計費，已含 cache read 折扣）→
 * 報表成本高估 3-5 倍。新 code 已改為 provider cost 優先；這支把既有 index 重算一遍。
 *
 * 資料源：每筆 task 的 log/logs/agent/<taskId>.jsonl 的 llm_end 行（含 model + usage）。
 * 已 purge / 檔案不見的 task 保留原值，不猜。
 *
 * 用法：node scripts/recalc-agent-costs.mjs [--dry-run]
 */
import { readFile, writeFile, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { LOG_DIR, INDEX_FILE } from "../packages/server/src/lib/agent-exec-logger.mjs";
import { stepCostUsd } from "../packages/server/src/lib/ru-resolver.mjs";

const DRY = process.argv.includes("--dry-run");

function recalcFromSteps(steps, fallbackModel) {
  const usage = { prompt: 0, completion: 0, total: 0, cached: 0 };
  const byModel = {};
  for (const s of steps) {
    if (s.phase !== "llm_end" || !s.usage) continue;
    const inTok = s.usage.prompt_tokens || 0;
    const outTok = s.usage.completion_tokens || 0;
    const cached = s.usage.prompt_tokens_details?.cached_tokens || 0;
    usage.prompt += inTok;
    usage.completion += outTok;
    usage.total += (s.usage.total_tokens || (inTok + outTok));
    usage.cached += cached;
    const model = s.model || fallbackModel || "unknown";
    if (!byModel[model]) byModel[model] = { model, prompt: 0, completion: 0, cached: 0, costUsd: 0 };
    byModel[model].prompt += inTok;
    byModel[model].completion += outTok;
    byModel[model].cached += cached;
    byModel[model].costUsd += stepCostUsd(model, s.usage);
  }
  const costUsd = Object.values(byModel).reduce((n, m) => n + m.costUsd, 0);
  return { usage, costUsd, models: Object.values(byModel) };
}

const entries = JSON.parse(await readFile(INDEX_FILE, "utf-8"));
if (!Array.isArray(entries)) {
  console.error("index.json is not an array — abort");
  process.exit(1);
}

let updated = 0, skipped = 0;
const beforeTotal = entries.reduce((n, e) => n + (e.costUsd || 0), 0);

for (const entry of entries) {
  const file = join(LOG_DIR, `${entry.taskId}.jsonl`);
  if (!existsSync(file)) { skipped++; continue; }

  const steps = [];
  for (const line of (await readFile(file, "utf-8")).split("\n")) {
    if (!line.trim()) continue;
    try { steps.push(JSON.parse(line)); } catch {}
  }
  if (!steps.some(s => s.phase === "llm_end" && s.usage)) { skipped++; continue; }

  const { usage, costUsd, models } = recalcFromSteps(steps, entry.model);

  entry.usage = usage;
  entry.costUsd = costUsd;
  entry.models = models;
  updated++;
}

const afterTotal = entries.reduce((n, e) => n + (e.costUsd || 0), 0);
console.log(`entries=${entries.length} updated=${updated} skipped=${skipped} dryRun=${DRY}`);
console.log(`cost before=$${beforeTotal.toFixed(6)} after=$${afterTotal.toFixed(6)}`);

if (!DRY) {
  const tmp = `${INDEX_FILE}.tmp`;
  await writeFile(tmp, JSON.stringify(entries, null, 2), "utf-8");
  await rename(tmp, INDEX_FILE);
  console.log(`wrote ${INDEX_FILE}`);
}
