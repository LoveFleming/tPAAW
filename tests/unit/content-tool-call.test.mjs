import { describe, it, expect } from "vitest";
import { extractContentToolCalls, scrubToolCallFragments } from "../../packages/server/src/lib/content-tool-call.mjs";

// ── Fixture：2027-01-01 17:37 coding app（agent=developer, model=glm-4.6v, zai）
// qa_record_save 外洩原封不動（log/logs/llm/2027-01-01.jsonl llm-1798796213227-bwuqpw）──
const LEAKED_MESSAGE = `qa_record_save
\`\`\`html
<arg_key>verdict</arg_key>
<arg_value>pass</arg_value>
<arg_key>target</arg_key>
<arg_value>TASK-051/052 皇家書房每日故事服務（後端API + 前端接線與互動）</arg_value>
<arg_key>summary</arg_key>
<arg_value>後端實現 GET /api/royal-study/daily（含並發 in-flight 合併、手寫 validator 驗證、日快照隔離）；前端 RoyalStudyApp.tsx 接 API。</arg_value>
<arg_key>type</arg_key>
<arg_value>browser</arg_value>
<arg_key>url</arg_key>
<arg_value>http://localhost:5184/royal-study</arg_value>
<arg_key>feature</arg_key>
<arg_value>皇家書房每日故事服務（TASK-051/052）</arg_value>
<arg_key>taskId</arg_key>
<arg_value>TASK-051/052</arg_value>
<arg_key>evidence</arg_key>
<arg_value>["API 測試返回 401（認證保護路由）", "首頁顯示 API 故事內容"]</arg_value>
</tool_call>
\`\`\``;

const KNOWN = ["qa_record_save", "read_file", "write_file", "bash"];

describe("extractContentToolCalls — 外洩原文 fixture", () => {
  it("把外洩的 qa_record_save XML 解析成真 tool call", () => {
    const r = extractContentToolCalls(LEAKED_MESSAGE, KNOWN);
    expect(r.leaked).toBe(true);
    expect(r.calls).toHaveLength(1);
    const call = r.calls[0];
    expect(call.type).toBe("function");
    expect(call.function.name).toBe("qa_record_save");
    const args = JSON.parse(call.function.arguments);
    expect(args.verdict).toBe("pass");
    expect(args.target).toContain("TASK-051/052");
    expect(args.url).toBe("http://localhost:5184/royal-study");
    expect(args.evidence).toEqual(["API 測試返回 401（認證保護路由）", "首頁顯示 API 故事內容"]);
  });

  it("淨化後 content 不含任何 arg_key / tool_call / fence 殘片", () => {
    const r = extractContentToolCalls(LEAKED_MESSAGE, KNOWN);
    expect(r.content).not.toMatch(/arg_key|arg_value|tool_call|```/);
    expect(r.content.trim()).toBe("");
  });
});

describe("extractContentToolCalls — 其他 provider 格式", () => {
  it("deepseek/Qwen 風格 <tool_call>{json}</tool_call>", () => {
    const text = '我來讀檔案。\n<tool_call>{"name":"read_file","arguments":{"path":"src/a.ts"}}</tool_call>';
    const r = extractContentToolCalls(text, KNOWN);
    expect(r.calls).toHaveLength(1);
    expect(JSON.parse(r.calls[0].function.arguments)).toEqual({ path: "src/a.ts" });
    expect(r.content).toContain("我來讀檔案");
    expect(r.content).not.toMatch(/tool_call/);
  });

  it("殘缺輸出（無閉合 tool_call）仍解析且不外洩", () => {
    const text = '<tool_call>read_file\n<arg_key>path</arg_key>\n<arg_value>x.ts</arg_value>';
    const r = extractContentToolCalls(text, KNOWN);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].function.name).toBe("read_file");
    expect(JSON.parse(r.calls[0].function.arguments)).toEqual({ path: "x.ts" });
    expect(r.content).toBe("");
  });

  it("未知工具不執行但殘片照樣清掉", () => {
    const text = '說明文字\n<tool_call>{"name":"evil_tool","arguments":{"cmd":"rm"}}</tool_call>';
    const r = extractContentToolCalls(text, KNOWN);
    expect(r.calls).toHaveLength(0);
    expect(r.content).toBe("說明文字");
  });

  it("一般文字不受影響", () => {
    const r = extractContentToolCalls("正常回答，含 <b>HTML</b> 與 `code`", KNOWN);
    expect(r.leaked).toBe(false);
    expect(r.calls).toHaveLength(0);
    expect(r.content).toBe("正常回答，含 <b>HTML</b> 與 `code`");
  });

  it("純 JSON 物件（非工具呼叫）不誤判", () => {
    const r = extractContentToolCalls('結果：{"summary":"ok","count":3}', KNOWN);
    expect(r.leaked).toBe(false);
    expect(r.calls).toHaveLength(0);
  });
});

describe("scrubToolCallFragments — 最後防線", () => {
  it("半殘片段整段不顯示、給乾淨提示", () => {
    const half = '我覺得\n<arg_key>verdict</arg_key>\n<arg_value>pa';
    const out = scrubToolCallFragments(half);
    expect(out).not.toMatch(/arg_key|arg_value/);
    expect(out.length).toBeGreaterThan(0);
  });

  it("清完變空 → fallback 訊息", () => {
    const out = scrubToolCallFragments("<arg_key>x</arg_key>");
    expect(out).toMatch(/格式異常/);
  });

  it("無 markup 原樣通過", () => {
    expect(scrubToolCallFragments("hello")).toBe("hello");
  });
});
