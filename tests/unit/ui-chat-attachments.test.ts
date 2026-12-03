/**
 * Unit tests — chat 附件共用層（2026-12-03 Fleming：改成公用元件，別改壞其他 chat）
 *
 * 覆蓋：
 *   - utils/headerBulk.ts         — API Tester Postman 式 Bulk Edit 轉換（純函式）
 *   - utils/chatAttachments.ts    — composeMessageText（純）＋ uploadPendingImages /
 *                                   buildUploadedFileBlocks（fetch 以 mock 驗證請求與 fallback）
 *
 * 這支的重點是「別改壞其他 chat 面」：五個 chat 面現在共用 chatAttachments，
 * 這裡把上傳 payload、inline 門檻、失敗 fallback 全部釘住。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { headersToBulkText, bulkTextToHeaders } from "../../packages/ui/src/utils/headerBulk";
import {
  uploadPendingImages,
  buildUploadedFileBlocks,
  composeMessageText,
  INLINE_FILE_LIMIT,
} from "../../packages/ui/src/utils/chatAttachments";

// ═══════════════════════════════════════════════════════════════
// API Tester — Bulk Edit headers
// ═══════════════════════════════════════════════════════════════
describe("headerBulk: headersToBulkText", () => {
  it("序列化啟用中的 header 為 key:value 一行一個", () => {
    expect(headersToBulkText([
      { key: "Content-Type", value: "application/json", enabled: true },
      { key: "Accept", value: "*/*", enabled: true },
    ])).toBe("Content-Type:application/json\nAccept:*/*");
  });

  it("停用的 header 加 // 前綴", () => {
    expect(headersToBulkText([
      { key: "Authorization", value: "Bearer x", enabled: false },
    ])).toBe("//Authorization:Bearer x");
  });

  it("空 key 且空 value 的列略過", () => {
    expect(headersToBulkText([
      { key: "", value: "", enabled: true },
      { key: "X-A", value: "1", enabled: true },
    ])).toBe("X-A:1");
  });
});

describe("headerBulk: bulkTextToHeaders", () => {
  it("解析多行 key:value", () => {
    expect(bulkTextToHeaders("Content-Type:application/json\nAccept:*/*")).toEqual([
      { key: "Content-Type", value: "application/json", enabled: true },
      { key: "Accept", value: "*/*", enabled: true },
    ]);
  });

  it("行首 // = 停用", () => {
    expect(bulkTextToHeaders("//X-Debug:1\nX-Live:2")).toEqual([
      { key: "X-Debug", value: "1", enabled: false },
      { key: "X-Live", value: "2", enabled: true },
    ]);
  });

  it("value 內含 : // 不被切壞（只切第一個冒號）", () => {
    expect(bulkTextToHeaders("Referer:https://example.com/a:b")).toEqual([
      { key: "Referer", value: "https://example.com/a:b", enabled: true },
    ]);
  });

  it("沒有冒號的行 → 整行當 key、value 空（貼 Bearer token 不炸）", () => {
    expect(bulkTextToHeaders("Bearer abc.def")).toEqual([
      { key: "Bearer abc.def", value: "", enabled: true },
    ]);
  });

  it("空行 / 只有 // 的行全部略過", () => {
    expect(bulkTextToHeaders("\n\n  \n//\nX:1\n")).toEqual([
      { key: "X", value: "1", enabled: true },
    ]);
  });

  it("CRLF 與多餘空白都能吃（Windows 貼上）", () => {
    expect(bulkTextToHeaders("  A : 1  \r\nB:2\r\n")).toEqual([
      { key: "A", value: "1", enabled: true },
      { key: "B", value: "2", enabled: true },
    ]);
  });

  it("round-trip：序列化 → 解析回一樣的 headers", () => {
    const original = [
      { key: "Content-Type", value: "application/json", enabled: true },
      { key: "Authorization", value: "Bearer token:123", enabled: false },
    ];
    expect(bulkTextToHeaders(headersToBulkText(original))).toEqual(original);
  });

  it("null / undefined 不炸", () => {
    expect(bulkTextToHeaders(undefined as any)).toEqual([]);
    expect(headersToBulkText(undefined as any)).toBe("");
  });
});

// ═══════════════════════════════════════════════════════════════
// chatAttachments
// ═══════════════════════════════════════════════════════════════
describe("composeMessageText", () => {
  const base = { uploadedPaths: [] as string[], fileBlocks: "", fileMeta: [] as { name: string; size: number }[], defaultFileMsg: "請看我上傳的檔案。" };

  it("純文字 → 原樣（trim）", () => {
    expect(composeMessageText("  hi  ", base)).toBe("hi");
  });

  it("純圖片沒打字 → 預設「請看這張圖」", () => {
    expect(composeMessageText("", { ...base, uploadedPaths: ["uploads/a.jpg"] })).toBe("請看這張圖");
  });

  it("純檔案沒打字 → defaultFileMsg + 檔案區塊", () => {
    const out = composeMessageText("", {
      ...base,
      fileBlocks: "\n\n[User uploaded file: a.txt]\n```\nhello\n```",
      fileMeta: [{ name: "a.txt", size: 5 }],
    });
    expect(out.startsWith("請看我上傳的檔案。")).toBe(true);
    expect(out).toContain("[User uploaded file: a.txt]");
  });

  it("文字 + 附件 → 文字在前、附件區塊在後", () => {
    const out = composeMessageText("幫我看這個", {
      ...base,
      fileBlocks: "\n\n[User uploaded file: x.log]\n```\nlog\n```",
      fileMeta: [{ name: "x.log", size: 3 }],
    });
    expect(out.startsWith("幫我看這個")).toBe(true);
    expect(out).toContain("[User uploaded file: x.log]");
  });

  it("純圖片 + 純檔案混合且沒打字 → 以圖為優先提示", () => {
    const out = composeMessageText("", {
      ...base,
      uploadedPaths: ["uploads/a.jpg"],
      fileBlocks: "\n\n[User uploaded file: a.txt]",
      fileMeta: [{ name: "a.txt", size: 1 }],
    });
    expect(out.startsWith("請看這張圖")).toBe(true);
    expect(out).toContain("[User uploaded file: a.txt]");
  });
});

