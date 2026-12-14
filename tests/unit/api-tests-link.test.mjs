/**
 * Unit tests — api-tests-link（2026-12-14 Fleming：重跑 api-map 後 unit 全 ✗）
 *
 * 根因：CU api-map 的 LLM schema 固定 `"tests": []`，saveApiFeatures 又是全量替換
 * → 重跑一次就把所有 API 的測試連結洗掉；證據矩陣的 Unit Test 欄全 ✗。
 * 對策：落庫前用 test-code-map.json 把 testFile→productionFile 的關係 join 回來。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  linkTestsToApis,
  loadTestCodeIndex,
  preserveApiIds,
  prepareApiFeaturesForSave,
} from "../../packages/server/src/lib/api-tests-link.mjs";

let root;

function writeTestCodeMap(mappings, file = "test-code-map.json") {
  mkdirSync(join(root, ".paaw", "code-intelligence"), { recursive: true });
  writeFileSync(join(root, ".paaw", "code-intelligence", file), JSON.stringify({ mappings, stats: {} }));
}

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "paaw-apilink-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("loadTestCodeIndex", () => {
  it("test-code-map mappings → productionFile 索引", () => {
    writeTestCodeMap([
      { testFile: "tests/a.test.mjs", productionFile: "src/a.mjs" },
      { testFile: "tests/b.test.mjs", productionFile: "src/a.mjs" },
    ]);
    const { index, source } = loadTestCodeIndex(root);
    expect(source).toBe("test-code-map.json");
    expect([...index.get("src/a.mjs")].sort()).toEqual(["tests/a.test.mjs", "tests/b.test.mjs"]);
  });

  it("沒有 test-code-map → fallback test-intelligence.testToCode", () => {
    mkdirSync(join(root, ".paaw", "code-intelligence"), { recursive: true });
    writeFileSync(join(root, ".paaw", "code-intelligence", "test-intelligence.json"), JSON.stringify({
      testToCode: [{ testFile: "tests/x.test.mjs", matches: [{ file: "src/x.mjs" }] }],
    }));
    const { index, source } = loadTestCodeIndex(root);
    expect(source).toBe("test-intelligence.json");
    expect([...index.get("src/x.mjs")]).toEqual(["tests/x.test.mjs"]);
  });

  it("兩個檔都沒有 → 空索引（不炸）", () => {
    const { index, source } = loadTestCodeIndex(root);
    expect(source).toBeNull();
    expect(index.size).toBe(0);
  });

  it("Windows 反斜線 + ./ 前綴會 normalize", () => {
    writeTestCodeMap([{ testFile: ".\\tests\\a.test.mjs", productionFile: ".\\src\\a.mjs" }]);
    const { index } = loadTestCodeIndex(root);
    expect([...index.keys()]).toEqual(["src/a.mjs"]);
    expect([...index.get("src/a.mjs")]).toEqual(["tests/a.test.mjs"]);
  });
});

describe("linkTestsToApis", () => {
  it("依 codeFiles join 測試；沒對到的 API 保持空", () => {
    writeTestCodeMap([
      { testFile: "tests/practice.test.mjs", productionFile: "server/routes/practice.mjs" },
      { testFile: "tests/db.test.mjs", productionFile: "server/db.mjs" },
    ]);
    const apis = [
      { entry: "POST /api/practice/submit", codeFiles: ["server/routes/practice.mjs", "server/db.mjs"], tests: [] },
      { entry: "GET /api/nothing", codeFiles: ["server/routes/nothing.mjs"], tests: [] },
    ];
    const r = linkTestsToApis(root, apis);
    expect(r.linked).toBe(1);
    expect(r.apis[0].tests).toEqual(["tests/db.test.mjs", "tests/practice.test.mjs"]);
    expect(r.apis[1].tests).toEqual([]);
  });

  it("既有 tests 不覆蓋、只補缺（union + 去重 + 排序）", () => {
    writeTestCodeMap([{ testFile: "tests/a.test.mjs", productionFile: "src/a.mjs" }]);
    const r = linkTestsToApis(root, [{ entry: "GET /a", codeFiles: ["src/a.mjs"], tests: ["tests/manual.test.mjs", "tests/a.test.mjs"] }]);
    expect(r.apis[0].tests).toEqual(["tests/a.test.mjs", "tests/manual.test.mjs"]);
    expect(r.filled).toBe(0);
  });

  it("重跑後 tests 被洗成空 → 補回來（本次病例）", () => {
    writeTestCodeMap([
      { testFile: "tests/practice.test.mjs", productionFile: "server/routes/practice.mjs" },
    ]);
    const afterRerun = [{ entry: "POST /api/practice/submit", codeFiles: ["server/routes/practice.mjs"], tests: [] }];
    const r = linkTestsToApis(root, afterRerun);
    expect(r.filled).toBe(1);
    expect(r.apis[0].tests).toEqual(["tests/practice.test.mjs"]);
  });

  it("缺 codeFiles / tests 非陣列 → 不炸", () => {
    writeTestCodeMap([]);
    const r = linkTestsToApis(root, [{ entry: "X", tests: null }, { entry: "Y", codeFiles: null }]);
    expect(r.apis[0].tests).toEqual([]);
    expect(r.apis[1].tests).toEqual([]);
  });
});

describe("preserveApiIds", () => {
  it("沒有 coding.db → 原樣回傳（不炸）", async () => {
    const apis = [{ entry: "GET /a", id: "A20261214-001" }];
    const r = await preserveApiIds(root, apis);
    expect(r.reused).toBe(0);
    expect(r.apis[0].id).toBe("A20261214-001");
  });
});

describe("prepareApiFeaturesForSave", () => {
  it("一次做完：沿用 id（無舊表時不變）+ 補測試", async () => {
    writeTestCodeMap([{ testFile: "tests/a.test.mjs", productionFile: "src/a.mjs" }]);
    const r = await prepareApiFeaturesForSave(root, [{ entry: "GET /a", id: "A20261214-007", codeFiles: ["src/a.mjs"], tests: [] }]);
    expect(r.apis[0].id).toBe("A20261214-007");
    expect(r.apis[0].tests).toEqual(["tests/a.test.mjs"]);
    expect(r.linked).toBe(1);
  });
});
