/**
 * coding-dfo.mjs — DFO（Design for Operation）API Routes（2026-11-20 Fleming）
 *
 * DFO = Handover + Troubleshooting 合併的維運設計文件，owner Greta（coding.ops）。
 * 版本控制：.paaw/dfo/dfo.json 現行版 + versions/v{N}.json 不可變快照（lib/dfo.mjs）。
 *
 * Routes:
 *   GET  /api/coding-dfo?path=                 — 讀現行版（無 → { exists: false }）
 *   GET  /api/coding-dfo/versions?path=        — 版本清單
 *   GET  /api/coding-dfo/versions/:v?path=     — 讀指定版（:v=all 表示最新）
 *   POST /api/coding-dfo/generate              — 🔄 AI 更新（2026-12-10 起分段：4 節各自一次 LLM，寫完一節立刻落盤）
 *   GET  /api/coding-dfo/generate/status?path= — 分段生成進度（done/failed/current；失敗節可只重跑）
 *   POST /api/coding-dfo/section               — 寫單節（dfo_write 工具/UI 用；sections schema 驗證）
 */

import { resolve } from "path";
import { existsSync } from "fs";
import { readDfo, readDfoVersion, listDfoVersions, writeDfo, validateDfo, DFO_SECTIONS, dfoDir, dfoFrozenReason } from "../lib/dfo.mjs";
import { callProjectLLM, CU_LLM_OPTS, parseQuery } from "./coding-helpers.mjs";
import { DFO_STATE_REL, DFO_IDS, collectDfoEvidence, makeDfoSectionRunner } from "../lib/dfo-gen.mjs";
import { startSectionJob, readJobState, pickSections, isJobRunning } from "../lib/doc-gen-job.mjs";

function readBody(req) {
  return new Promise((resolveBody) => {
    let raw = "";
    req.on("data", (c) => { raw += c; if (raw.length > 20_000_000) req.destroy(); });
    req.on("end", () => resolveBody(raw));
    req.on("error", () => resolveBody(""));
  });
}

function json(res, code, data) {
  res.writeHead(code, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(data));
}

/** 啟動 DFO 分段 job（POST 用；sync 模式會 await job.done） */
async function _startDfoJob({ genRoot, body, modelOverride }) {
  const rrLabel = body.rr ? String(body.rr).trim() : null; // 版本代號 = RR id（首次無 RR = initial）
  const prev = readJobState(genRoot, DFO_STATE_REL, "dfo");
  if (isJobRunning("dfo", genRoot)) {
    return { started: false, alreadyRunning: true, state: prev };
  }
  const order = pickSections(prev, body.sections ?? body.retry, DFO_IDS);
  // 每節 timeout 可調（公司慢機器可調大）；預設 5 分鐘，maxRetries 預設 1
  const rawTimeout = Number(body.timeoutMs) || Number(process.env.PAAW_DFO_SECTION_TIMEOUT_MS) || 300_000;
  const timeoutMs = Math.min(Math.max(rawTimeout, 30_000), 1_800_000);
  const maxRetries = body.maxRetries === undefined ? 1 : Math.max(0, Math.min(Number(body.maxRetries) || 0, 3));

  const ev = await collectDfoEvidence(genRoot);
  const runSection = await makeDfoSectionRunner(genRoot, ev, {
    rr: rrLabel,
    by: "greta:generate",
    callLLM: (payload) => callProjectLLM(
      { ...payload, model: payload.model || modelOverride || undefined },
      { ...CU_LLM_OPTS, timeoutMs, maxRetries },
    ),
  });

  return startSectionJob({
    kind: "dfo", root: genRoot, stateRel: DFO_STATE_REL, order, rr: rrLabel, by: "greta:generate",
    runSection, meta: { timeoutMs, maxRetries },
  });
}