describe("uploadPendingImages", () => {
  let fetchMock: any;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("空陣列 → 不打 API，回空陣列", async () => {
    await expect(uploadPendingImages([])).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("成功 → 回傳 path 清單，payload 帶 dataUrl", async () => {
    fetchMock.mockResolvedValue({ json: async () => ({ ok: true, path: "uploads/a.jpg" }) });
    const out = await uploadPendingImages([{ id: "1", dataUrl: "data:image/jpeg;base64,AAA" }]);
    expect(out).toEqual(["uploads/a.jpg"]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("/api/uploads");
    expect(JSON.parse(init.body)).toEqual({ dataUrl: "data:image/jpeg;base64,AAA" });
  });

  it("有 ruRoot 才帶 ruRoot（coding app RU 資產）", async () => {
    fetchMock.mockResolvedValue({ json: async () => ({ ok: true, path: "paaw-uploads/a.jpg" }) });
    await uploadPendingImages([{ id: "1", dataUrl: "data:image/png;base64,BBB" }], { ruRoot: "/Users/x/proj" });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      dataUrl: "data:image/png;base64,BBB",
      ruRoot: "/Users/x/proj",
    });
  });

  it("個別失敗 / 丟錯 → 略過不影響其他（不 reject）", async () => {
    fetchMock
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce({ json: async () => ({ ok: false }) })
      .mockResolvedValueOnce({ json: async () => ({ ok: true, path: "uploads/c.jpg" }) });
    const out = await uploadPendingImages([
      { id: "1", dataUrl: "a" }, { id: "2", dataUrl: "b" }, { id: "3", dataUrl: "c" },
    ]);
    expect(out).toEqual(["uploads/c.jpg"]);
  });
});

describe("buildUploadedFileBlocks", () => {
  let fetchMock: any;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  const file = (text: string, name = "a.txt") => ({ id: "1", name, size: text.length, text });

  it("小檔 → inline 內容 + 附 path 提示（agent 可 read_file）", async () => {
    fetchMock.mockResolvedValue({ json: async () => ({ ok: true, abs: "/abs/uploads/a.txt", rel: "uploads/a.txt" }) });
    const { fileBlocks, fileMeta } = await buildUploadedFileBlocks([file("hello")]);
    expect(fileMeta).toEqual([{ name: "a.txt", size: 5 }]);
    expect(fileBlocks).toContain("[User uploaded file: a.txt]");
    expect(fileBlocks).toContain("path: uploads/a.txt");
    expect(fileBlocks).toContain("hello");
  });

  it("大檔 → 只附 path 不內嵌（省 token）", async () => {
    const big = "x".repeat(INLINE_FILE_LIMIT + 1);
    fetchMock.mockResolvedValue({ json: async () => ({ ok: true, abs: "/abs/big.txt", rel: "uploads/big.txt" }) });
    const { fileBlocks } = await buildUploadedFileBlocks([file(big, "big.txt")]);
    expect(fileBlocks).toContain("chars)");
    expect(fileBlocks).toContain("read_file");
    expect(fileBlocks).not.toContain(big);
  });

  it("上傳失敗的小檔 → 仍 inline（fallback，不讓使用者白貼）", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    const { fileBlocks } = await buildUploadedFileBlocks([file("fallback text")]);
    expect(fileBlocks).toContain("fallback text");
    expect(fileBlocks).not.toContain("path:");
  });

  it("上傳失敗的大檔 → 明確標示失敗（不靜默）", async () => {
    fetchMock.mockResolvedValue({ json: async () => ({ ok: false }) });
    const big = "y".repeat(INLINE_FILE_LIMIT + 1);
    const { fileBlocks } = await buildUploadedFileBlocks([file(big, "huge.log")]);
    expect(fileBlocks).toContain("Upload failed for huge.log");
  });

  it("ruRoot 會進上傳 payload", async () => {
    fetchMock.mockResolvedValue({ json: async () => ({ ok: true, rel: "x.txt" }) });
    await buildUploadedFileBlocks([file("a")], { ruRoot: "/Users/x/proj" });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      content: "a", filename: "a.txt", ruRoot: "/Users/x/proj",
    });
  });

  it("多檔 → 依序累積區塊與 meta", async () => {
    fetchMock.mockResolvedValue({ json: async () => ({ ok: true, rel: "uploads/x.txt" }) });
    const { fileBlocks, fileMeta } = await buildUploadedFileBlocks([file("one", "1.txt"), file("two", "2.txt")]);
    expect(fileMeta.map(f => f.name)).toEqual(["1.txt", "2.txt"]);
    expect(fileBlocks.indexOf("1.txt")).toBeLessThan(fileBlocks.indexOf("2.txt"));
  });
});
