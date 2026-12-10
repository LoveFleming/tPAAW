/**
 * doc-gen-job 測試（2026-12-10）
 *
 * 背景：公司端 Prod Spec / DFO 用「一次 LLM 生全量 + 最後才落盤」→ provider gateway timeout，整份報廢。
 * 改制：切單節 + 每節寫完立刻落盤 + 狀態持久化（只重跑失敗節）。
 * 這支測 runner 的核心保證：
 *  1. 順序執行、每節獨立；某節失敗不影響其他節
 *  2. 狀態檔即時反映 done / failed（可續跑）
 *  3. pickSections('failed') 只回失敗節
 *  4. running 但無 job（server 重啟）→ 讀狀態時標 interrupted
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, rmSync, writeFileSync, readFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { startSectionJob, readJobState, pickSections } from "../../packages/server/src/lib/doc-gen-job.mjs";

const ROOT = join(tmpdir(), `paaw-docgen-job-test-${process.pid}`);
const REL = "test/gen-state.json";

beforeEach(() => { rmSync(ROOT, { recursive: true, force: true }); mkdirSync(join(ROOT, ".paaw"), { recursive: true }); });
afterEach(() => { rmSync(ROOT, { recursive: true, force: true }); });

describe("doc-gen-job 分段 runner", () => {
  it("順序跑完；單節失敗不影響其他節，狀態可續跑", async () => {
    const seen = [];
    const job = startSectionJob({
      kind: "unit", root: ROOT, stateRel: REL, order: ["a", "b", "c"],
      runSection: async (id) => {
        seen.push(id);
        if (id === "b") throw new Error("模擬 timeout");
        return { chars: id.length * 10 };
      },
    });
    const st = await job.done;

    expect(seen).toEqual(["a", "b", "c"]); // 失敗後仍繼續下一節
    expect(st.done).toBe(2);
    expect(st.failed).toEqual(["b"]);
    expect(st.running).toBe(false);
    expect(st.ok).toBe(false);
    expect(st.sections.a).toMatchObject({ status: "done", chars: 10 });
    expect(st.sections.b).toMatchObject({ status: "error" });
    expect(st.sections.b.error).toContain("timeout");

    const onDisk = readJobState(ROOT, REL, "unit");
    expect(onDisk.done).toBe(2);
    expect(onDisk.failed).toEqual(["b"]);
  });

  it("pickSections('failed') 只回失敗節；修好後可只重跑那一節", async () => {
    await startSectionJob({
      kind: "unit", root: ROOT, stateRel: REL, order: ["a", "b"],
      runSection: async (id) => { if (id === "b") throw new Error("x"); return { chars: 1 }; },
    }).done;

    const prev = readJobState(ROOT, REL, "unit");
    expect(pickSections(prev, "failed", ["a", "b", "c"])).toEqual(["b"]);

    const rerun = [];
    const job2 = startSectionJob({
      kind: "unit", root: ROOT, stateRel: REL, order: pickSections(prev, "failed", ["a", "b"]),
      runSection: async (id) => { rerun.push(id); return { chars: 99 }; },
    });
    const st2 = await job2.done;
    expect(rerun).toEqual(["b"]); // 只跑失敗節，不重跑 a
    expect(st2.failed).toEqual([]);
    expect(st2.done).toBe(2);
  });

  it("狀態檔 running 但已無 job（server 重啟）→ 標 interrupted", () => {
    mkdirSync(join(ROOT, ".paaw", "test"), { recursive: true });
    writeFileSync(join(ROOT, ".paaw", REL), JSON.stringify({
      kind: "unit", running: true, finishedAt: null, sections: { a: { status: "running" } }, order: ["a"],
    }));
    const st = readJobState(ROOT, REL, "unit");
    expect(st.running).toBe(false);
    expect(st.interrupted).toBe(true);
    // 落地後再次讀仍為 interrupted（不會每讀一次就改寫）
    const again = JSON.parse(readFileSync(join(ROOT, ".paaw", REL), "utf-8"));
    expect(again.interrupted).toBe(true);
  });
});
