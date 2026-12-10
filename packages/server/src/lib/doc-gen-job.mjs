/**
 * doc-gen-job.mjs — 文件生成「分段任務」共用 runner（2026-12-10 Fleming）
 *
 * 問題：Prod Spec（8 節）與 DFO（4 節）原本各自用「一次 LLM 生全量」或「全部跑完才落盤」，
 * 公司端 provider gateway 在生成完成前就 timeout（與 api-map 504 同根因）→ 整份報廢。
 *
 * 解法（沿用 2026-12-08 api-map 分批的成功模式）：
 * - 切成單節，每節獨立一次 LLM（輸出小 → 不會被 gateway 切）
 * - 每節成功立刻落盤（PROJECT.md / dfo.json）＋寫狀態檔，不累積到最後
 * - 狀態持久化 `.paaw/<stateRel>`：重跑只跑失敗節，不用整份重來
 * - 背景 job：POST 立刻回 jobId，UI 輪詢 status，不掛長連線
 *
 * 狀態檔 schema：
 * {
 *   kind, jobId, rr, running, interrupted, startedAt, updatedAt, finishedAt,
 *   order: string[], current, sections: { [id]: { status: pending|running|done|error, chars, error, at } },
 *   done: number, failed: string[], ok: boolean
 * }
 */

import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { dirname, join } from "path";

const RUNNING = new Map(); // key → { since }

export function jobKey(kind, root) { return `${kind}::${root}`; }
export function isJobRunning(kind, root) { return RUNNING.has(jobKey(kind, root)); }

export function jobStatePath(root, stateRel) {
  return join(root, ".paaw", ...String(stateRel).split("/"));
}

function _writeState(root, stateRel, st) {
  const p = jobStatePath(root, stateRel);
  try {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(st, null, 2), "utf-8");
  } catch (e) {
    console.warn(`[doc-gen] 狀態寫入失敗 ${p}:`, e.message);
  }
}

function _counts(st) {
  const ids = Object.keys(st.sections || {});
  st.done = ids.filter((i) => st.sections[i]?.status === "done").length;
  st.failed = ids.filter((i) => st.sections[i]?.status === "error");
  st.total = ids.length;
  st.ok = st.failed.length === 0 && st.done === st.total;
  return st;
}

/** 讀狀態（running 但記憶體沒這個 job → 上次 server 重啟打斷，標記 interrupted） */
export function readJobState(root, stateRel, kind) {
  let st = null;
  try { st = JSON.parse(readFileSync(jobStatePath(root, stateRel), "utf-8")); } catch { return null; }
  const k = kind || st?.kind;
  if (st?.running && !isJobRunning(k, root)) {
    st.running = false;
    st.interrupted = true;
    st.updatedAt = new Date().toISOString();
    _writeState(root, stateRel, st);
  }
  return st;
}

/**
 * 啟動（或接續）分段生成 job。
 * @param {object} o
 * @param {string} o.kind            "spec" | "dfo"
 * @param {string} o.root            專案根目錄
 * @param {string} o.stateRel        .paaw 下的狀態檔相對路徑
 * @param {string[]} o.order         本次要跑的節 id（可只傳失敗節）
 * @param {(id:string)=Promise<{chars?:number,version?:string,error?:string}>} o.runSection
 * @param {string} [o.rr]            版本代號（RR id）
 * @param {string} [o.by]            寫入者標記
 * @param {object} [o.meta]          其他要放進狀態的欄位（例：timeoutMs）
 */
export function startSectionJob(o) {
  const { kind, root, stateRel, order, runSection, rr, by, meta } = o;
  const key = jobKey(kind, root);
  let prev = null;
  try { prev = JSON.parse(readFileSync(jobStatePath(root, stateRel), "utf-8")); } catch {}

  if (RUNNING.has(key)) {
    return { started: false, alreadyRunning: true, state: prev, done: RUNNING.get(key).done };
  }

  const now = new Date().toISOString();
  const sections = { ...(prev?.sections || {}) };
  for (const id of order) {
    sections[id] = { ...(sections[id] || {}), status: "pending", error: null };
  }
  const st = {
    kind, jobId: `${kind}-${Date.now()}`, rr: rr ?? prev?.rr ?? null, by: by || prev?.by || null,
    running: true, interrupted: false,
    startedAt: now, updatedAt: now, finishedAt: null,
    current: null, order: [...order], sections,
    ...(meta || {}),
  };
  _counts(st);
  _writeState(root, stateRel, st);

  let resolveDone;
  const doneP = new Promise((ok) => { resolveDone = ok; });
  RUNNING.set(key, { since: Date.now(), done: doneP });

  const touch = () => { st.updatedAt = new Date().toISOString(); };

  (async () => {
    for (const id of order) {
      if (!st.running) break; // 外部標記停止（預留）
      st.sections[id] = { ...(st.sections[id] || {}), status: "running", startedAt: new Date().toISOString() };
      st.current = id;
      touch();
      _counts(st);
      _writeState(root, stateRel, st);

      let res = null;
      try {
        res = await runSection(id);
      } catch (e) {
        res = { error: e?.message || String(e) };
      }

      const at = new Date().toISOString();
      if (res && res.error) {
        st.sections[id] = {
          ...(st.sections[id] || {}),
          status: "error",
          error: String(res.error).slice(0, 800),
          chars: st.sections[id]?.chars || 0,
          at,
        };
      } else {
        st.sections[id] = {
          status: "done",
          chars: res?.chars ?? 0,
          ...(res?.version ? { version: res.version } : {}),
          error: null,
          at,
        };
      }
      st.current = null;
      touch();
      _counts(st);
      _writeState(root, stateRel, st);
    }

    st.running = false;
    st.current = null;
    st.finishedAt = new Date().toISOString();
    touch();
    _counts(st);
    _writeState(root, stateRel, st);
    RUNNING.delete(key);
    resolveDone(st);
  })().catch((e) => {
    st.running = false;
    st.current = null;
    st.finishedAt = new Date().toISOString();
    st.error = String(e?.message || e).slice(0, 800);
    touch();
    _counts(st);
    _writeState(root, stateRel, st);
    RUNNING.delete(key);
    resolveDone(st);
  });

  return { started: true, alreadyRunning: false, state: st, done: doneP };
}

/** 從既有狀態挑出要重跑的節（failed | all | 指定清單） */
export function pickSections(prevState, selector, allIds) {
  const failed = (prevState?.failed || []).slice();
  if (!selector || selector === "all") return allIds.slice();
  if (selector === "failed") return failed.length ? failed : allIds.slice();
  if (Array.isArray(selector)) {
    const wanted = selector.map(String);
    return allIds.filter((id) => wanted.includes(id));
  }
  return allIds.slice();
}
