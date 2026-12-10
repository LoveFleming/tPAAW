/**
 * 每日定時全量 CU — 跳過沒變更專案的判斷（2026-12-10 Fleming）
 *
 * 需求：每天定時全量本來會對所有 RU 重跑（force），不管 code 有沒有變 → 燒 token。
 * 改成：上次掃描後 HEAD 沒變就跳過；上次掃描失敗（ok:false）仍重試。
 */
import { describe, it, expect } from "vitest";
import { shouldRescanByStamp } from "../../packages/server/src/lib/cu-background-watcher.mjs";

const H1 = "1111111111111111111111111111111111111111";
const H2 = "2222222222222222222222222222222222222222";

describe("shouldRescanByStamp", () => {
  it("git：HEAD 與上次掃描相同 → 跳過", () => {
    expect(shouldRescanByStamp({ head: H1, stamp: { codeCommit: H1 } })).toBe(false);
  });

  it("git：有新 commit → 重掃", () => {
    expect(shouldRescanByStamp({ head: H2, stamp: { codeCommit: H1 } })).toBe(true);
  });

  it("git：沒有掃描記錄（升級後首輪）→ 重掃", () => {
    expect(shouldRescanByStamp({ head: H1, stamp: null })).toBe(true);
    expect(shouldRescanByStamp({ head: H1, stamp: { at: "2026-12-01T00:00:00Z" } })).toBe(true);
  });

  it("非 git：檔案 mtime 晚於上次掃描 → 重掃；否則跳過", () => {
    const stamp = { at: "2026-12-10T00:00:00Z" };
    expect(shouldRescanByStamp({ head: null, stamp, treeMtime: Date.parse("2026-12-10T01:00:00Z") })).toBe(true);
    expect(shouldRescanByStamp({ head: null, stamp, treeMtime: Date.parse("2026-12-09T23:00:00Z") })).toBe(false);
  });

  it("非 git：沒有掃描時間 → 重掃", () => {
    expect(shouldRescanByStamp({ head: null, stamp: null, treeMtime: 1 })).toBe(true);
  });
});
