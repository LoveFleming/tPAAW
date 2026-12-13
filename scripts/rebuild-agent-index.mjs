#!/usr/bin/env node
/**
 * rebuild-agent-index.mjs — 從 task-*.jsonl 重建 log/logs/agent/index.json
 *
 * 2026-12-13：index 只剩 12-06 之後 316 筆（並行寫入 race 長期吃掉舊資料），
 * 但 task jsonl 有 11,000+ 筆。報表/執行記錄因此看起來「次數少很多」。
 * 本腳本以 task 檔為真相重建 index；成本優先吃 provider 回傳 usage.cost，
 * 舊 glm 呼叫沒有 cost 才用 providers.json 牌價估算。
 *
 * 用法：
 *   node scripts/rebuild-agent-index.mjs --dry-run   # 只印統計
 *   node scripts/rebuild-agent-index.mjs             # 備份後寫入
 */
import { readFile, writeFile, rename, readdir, copyFile } from "fs/promises";
import { join } from "path";
import { LOG_DIR, INDEX_FILE } from "../packages/server/src/lib/agent-exec-logger.mjs";
import { getModelPricing, calcCostUsd } from "../packages/server/src/lib/ru-resolver.mjs";

const DRY = process.argv.includes("--dry-run");

function startTimeFromTaskId(taskId) {
  const m = /^task-(\d+)-/.exec(taskId);
  if (!m) return null;
  return new Date(Number(m[1])).toISOString();
}

function addUsage(target, u) {
  target.prompt += u.prompt_tokens || 0;
  target.completion += u.completion_tokens || 0;
  target.cached += u.prompt_tokens_details?.cached_tokens || 0;
}

const files = (await readdir(LOG_DIR)).filter(f => /^task-.*\.jsonl$/.test(f));
console.log(`scanning ${files.length} task files...`);

const entries = [];
let parseErrors = 0;
let noStart = 0;
let noEnd = 0;

for (const f of files) {
  const taskId = f.replace(/\.jsonl$/, "");
  let info = null;
  let end = null;
  let lastTs = 0;
  let stepCount = 0;
  const usage = { prompt: 0, completion: 0, total: 0, cached: 0 };
  const models = new Map();
  let costUsd = 0;

  try {
    const raw = await readFile(join(LOG_DIR, f), "utf-8");
    for (const line of raw.split("\n")) {
      if (!line) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      const phase = e.phase;
      if (phase === "task_start") {
        info = e.taskInfo || {};
      } else if (phase === "task_end") {
        end = e;
      } else if (phase === "llm_end") {
        const u = e.usage || {};
        addUsage(usage, u);
        const model = e.model || info?.model || "?";
        if (!models.has(model)) models.set(model, { model, prompt: 0, completion: 0, cached: 0, costUsd: 0 });
        const mm = models.get(model);
        addUsage(mm, u);
        let c = typeof u.cost === "number" ? u.cost : null;
        if (c == null) {
          const pricing = getModelPricing(model) || getModelPricing(model.replace(/^[^/]+\//, ""));
          c = pricing ? calcCostUsd(u, pricing) : 0;
        }
        mm.costUsd += c;
        costUsd += c;
      } else if (phase === "tool_start" || phase === "thinking") {
        stepCount++;
      }
      if (typeof e._ts === "number") lastTs = e._ts;
    }
  } catch (err) {
    parseErrors++;
    continue;
  }

  if (!info) { noStart++; continue; }
  const startTime = startTimeFromTaskId(taskId);
  if (!startTime) { noStart++; continue; }
  if (!end) noEnd++;

  // task_end 的 usage 是舊牌價成本，只在完全沒有 llm_end 時當備援用量（成本仍用 llm_end）
  if (usage.prompt + usage.completion === 0 && end?.usage) {
    usage.prompt = end.usage.prompt || 0;
    usage.completion = end.usage.completion || 0;
  }
  usage.total = usage.prompt + usage.completion;

  entries.push({
    taskId,
    agentId: info.agentId || "unknown",
    model: info.model || "default",
    cwd: info.cwd || null,
    startTime,
    durationMs: end?.totalDuration ?? lastTs ?? 0,
    turns: end?.turns ?? 0,
    status: end?.status || "interrupted",
    stepCount,
    error: end?.error ?? (end ? null : "no task_end（程序中止或當機）"),
    usage,
    costUsd,
    models: [...models.values()].filter(m => m.prompt + m.completion > 0),
  });
}

entries.sort((a, b) => (a.startTime < b.startTime ? 1 : -1));

const totalCost = entries.reduce((s, e) => s + (e.costUsd || 0), 0);
const totalTokens = entries.reduce((s, e) => s + (e.usage?.total || 0), 0);
console.log(`rebuilt ${entries.length} entries (noStart ${noStart}, noEnd ${noEnd}, parseErrors ${parseErrors})`);
console.log(`range ${entries[entries.length - 1]?.startTime} → ${entries[0]?.startTime}`);
console.log(`cost $${totalCost.toFixed(4)}, tokens ${totalTokens.toLocaleString()}`);
console.log(`agents: ${[...new Set(entries.map(e => e.agentId))].slice(0, 20).join(", ")}`);

if (DRY) {
  console.log("dry-run: not writing");
} else {
  const backup = `${INDEX_FILE}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try { await copyFile(INDEX_FILE, backup); console.log(`backup: ${backup}`); } catch {}
  const tmp = `${INDEX_FILE}.tmp`;
  await writeFile(tmp, JSON.stringify(entries, null, 2), "utf-8");
  await rename(tmp, INDEX_FILE);
  console.log(`wrote ${INDEX_FILE}`);
}
