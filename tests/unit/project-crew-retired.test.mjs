/**
 * 2026-12-03：全域模板下架 → 專案副本跟版（syncRetiredGlobalCrews）
 *
 * 背景：coding.spec（亞歷山大·維爾納）2026-11-15 上架、11-16 revert，
 * 但 add-only sync 讓公司專案永遠留著那隻 agent。
 * 規則：未客製化（_source=global 且內容 hash == _templateHash）→ 刪；
 *       客製化過 → 保留成自訂 agent。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readProjectCrew, initProjectCrew } from "@server/lib/project-crew.mjs";
import { hashObject } from "@server/lib/stable-hash.mjs";

const cleanDeep = (o) => Array.isArray(o) ? o.map(cleanDeep) : (o && typeof o === "object") ? Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith("_")).map(([k, v]) => [k, cleanDeep(v)])) : o;

function readCfg(dir) {
  return JSON.parse(readFileSync(join(dir, ".paaw", "agents", "_config.json"), "utf8"));
}
function writeCfg(dir, cfg) {
  writeFileSync(join(dir, ".paaw", "agents", "_config.json"), JSON.stringify(cfg, null, 2));
}

describe("project-crew retired global template sync", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "paaw-crew-retire-"));
    initProjectCrew(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function seedRetired(id, { customized = false } = {}) {
    const agentsDir = join(dir, ".paaw", "agents");
    mkdirSync(agentsDir, { recursive: true });
    const base = { id, title: "Retired Agent", codename: "測試用·下架", chatConfig: { greeting: "hi" } };
    const file = { ...base, _source: "global", _clonedAt: new Date().toISOString(), _templateHash: hashObject(cleanDeep(base)) };
    writeFileSync(join(agentsDir, `${id}.json`), JSON.stringify(file, null, 2));
    const cfg = readCfg(dir);
    cfg.globalCrewIds = [...(cfg.globalCrewIds || []), id];
    cfg.models = { ...(cfg.models || {}), [id]: { primary: "", fallbacks: [] } };
    cfg.skillBindings = { ...(cfg.skillBindings || {}), [id]: ["x"] };
    writeCfg(dir, cfg);
    if (customized) {
      file.expertise = "我自己改過的"; // 動了內容但保留種入 hash → 判定為客製化
      writeFileSync(join(agentsDir, `${id}.json`), JSON.stringify(file, null, 2));
    }
    return join(agentsDir, `${id}.json`);
  }

  it("未客製化的下架 agent：檔案刪掉、config 清乾淨", () => {
    const file = seedRetired("coding.ghost-not-in-firmware");
    expect(existsSync(file)).toBe(true);
    const crew = readProjectCrew(dir);
    expect(existsSync(file)).toBe(false);
    const cfg = readCfg(dir);
    expect(cfg.globalCrewIds).not.toContain("coding.ghost-not-in-firmware");
    expect(cfg.models["coding.ghost-not-in-firmware"]).toBeUndefined();
    expect(cfg.skillBindings["coding.ghost-not-in-firmware"]).toBeUndefined();
    expect(crew.agents.map(a => a.id)).not.toContain("coding.ghost-not-in-firmware");
  });

  it("客製化過的下架 agent：保留（人的東西不動）", () => {
    const file = seedRetired("coding.ghost-custom", { customized: true });
    readProjectCrew(dir);
    expect(existsSync(file)).toBe(true);
    expect(readCfg(dir).globalCrewIds).toContain("coding.ghost-custom");
  });

  it("現役 firmware agent 不受影響（architect/developer 都在）", () => {
    const crew = readProjectCrew(dir);
    const ids = crew.agents.map(a => a.id);
    expect(ids).toContain("coding.architect");
    expect(ids).toContain("coding.developer");
    expect(ids).toContain("coding.em");
  });

  it("重複開專案 idempotent（第二次不再變動）", () => {
    seedRetired("coding.ghost-once");
    readProjectCrew(dir);
    const first = readCfg(dir);
    readProjectCrew(dir);
    const second = readCfg(dir);
    expect(second.globalCrewIds).toEqual(first.globalCrewIds);
  });
});
