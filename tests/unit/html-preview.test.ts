/**
 * Unit tests — chat ```html 圍欄 → 沙箱活預覽（HtmlPreviewBlock 前置解析）
 *
 * 2027-01-01 bug 根因：coding app 的 agent 把工具呼叫外洩成
 *   qa_record_save
 *   ```html
 *   <arg_key>verdict</arg_key>...
 *   ```
 * 舊版 mdPreWithMermaid 只看圍欄語言 tag 就當 HTML → 預覽框只剩一堆 XML 文字（= Fleming 看到「只有標題列／空白」）。
 *
 * 這裡測 3 個純函式（從 MermaidBlock.tsx 匯出）：
 *   - looksLikeHtml()   內容真的是 HTML 才給預覽（工具呼叫外洩、JSON、純文字 → false）
 *   - extractHtml()     圍欄開頭有說明文字時，從 <!doctype / <html 切出 HTML
 *   - fenceBareHtml()   訊息裡沒圍欄的完整 HTML 文件 → 自動補 ```html 圍欄
 */
import { describe, it, expect } from "vitest";
import {
  extractHtml,
  looksLikeHtml,
  fenceBareHtml,
} from "../../packages/ui/src/components/MermaidBlock";

describe("looksLikeHtml", () => {
  it("完整 HTML 文件 → true", () => {
    expect(looksLikeHtml("<!DOCTYPE html>\n<html lang=\"zh-TW\"><body><h1>Hi</h1></body></html>")).toBe(true);
    expect(looksLikeHtml("<html><body>hi</body></html>")).toBe(true);
  });

  it("HTML 片段（div / section / button / table…）→ true", () => {
    expect(looksLikeHtml("<div class=\"knowledge-point\">\n  <h3>公式</h3>\n</div>")).toBe(true);
    expect(looksLikeHtml('<button class="btn">送出</button>')).toBe(true);
    expect(looksLikeHtml("<table><tr><td>1</td></tr></table>")).toBe(true);
  });

  it("agent 工具呼叫外洩（<arg_key>/<arg_value>/<tool_call>）→ false", () => {
    // 2027-01-01 實際爆炸的那則訊息（Priya / coding.developer，qa_record_save）
    const leaked = [
      "<arg_key>verdict</arg_key>",
      "<arg_value>pass</arg_value>",
      "<arg_key>target</arg_key>",
      "<arg_value>TASK-051/052 皇家書房每日故事服務</arg_value>",
      "</tool_call>",
    ].join("\n");
    expect(looksLikeHtml(leaked)).toBe(false);
  });

  it("不是 HTML 的圍欄內容（JSON / 純文字 / 空）→ false", () => {
    expect(looksLikeHtml("")).toBe(false);
    expect(looksLikeHtml("   ")).toBe(false);
    expect(looksLikeHtml('{"verdict":"pass"}')).toBe(false);
    expect(looksLikeHtml("qa_record_save\nverdict=pass")).toBe(false);
  });
});

describe("extractHtml", () => {
  it("開頭是說明文字時，從 <!doctype 切起", () => {
    const code = "這是最新版原型，重點在知識點 tab：\n\n<!DOCTYPE html>\n<html><body><h1>Hi</h1></body></html>";
    const out = extractHtml(code);
    expect(out.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(out).not.toContain("這是最新版原型");
  });

  it("開頭是說明文字時，從 <html 切起（沒有 doctype）", () => {
    const code = "以下是畫面：\n<html lang=\"zh-TW\"><body>x</body></html>";
    expect(extractHtml(code).startsWith("<html")).toBe(true);
  });

  it("本來就是 HTML → 原樣 trim", () => {
    expect(extractHtml("  <div>hi</div>  ")).toBe("<div>hi</div>");
  });
});

describe("fenceBareHtml", () => {
  it("純文字裡的完整 HTML 文件 → 補 ```html 圍欄", () => {
    const md = "以下是原型：\n\n<!DOCTYPE html>\n<html><body><h1>皇家書房</h1></body></html>\n\n有問題再跟我說。";
    const out = fenceBareHtml(md);
    expect(out).toContain("```html\n<!DOCTYPE html>");
    expect(out).toContain("</html>\n```");
    // 圍欄外的說明文字保留
    expect(out).toContain("以下是原型：");
    expect(out).toContain("有問題再跟我說。");
  });

  it("已經在 ```html 圍欄裡的內容 → 不動", () => {
    const md = "```html\n<!DOCTYPE html>\n<html><body>x</body></html>\n```";
    expect(fenceBareHtml(md)).toBe(md);
  });

  it("已經在別的圍欄（```markdown）裡的 HTML → 不動", () => {
    const md = "```markdown\n<!DOCTYPE html>\n<html><body>x</body></html>\n```";
    expect(fenceBareHtml(md)).toBe(md);
  });

  it("沒有 HTML 文件的訊息 → 原樣", () => {
    expect(fenceBareHtml("hello\nworld")).toBe("hello\nworld");
    expect(fenceBareHtml("<div>片段</div>")).toBe("<div>片段</div>");
  });

  it("真實爆炸訊息（qa_record_save + ```html + <arg_key>）→ 圍欄已在，不會再包一層", () => {
    const msg = "qa_record_save\n```html\n<arg_key>verdict</arg_key>\n</tool_call>\n```";
    expect(fenceBareHtml(msg)).toBe(msg);
  });
});
