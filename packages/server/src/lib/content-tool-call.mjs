/**
 * Content-Embedded Tool Call Parser（2027-01-01 根因修）
 *
 * 某些 provider（zai GLM / openrouter deepseek 等）的模型偶爾不走原生
 * tool_calls，直接把工具呼叫寫在 content 裡，例如：
 *
 *   qa_record_save
 *   ```html
 *   <arg_key>verdict</arg_key>
 *   <arg_value>pass</arg_value>
 *   ...
 *   </tool_call>
 *   ```
 *
 * 舊版 loop 只看 assistantMsg.tool_calls → 這段整包被當文字送到前端，
 * 呈現成假 HTML / <arg_key> 亂碼。本模組把這類結構化內容解析回真正的
 * tool call（在 loop 邊界防護，不改 provider SDK）。
 *
 * 支援格式（寬容組合）：
 *   - <tool_call>{json}</tool_call>（deepseek/Qwen 常見 JSON 版）
 *   - <tool_call><arg_key>k</arg_key><arg_value>v</arg_value>...</tool_call>（GLM XML 版）
 *   - 沒有 <tool_call> 包裹的裸 arg_key/arg_value 序列
 *   - 前後的 code fence（```html / ```xml / ``` 等）與開頭獨立的工具名一行
 *
 * 安全原則：
 *   - 只有工具名在已知工具清單（knownToolNames）內才轉成真的 tool call
 *   - 解析失敗/未知工具的殘片一律從 content 移除，不外洩原始 XML
 */

const FENCE_OPEN_RE = /^\s*```[^\n]*\n/;
const FENCE_CLOSE_RE = /\n```\s*$/;

/** 移除字串裡的 code fence 標記（只剝標記，不動內容） */
function stripFences(text) {
  return text.replace(FENCE_OPEN_RE, "").replace(FENCE_CLOSE_RE, "");
}

/** arg_value 內容嘗試 JSON（陣列/物件/數字/布林），否則當純字串 */
function coerceArgValue(raw) {
  const t = raw.trim();
  if (!t) return "";
  if (/^(true|false)$/.test(t)) return t === "true";
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if ((t.startsWith("[") && t.endsWith("]")) || (t.startsWith("{") && t.endsWith("}"))) {
    try { return JSON.parse(t); } catch { /* 退回字串 */ }
  }
  return raw;
}

/** 解析 <arg_key>/<arg_value> 序列成 object */
function parseArgKeyValue(block) {
  const obj = {};
  const re = /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g;
  let m;
  let count = 0;
  while ((m = re.exec(block)) !== null) {
    const key = m[1].trim();
    if (!key) continue;
    obj[key] = coerceArgValue(m[2]);
    count++;
  }
  return count > 0 ? obj : null;
}

/** 解析單一 tool call 區塊（tool_call 標籤內或裸序列）成 {name, args}；失敗回 null */
function parseOneBlock(inner, precedingText) {
  let name = null;
  let args = null;

  const trimmed = inner.trim();
  if (!trimmed) return null;

  // 形式 A：JSON 物件（{"name": "...", "arguments": {...}} 或直接 {...}）
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const j = JSON.parse(trimmed);
      if (j && typeof j === "object") {
        if (typeof j.name === "string") {
          name = j.name;
          args = j.arguments && typeof j.arguments === "object" ? j.arguments : (j.parameters || null);
        } else if (typeof j.tool === "string") {
          name = j.tool; args = j.arguments || null;
        } else {
          return null; // 一般 JSON 內容，不是工具呼叫
        }
      }
    } catch { return null; }
  } else {
    // 形式 B：XML arg_key/arg_value
    const parsed = parseArgKeyValue(trimmed);
    if (!parsed) return null;
    args = parsed;
  }

  // 工具名：JSON 版已取；XML 版先看 inner 開頭的裸名一行，再看前方緊鄰文字
  if (!name) {
    const headMatch = trimmed.match(/^[`*_\s]*([A-Za-z_][A-Za-z0-9_-]*)[`*_\s;:.]*\r?\n(?=<arg_key>)/);
    if (headMatch) {
      name = headMatch[1];
    } else {
      const tail = (precedingText || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
      const m = tail.match(/^[`*_\s]*([A-Za-z_][A-Za-z0-9_-]*)[`*_\s;:.]*$/);
      if (!m) return null;
      name = m[1];
    }
  }
  if (!name) return null;
  return { name, args: args || {} };
}

/**
 * 從 content 萃取內嵌工具呼叫。
 * @param {string} content - LLM 回應 content
 * @param {string[]|null} [knownToolNames] - 已註冊工具名清單（有給時未知工具不執行、只清殘片）
 * @returns {{ calls: Array<{id:string,type:'function',function:{name:string,arguments:string}}>, content: string, leaked: boolean }}
 *   calls：可執行的 tool call（OpenAI 相容形狀）；content：清完殘片的淨化內容；
 *   leaked：原始 content 是否含工具呼叫 markup（供 log）
 */
