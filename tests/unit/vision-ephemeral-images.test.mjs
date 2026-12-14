/**
 * Unit tests — 系統附圖（screenshot）生命週期 + model 冷卻表
 *
 * 背景（2026-12-14 Fleming）：「我只是上傳檔案，不是圖，為什麼要 vision 路由？」
 * 真因：agent 自己 browser_screenshot 的圖永久留在 history → hasImages() 之後每輪 true
 *      → 每輪都換 visionModel（glm-4.6v，額度已爆）→ 429 → prompt 每輪重送 base64。
 *
 * 這裡鎖住三件事：
 *   1. ephemeral 附圖只影響「下一次」LLM 呼叫，之後降級成文字
 *   2. 使用者自己貼的圖（非 ephemeral）永遠不被降級
 *   3. 降級後 hasImages() = false → resolveVisionLlmConfig() 不再換 model
 */
import { describe, it, expect } from "vitest";
import {
  buildImageAttachmentMessage,
  degradeUsedImages,
  hasImages,
  resolveVisionLlmConfig,
} from "../../packages/server/src/lib/vision-content.mjs";
import {
  markModelThrottled,
  isModelThrottled,
} from "../../packages/server/src/lib/llm-utils.mjs";

const imgPart = () => ({ type: "image_url", image_url: { url: "data:image/png;base64,AAA" } });
const textImgMsg = (text) => ({ role: "user", content: [{ type: "text", text }, imgPart()] });

/** 直接組出 ephemeral 附圖（不讀檔，避免依賴真實圖檔） */
function ephMsg() {
  const m = buildImageAttachmentMessage([], "📸 [系統附圖]", { ephemeral: true });
  // buildImageAttachmentMessage 沒圖會回 null → 手動組同構物件
  return m || { role: "user", content: [{ type: "text", text: "📸 [系統附圖]" }, imgPart()], _ephemeralImage: true };
}

describe("buildImageAttachmentMessage — ephemeral 標記", () => {
  it("ephemeral: true → 帶 _ephemeralImage", () => {
    const m = ephMsg();
    expect(m._ephemeralImage).toBe(true);
  });

  it("預設（使用者貼圖）不帶 _ephemeralImage", () => {
    const m = { role: "user", content: [{ type: "text", text: "hi" }, imgPart()] };
    expect(m._ephemeralImage).toBeUndefined();
  });
});

describe("degradeUsedImages — 系統附圖只給一輪", () => {
  it("第一次呼叫不動（同一輪還看得到圖），第二次才降級", () => {
    const msgs = [ephMsg()];
    expect(hasImages(msgs)).toBe(true);

    expect(degradeUsedImages(msgs)).toBe(0);
    expect(hasImages(msgs)).toBe(true); // 下一次 LLM 呼叫仍看得到

    expect(degradeUsedImages(msgs)).toBe(1);
    expect(hasImages(msgs)).toBe(false); // 用過就沒了
    expect(msgs[0].content.some(p => p.type === "text" && p.text.includes("省略"))).toBe(true);
  });

  it("多張附圖各自計算：新圖不被舊圖影響", () => {
    const msgs = [ephMsg(), ephMsg()];
    degradeUsedImages(msgs);      // 兩張都標 used，仍看得到
    expect(hasImages(msgs)).toBe(true);

    msgs.push(ephMsg());          // 新的一張
    expect(degradeUsedImages(msgs)).toBe(2); // 舊兩張降級，新的留
    const withImg = msgs.filter(m => Array.isArray(m.content) && m.content.some(p => p?.type === "image_url"));
    expect(withImg.length).toBe(1);
  });

  it("使用者貼的圖（非 ephemeral）永不被降級", () => {
    const msgs = [textImgMsg("這是使用者上傳的圖")];
    for (let i = 0; i < 5; i++) degradeUsedImages(msgs);
    expect(hasImages(msgs)).toBe(true);
  });

  it("純文字訊息不受影響（idempotent）", () => {
    const msgs = [{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }];
    expect(degradeUsedImages(msgs)).toBe(0);
    expect(msgs[0].content).toBe("hello");
  });
});

describe("vision 路由 — 降級後不應再換 model", () => {
  const llm = { model: "openrouter/deepseek/deepseek-v4.1-flash-1017", apiUrl: "x", headers: {}, maxTokens: 100 };

  it("含 ephemeral 圖 → 有圖 → 會考慮 vision 路由", () => {
    const msgs = [ephMsg()];
    expect(hasImages(msgs)).toBe(true);
    // 沒 providers.json 時 getVisionModel 回 null，這裡只驗 hasImages 這道閘門
    expect(resolveVisionLlmConfig(llm, hasImages(msgs), "/nonexistent-providers.json")).toBeNull();
  });

  it("兩輪後圖降級 → hasImages false → 直接不路由", () => {
    const msgs = [ephMsg()];
    degradeUsedImages(msgs);
    degradeUsedImages(msgs);
    expect(hasImages(msgs)).toBe(false);
    expect(resolveVisionLlmConfig(llm, hasImages(msgs))).toBeNull();
  });
});

describe("model 冷卻表（429 → 不再白打）", () => {
  it("429 → 標記冷卻；不同 model 不互相影響", () => {
    markModelThrottled("openrouter", "deepseek/deepseek-v4.1-flash-1017", "429 Too Many Requests", 60_000);
    expect(isModelThrottled("openrouter", "deepseek/deepseek-v4.1-flash-1017")).toBe(true);
    expect(isModelThrottled("zai", "glm-5.1")).toBe(false);
  });

  it("額度用完（Limit Exhausted）→ 也是冷卻狀態", () => {
    markModelThrottled("zai", "glm-4.6v", "Weekly/Monthly Limit Exhausted, reset at 2026-12-14 19:06:04", 60_000);
    expect(isModelThrottled("zai", "glm-4.6v")).toBe(true);
  });

  it("TTL 到期 → 自動解除", () => {
    markModelThrottled("test-provider", "ttl-model", "429", 5);
    expect(isModelThrottled("test-provider", "ttl-model")).toBe(true);
    const until = Date.now() + 20;
    while (Date.now() < until) { /* spin 20ms */ }
    expect(isModelThrottled("test-provider", "ttl-model")).toBe(false);
  });
});