export default async function dfoRoutes(req, res) {
  const url = req.url.split("?")[0];
  const method = req.method;
  const q = parseQuery(req.url);
  const root = q.path ? resolve(q.path) : null;
  if (!root && !url.startsWith("/api/coding-dfo")) return false; // POST 端點可從 body.cwd 取 root

  try {
    // GET /api/coding-dfo — 現行版
    if (url === "/api/coding-dfo" && method === "GET") {
      const dfo = readDfo(root);
      return json(res, 200, dfo
        ? { exists: true, dfo, versions: listDfoVersions(root), frozen: await dfoFrozenReason(root) }
        : { exists: false, versions: listDfoVersions(root), sections: DFO_SECTIONS });
    }

    // GET /api/coding-dfo/versions — 清單
    if (url === "/api/coding-dfo/versions" && method === "GET") {
      return json(res, 200, { versions: listDfoVersions(root) });
    }

    // GET /api/coding-dfo/versions/:v — 指定版（all=最新）
    const verMatch = url.match(/^\/api\/coding-dfo\/versions\/([^/?]+)$/);
    if (verMatch && method === "GET") {
      const v = verMatch[1] === "all" ? null : verMatch[1];
      const dfo = readDfoVersion(root, v);
      if (!dfo) return json(res, 404, { error: `版本不存在：${verMatch[1]}` });
      return json(res, 200, { dfo });
    }

    // GET /api/coding-dfo/generate/status — 分段生成進度（2026-12-10）
    if (url === "/api/coding-dfo/generate/status" && method === "GET") {
      if (!root) return json(res, 400, { error: "缺少 path" });
      const st = readJobState(root, DFO_STATE_REL, "dfo");
      return json(res, 200, st ? { exists: true, ...st } : { exists: false, sections: {} });
    }

    // POST /api/coding-dfo/generate — 🔄 AI 更新（分段生成：4 節各自一次 LLM，寫完立刻落盤）
    if (url === "/api/coding-dfo/generate" && method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const genRoot = body.cwd || body.path ? resolve(String(body.cwd || body.path)) : root; // UI 傳 cwd（2026-11-20 實測抓到的 404）
      if (!genRoot) return json(res, 400, { error: "缺少 path（query）或 cwd（body）" });
      const modelOverride = body.model || null;
      // 凍結檢查：現行版屬於已關閉的 RR → 不可改（2026-11-21 Fleming）
      // 2026-12-30：帶了不同的新 RR 代號 → 是幫新 RR 生成，放行（否則第二版 release 永遠被第一版凍結擋死）
      const frozen = await dfoFrozenReason(genRoot, body.rr);
      if (frozen) return json(res, 403, { error: frozen });
      if (body.sync) {
        // 相容舊呼叫端：分段跑完才回（內部同一套 job，不會再一次巨型 LLM）
        const job = await _startDfoJob({ genRoot, body, modelOverride });
        if (job.alreadyRunning) return json(res, 409, { error: "DFO 生成已在背景執行中，請稍後再看結果", state: job.state });
        const st = job.state?.running ? await job.done : job.state;
        if (st?.failed?.length) return json(res, 500, { error: `DFO 分段生成有節失敗（${st.failed.join(", ")}），已完成節已寫入`, state: st });
        return json(res, 200, { ok: true, version: Object.values(st?.sections || {}).find((s) => s.version)?.version || null, sections: DFO_IDS.map(id => ({ id, chars: st?.sections?.[id]?.chars || 0 })), state: st });
      }
      const job = await _startDfoJob({ genRoot, body, modelOverride });
      return json(res, 202, {
        started: !!job.started, alreadyRunning: !!job.alreadyRunning, running: true,
        total: DFO_IDS.length, done: job.state?.done || 0,
        order: job.state?.order || DFO_IDS, state: job.state,
      });
    }

    // POST /api/coding-dfo/section — 寫單節（dfo_write 工具 / UI）
    if (url === "/api/coding-dfo/section" && method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const secRoot = body.cwd || body.path ? resolve(String(body.cwd || body.path)) : root;
      if (!secRoot) return json(res, 400, { error: "缺少 path（query）或 cwd（body）" });
      const id = body.id, markdown = String(body.markdown || "").trim();
      if (!DFO_SECTIONS.some(s => s.id === id)) return json(res, 400, { error: `不合法 section id：${id}（合法：${DFO_SECTIONS.map(s => s.id).join(", ")}）` });
      if (!markdown) return json(res, 400, { error: "markdown 不可為空" });
      // 2026-12-30：同 generate — 帶新 RR 代號寫新版不擋；寫入也帶 rr（新代號開新快照，不是覆寫舊版）
      const frozenSec = await dfoFrozenReason(secRoot, body.rr);
      if (frozenSec) return json(res, 403, { error: frozenSec });
      const dfo = writeDfo(secRoot, [{ id, markdown }], body.updatedBy || `user:${"manual"}`, body.rr || null);
      return json(res, 200, { ok: true, version: dfo.version, updatedAt: dfo.updatedAt });
    }

    return false;
  } catch (err) {
    if (url.startsWith("/api/coding-dfo")) return json(res, 500, { error: err.message });
    return false;
  }
}
