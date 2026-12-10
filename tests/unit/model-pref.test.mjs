/**
 * Release Manager 文件生成 model 選擇（2026-12-10 Fleming）
 *
 * 需求：RM 製作 Release Info / Prod Spec / DFO 要用「RM model selector」選的 model。
 * 優先序：UI 目前選的（body.model）> user preference `sideChat.rm`（auto 觸發）> 系統預設。
 */
import { describe, it, expect } from "vitest";
import { pickDocModel } from "../../packages/server/src/lib/model-pref.mjs";

describe("pickDocModel", () => {
  it("有明確傳入（UI selector）→ 用它", () => {
    expect(pickDocModel("zai/glm-5.1", "openrouter/deepseek/deepseek-v4.1-flash")).toBe("zai/glm-5.1");
  });

  it("沒傳 → 用 user preference", () => {
    expect(pickDocModel(null, "openrouter/deepseek/deepseek-v4.1-flash")).toBe("openrouter/deepseek/deepseek-v4.1-flash");
    expect(pickDocModel("", "zai/glm-5.1")).toBe("zai/glm-5.1");
    expect(pickDocModel(undefined, "  zai/glm-5.1  ")).toBe("zai/glm-5.1");
  });

  it("都沒有 → null（呼叫端走系統預設 model）", () => {
    expect(pickDocModel(null, null)).toBeNull();
    expect(pickDocModel("   ", "")).toBeNull();
    expect(pickDocModel(123, {})).toBeNull();
  });
});