export function extractContentToolCalls(content, knownToolNames = null) {
  const out = { calls: [], content: content || "", leaked: false };
  if (!content || typeof content !== "string") return out;
  if (!/<arg_key>|<\/?tool_call>/.test(content)) return out;
  out.leaked = true;

  const known = Array.isArray(knownToolNames) ? new Set(knownToolNames) : null;
  const calls = [];
  const removals = []; // {start, end} 要從 content 移除的區段

  // 1) <tool_call>...</tool_call> 區塊（寬容大小寫、允許殘缺閉合）
  const tcRe = /<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/gi;
  let m;
  while ((m = tcRe.exec(content)) !== null) {
    const parsed = parseOneBlock(stripFences(m[1]), content.slice(0, m.index));
    const start = m.index;
    const end = m.index + m[0].length;
    if (parsed && (!known || known.has(parsed.name))) {
      calls.push({ name: parsed.name, args: parsed.args });
      removals.push({ start, end });
    } else {
      // 未知工具/解析失敗：整段移除（不外洩），不執行
      removals.push({ start, end });
    }
  }

  // 2) 裸 arg_key/arg_value 序列（沒有 tool_call 包裹；只在還沒涵蓋的區域找）
  let remaining = content;
  const covered = removals.slice().sort((a, b) => a.start - b.start);
  const holes = [];
  let cursor = 0;
  for (const r of covered) { holes.push([cursor, r.start]); cursor = r.end; }
  holes.push([cursor, content.length]);
  for (const [hs, he] of holes) {
    const seg = content.slice(hs, he);
    if (!/<arg_key>/.test(seg)) continue;
    // 抓連續的 arg 序列（含前後 fence 標記與緊鄰的工具名一行）
    const seqRe = /(?:```[^\n]*\n)?\s*(?:[A-Za-z_][A-Za-z0-9_-]*\s*\n)?((?:[ \t]*(?:<arg_key>[\s\S]*?<\/arg_key>\s*<arg_value>[\s\S]*?<\/arg_value>)[ \t]*\r?\n?)+)/g;
    let sm;
    while ((sm = seqRe.exec(seg)) !== null) {
      const parsed = parseOneBlock(sm[1], seg.slice(0, sm.index));
      const absStart = hs + sm.index;
      const absEnd = absStart + sm[0].length;
      if (parsed && (!known || known.has(parsed.name))) {
        calls.push({ name: parsed.name, args: parsed.args });
      }
      removals.push({ start: absStart, end: absEnd });
    }
  }

  if (removals.length === 0) return out;

  // 3) 組裝淨化 content + 清理孤兒（殘缺的單個 arg_key/arg_value 標籤、孤兒 fence）
  let cleaned = "";
  let c2 = 0;
  for (const r of removals.slice().sort((a, b) => a.start - b.start)) {
    if (r.start < c2) continue; // 重疊跳過
    cleaned += content.slice(c2, r.start);
    c2 = r.end;
  }
  cleaned += content.slice(c2);
  // 殘片掃尾：孤兒標籤、空 fence、工具名獨行 + fence 的空組合
  cleaned = cleaned
    .replace(/<\/?tool_call>/gi, "")
    .replace(/<arg_key>[\s\S]*?(?:<\/arg_key>|$)/gi, "")
    .replace(/<arg_value>[\s\S]*?(?:<\/arg_value>|$)/gi, "")
    .replace(/^\s*```[^\n]*\n\s*```\s*$/gm, "")
    .replace(/^[ \t]*```[ \t]*$/gm, "");
  // 工具名獨行（緊鄰被移除區塊留下的裸名一行）— 只在 calls 有比對到時清同名行
  for (const c of calls) {
    cleaned = cleaned.replace(new RegExp(`^[ \\t]*${c.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*$\\n?`, "m"), "");
  }
  cleaned = cleaned.replace(/\n{3,}/g, "\n\n").trim();

  out.calls = calls.map((c, i) => ({
    id: `contenttc-${Date.now().toString(36)}-${i}`,
    type: "function",
    function: { name: c.name, arguments: JSON.stringify(c.args) },
  }));
  out.content = cleaned;
  return out;
}

/**
 * 最後一道防線：content 沒有可解析的工具呼叫，但含疑似 markup 殘片
 * → 全部剝掉，回傳乾淨文字（若清完為空回 fallbackMessage）。
 */
export function scrubToolCallFragments(text, fallbackMessage = "⚠️ AI 回應格式異常（偵測到未完成的工具呼叫片段），已過濾。原始回應請見執行記錄。") {
  if (!text || typeof text !== "string") return text;
  if (!/<arg_key>|<arg_value>|<tool_call>/.test(text)) return text;
  const cleaned = text
    .replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/gi, "")
    .replace(/<arg_key>[\s\S]*?(?:<\/arg_key>|$)/gi, "")
    .replace(/<arg_value>[\s\S]*?(?:<\/arg_value>|$)/gi, "")
    .replace(/<\/?(?:tool_call|arg_key|arg_value)>/gi, "")
    .replace(/^\s*```[^\n]*\n\s*```\s*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned || fallbackMessage;
}
