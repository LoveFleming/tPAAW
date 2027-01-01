/**
 * MermaidBlock — 在 markdown 聊天裡渲染 ```mermaid 圍欄為圖形（2026-10-23 Fleming）
 *
 * 設計原則：
 * - 只攔 language-mermaid 的 code fence，其他 code block 完全走原路（零風險）
 * - 渲染失敗 → 自動退回原始碼顯示（= 沒有這個功能前的樣子，永不白屏）
 * - mermaid 套件大（~1.5MB）→ dynamic import，第一次真的遇到 mermaid 圍欄才載入
 * - securityLevel: "strict"（mermaid 預設）— 剝除事件綁定，防 XSS
 *
 * 全站接線（5 個點，所有 chat UI 覆蓋）：
 *   MarkdownText（→ AgentSideChat 所有 side chat / TaskBoard / EMDashboard / FeatureMap /
 *     HandoverPanel / IssueTracker / QaRecords / CodeReviewBoardPanel / ProjectMdPage）
 *   ChatMessages（coding app 主聊天 / AppBuilder / AgentConsole）· ChatView（主聊天）
 *   HelpDesk · SkillBuilder · FileViewer
 */
import React, { memo, useEffect, useRef, useState } from "react";

let mermaidPromise: Promise<any> | null = null;

// 2026-11-21 Fleming：圖内字型要跟外面正文一致（原本 monospace 跟 system-ui 正文不搭）
const APP_FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", "Noto Color Emoji", sans-serif';
let uidCounter = 0;

function loadMermaid(): Promise<any> {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid").then((m) => {
      const mermaid = m.default;
      mermaid.initialize({
        startOnLoad: false,
        theme: "neutral",
        securityLevel: "strict",
        // 2026-11-15：parse error 時先清掉 body 暫存 div 再 throw（否則殘留錯誤文字 → 整頁外層多捲軸，Fleming 回報「coding app 被汙染」）
        suppressErrorRendering: true,
        fontFamily: APP_FONT,
        // 2026-10-23 Fleming：圖内文字與 chat 本文同大小（.md-content = text-sm 14px），不突兀
        themeVariables: { fontSize: "14px" },
        // 2026-11-21 Fleming：循序圖原本吃 mermaid 預設 16px，跟正文/其他圖不一致 → 三種文字統一 14px + 同字族
        sequence: {
          useMaxWidth: false,
          actorFontSize: 14, actorFontFamily: APP_FONT,
          messageFontSize: 14, messageFontFamily: APP_FONT,
          noteFontSize: 14, noteFontFamily: APP_FONT,
        },
        // 2026-10-23 Fleming：關掉 useMaxWidth —— mermaid 預設把整張圖縮到容器寬，
        // 寬圖（graph LR 多節點）被壓縮 → 14px 字視覺上劑 6px。改原始尺寸，太寬就横向捲動（跟 code block 同行為）
        flowchart: { useMaxWidth: false },
        class: { useMaxWidth: false },
        state: { useMaxWidth: false },
        er: { useMaxWidth: false },
        journey: { useMaxWidth: false },
        gantt: { useMaxWidth: false },
        pie: { useMaxWidth: false },
        mindmap: { useMaxWidth: false },
        timeline: { useMaxWidth: false },
        gitGraph: { useMaxWidth: false },
      });
      return mermaid;
    }).catch((e) => { mermaidPromise = null; throw e; }); // 載入失敗可重試
  }
  return mermaidPromise;
}

// 2026-11-15：mermaid 12.2.0 的 parse-error 路徑會把 #d<id> 暫存 div 遺留在 document.body
// （throw 發生在 removeTempElements 之前）→ 錯誤文字直接渲染在頁面尾端，最外層多一條捲軸。
// 2026-11-23 fix：只清「自己這塊」的暫存 div — 之前掃除所有 dmmd-*，
// 同頁多圖並發渲染時會把別張圖正在用的暫存 div 刷掉 → "Cannot read properties of null (reading 'getAttribute')"
// （症狀：某張圖 parse 失敗後，隔壁正常圖也跟著掛）。
function sweepStrayMermaidDivs(ownId?: string) {
  if (ownId) {
    document.querySelectorAll(`body > [id="dmmd-${ownId}"], body > [id="dmmd-${ownId}-fix"], body > [id="d${ownId}"]`).forEach((el) => el.remove());
    return;
  }
  document.querySelectorAll('body > [id^="dmmd-"]').forEach((el) => el.remove());
}

// 2026-11-19 Fleming：Prod Spec（spec-fill AI 產的 mermaid）常見地雷 —
// edge label `-->|POST /internal 或 /external/{app_name}\nX-API-Key|` 這種未加引號的 label
// 內含 { } / \n / 斜線等特殊字元 → parse error（Expecting 'SQE', 'DOUBLECIRC'…）。
// 修法：把未加引號的 |label| 與 node[text] 改成加引號版本（" 內部跳成 #quot;、\n → <br/>），
// 之後 { } / 斜線都是合法字元。只在原文 render 失敗時才用品修版重試（原文能用就零改動）。
function mermaidQuoteFixup(code: string): string {
  const esc = (s: string) => s.replace(/"/g, "#quot;").replace(/\\n/g, "<br/>");
  return code.split("\n").map((line) => {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("%%") || /^(classDef|style|class|ac)\b/.test(trimmed)) return line;
    let out = line.replace(/\|([^"|\n]+)\|/g, (_m, s: string) => `|"${esc(s)}"|`); // edge label
    out = out.replace(/([\w-]+)\[([^\]"]*)\]/g, (m, id: string, s: string) =>
      (s.startsWith("/") && s.endsWith("/")) ? m : `${id}["${esc(s)}"]`); // node text（保留 [/.../] 平行四邊形）
    // 2026-11-23：sequenceDiagram 地雷 — participant 別名叫到保留字（Loop/alt/...）
// 會被 langium 當 keyword → parse error（got 'loop'）。品修版只改「actor 位置」的保留字：
// ① participant/actor 宣告的第 2 個 token（ID，非 alias）② signal 線的箭頭兩端 ③ activate/deactivate 對象。
// 冒號後訊息文字、as alias 一律不動。
    const SEQ_RESERVED = /^(loop|alt|opt|par|and|else|critical|option|break|rect|box|autonumber|end|loop)$/i;
    const renameReserved = (w: string) => SEQ_RESERVED.test(w) ? `${w}_` : w;
    if (/^\s*(participant|actor)\s+\S/.test(out)) {
      out = out.replace(/^([ \t]*(?:participant|actor)[ \t]+)(\S+)/, (_m, pre, id) => pre + renameReserved(id));
    } else if (/^\s*(activate|deactivate)\s+\S/.test(out)) {
      out = out.replace(/^([ \t]*(?:activate|deactivate)[ \t]+)(\S+)/, (_m, pre, id) => pre + renameReserved(id));
    } else if (/->>|-->>/.test(out)) {
      const colonIdx = out.indexOf(":");
      const head = colonIdx >= 0 ? out.slice(0, colonIdx) : out;
      const tail = colonIdx >= 0 ? out.slice(colonIdx) : "";
      out = head.replace(/[A-Za-z][\w-]*/g, renameReserved) + tail;
    }
    return out;
  }).join("\n");
}

export const MermaidBlock = memo(function MermaidBlock({ code }: { code: string }) {
  const [svg, setSvg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const idRef = useRef<string>(`mmd-${++uidCounter}`);

  useEffect(() => {
    let alive = true;
    setSvg(null);
    setErr(null);
    sweepStrayMermaidDivs(idRef.current); // 2026-11-23：只清自己 — 全清會誤殺同頁並發渲染中的其他圖
    loadMermaid().then(async (mermaid) => {
      // 2026-11-19：漸進 fallback — 原文先試；parse error 再用品修版（label 加引號）重試，都失敗才退原始碼
      let out: string;
      try {
        out = (await mermaid.render(idRef.current, code)).svg;
      } catch {
        sweepStrayMermaidDivs(idRef.current);
        out = (await mermaid.render(`${idRef.current}-fix`, mermaidQuoteFixup(code))).svg;
      }
      if (alive) setSvg(out);
    }).catch((e: any) => {
      if (alive) setErr(String(e?.message || e));
    }).finally(() => {
      // 成功或失敗都掃一次：mermaid 用同一 id 重渲染時 removeExistingElements 只認 svg 座標，保險起見手動清
      sweepStrayMermaidDivs(idRef.current);
    });
    return () => { alive = false; };
  }, [code]);

  // 失敗 → 退回原始碼（不渲染圖）；成功 → 圖 + 可切原始碼
  if (err && !svg) {
    return (
      <div className="my-2 rounded-lg border border-amber-200 bg-amber-50 p-2">
        <div className="text-[10px] text-amber-600 mb-1">⚠️ Mermaid 渲染失敗（{err.slice(0, 120)}）— 顯示原始碼</div>
        <pre className="text-[11px] font-mono whitespace-pre-wrap text-stone-600">{code}</pre>
      </div>
    );
  }

  return (
    <div className="my-2 rounded-lg border border-stone-200 bg-white p-2 overflow-x-auto relative group">
      <button
        onClick={() => setShowRaw((v) => !v)}
        className="absolute top-1.5 right-1.5 z-10 text-[10px] px-1.5 py-0.5 rounded border border-stone-200 bg-white/90 text-stone-400 hover:text-stone-600 opacity-0 group-hover:opacity-100 transition-opacity"
        title={showRaw ? "顯示圖形" : "顯示原始碼"}
      >{showRaw ? "📊 圖" : "📄 碼"}</button>
      {showRaw || !svg ? (
        <pre className="text-[11px] font-mono whitespace-pre-wrap text-stone-500">{code}</pre>
      ) : (
        <div className="mermaid-svg-wrap [&_svg]:block [&_svg]:mx-auto">
          {/* CSS 錘子：mermaid v12 的 htmlLabel（foreignObject 裡的 span）不吃 themeVariables.fontSize，
              且 SVG text 的 font-size 是 presentation attribute（CSS 優先序最低層）→ !important 一定赢 */}
          <style>{`.mermaid-svg-wrap span, .mermaid-svg-wrap p, .mermaid-svg-wrap div, .mermaid-svg-wrap text, .mermaid-svg-wrap tspan, .mermaid-svg-wrap .messageText, .mermaid-svg-wrap .actor, .mermaid-svg-wrap .noteText, .mermaid-svg-wrap .labelText, .mermaid-svg-wrap .loopText { font-size: inherit !important; font-family: ${APP_FONT} !important; }`}</style>
          <div dangerouslySetInnerHTML={{ __html: svg }} />
        </div>
      )}
    </div>
  );
});

/**
 * HtmlPreviewBlock — 在 markdown 聊天裡渲染 ```html 圍欄為活的 UI 預覽（2026-12-02 Fleming）
 *
 * 設計原則（照抄 MermaidBlock 玩法）：
 * - 只攔 language-html 的 code fence，其他行為不變
 * - sandbox iframe（allow-scripts、無 allow-same-origin）— 裡面跑 JS 但碰不到外層 DOM/storage，防 XSS
 * - 預覽/原始碼切換； iframe 依內容自動長高（postMessage 回報 scrollHeight）
 * 用途：coding agent 規劃階段直接貼 html mockup → Fleming 在 chat UI 當場看到畫面
 */
// ── HTML 偵測/清理（2027-01-01）──
// 根因：agent 把工具呼叫外洩成「```html + <arg_key>…</arg_key>」（不是 HTML），
// 舊版只看圍欄標籤就當 HTML → 預覽框全空白/一堆 XML 文字。
// 改成：① 先驗內容真的是 HTML 才預覽 ② 圍欄語言 tag 寬容（```html/```htm/```HTML/大小寫）
// ③ 圍欄裡前面有說明文字 → 從 <!doctype 或 <html 開始切 ④ 全文純文字裡的完整 HTML doc → 自動補圍欄。
const TOOL_CALL_LEAK_RE = /<\/?(?:tool_call|arg_key|arg_value|function_calls|invoke)\b/i;
const HTML_DOC_RE = /<!doctype\s+html|<html[\s>]/i;
// 真的是 HTML 片段會從這些標籤開始（排除 <arg_key> 這類外洩 XML）
const HTML_TAG_START_RE = /^<(?:!--|!doctype|div|section|main|header|footer|nav|article|aside|table|thead|tbody|tfoot|tr|td|th|ul|ol|li|dl|dt|dd|p|h[1-6]|form|fieldset|legend|button|input|select|option|textarea|label|style|script|svg|canvas|a|img|span|strong|em|b|i|br|hr|link|meta|iframe|pre|code|template|dialog|details|summary|figure|figcaption|video|audio|picture|source|blockquote|body|head|title)\b/i;

/** 從圍欄內容中取出真正的 HTML：開頭是說明文字時，從 <!doctype / <html 切起（2027-01-01） */
export function extractHtml(code: string): string {
  const m = HTML_DOC_RE.exec(code);
  if (m) return code.slice(m.index).trim();
  return code.trim();
}

/** 內容是不是真的 HTML（給預覽防呆用） */
export function looksLikeHtml(code: string): boolean {
  const t = (code || "").trim();
  if (!t) return false;
  if (TOOL_CALL_LEAK_RE.test(t)) return false; // agent 工具呼叫外洩（<arg_key>…）→ 不當 HTML
  if (HTML_DOC_RE.test(t)) return true;
  return HTML_TAG_START_RE.test(t);
}

/**
 * 把訊息裡「沒有圍欄」的完整 HTML 文件包成 ```html 圍欄（2027-01-01）
 * 舊版只有 ```html 圍欄才會被 HtmlPreviewBlock 攔到；agent 直接吐 <!doctype html> 時
 * react-markdown 會把 raw HTML 整段丟掉 → 什麼都看不到。
 * 只在圍欄外偵測完整文件（<!doctype html> 或 <html> 開頭，到 </html> 為止），不碰一般 HTML 片段。
 */
export function fenceBareHtml(md: string): string {
  if (!md || !HTML_DOC_RE.test(md)) return md;
  const lines = md.split("\n");
  const out: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f) {
      const marker = f[1];
      if (!fenceChar) { fenceChar = marker[0]; fenceLen = marker.length; }
      else if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) { fenceChar = ""; fenceLen = 0; }
      out.push(line);
      continue;
    }
    if (!fenceChar && /^\s*(?:<!doctype\s+html|<html[\s>])/i.test(line)) {
      let end = -1;
      for (let j = i; j < lines.length; j++) {
        if (/<\/html\s*>/i.test(lines[j])) { end = j; break; }
      }
      if (end === -1) end = lines.length - 1; // 沒收尾也包到最後（完整文件被截斷）
      out.push("```html");
      out.push(...lines.slice(i, end + 1));
      out.push("```");
      i = end;
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

export const HtmlPreviewBlock = memo(function HtmlPreviewBlock({ code }: { code: string }) {
  // 2027-01-01：進來的是 ```html 圍欄內容 — 先切掉開頭的說明文字、驗是不是真的 HTML
  // ① 非 HTML（agent 包錯/工具呼叫外洩）→ 退回 code block，零預覽 UI ② 空內容 → code block
  // ③ 預覽/原始碼切換跟 MermaidBlock 同款（右上有按鈕，平常不干擾）
  const [showRaw, setShowRaw] = useState(false);
  const [height, setHeight] = useState(360);
  const idRef = useRef<string>(`htmlpv-${++uidCounter}`);

  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (e.data?.type === "htmlpv-height" && e.data?.id === idRef.current && typeof e.data?.h === "number") {
        setHeight(Math.min(Math.max(e.data.h, 240), 2000)); // 240~2000px 夾住，防惡意灌爆；min 240 保證畫面不會扁掉
      }
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, []);

  const html = extractHtml(code || "");
  const isHtml = looksLikeHtml(html);
  if (!isHtml) {
    return <pre className="my-1 text-[11px] font-mono whitespace-pre-wrap text-stone-500">{code}</pre>;
  }

  const srcDoc = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:8px;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;}</style></head><body>${html}<script>(function(){function r(){parent.postMessage({type:'htmlpv-height',id:'${idRef.current}',h:document.documentElement.scrollHeight},'*');}r();setTimeout(r,400);window.addEventListener('load',r);})();</script></body></html>`;

  return (
    <div className="my-2 rounded-lg border border-stone-200 bg-white overflow-hidden relative group">
      <div className="flex items-center justify-between px-2 py-1 border-b border-stone-100 bg-stone-50">
        <span className="text-[10px] text-stone-400">🖥️ UI 預覽（HTML）</span>
        <button
          onClick={() => setShowRaw((v) => !v)}
          className="text-[10px] px-1.5 py-0.5 rounded border border-stone-200 bg-white text-stone-400 hover:text-stone-600"
          title={showRaw ? "顯示畫面" : "顯示原始碼"}
        >{showRaw ? "🖥️ 圖" : "📄 碼"}</button>
      </div>
      {showRaw ? (
        <pre className="text-[11px] font-mono whitespace-pre-wrap text-stone-500 p-2">{html}</pre>
      ) : (
        <iframe
          srcDoc={srcDoc}
          className="w-full border-0 bg-white"
          style={{ height }}
          sandbox="allow-scripts"
          title="HTML preview"
        />
      )}
    </div>
  );
});

/**
 * 任何 <ReactMarkdown components={...}> 都可直接掛的 pre override：
 * ```mermaid fence → MermaidBlock；```html fence → HtmlPreviewBlock；其他 → 原生 <pre>（行為完全不變）
 */
export function mdPreWithMermaid({ children, ...props }: any) {
  const child: any = Array.isArray(children) ? children[0] : children;
  const cls: string = child?.props?.className || "";
  if (/language-mermaid/.test(cls)) {
    const code = String(child?.props?.children ?? "").replace(/\n$/, "");
    return <MermaidBlock code={code} />;
  }
  // 2026-12-02 Fleming：```html 圍欄 → 活 UI 預覽（agent 規劃階段貼 mockup → chat 當場看畫面）
  // 2027-01-01 寬容匹配：```html / ```htm / ```HTML / 語言 tag 前後空白（remark 已 trim，但 class 可能多個）
  if (/language-(?:html?|xhtml)\b/i.test(cls)) {
    const code = String(child?.props?.children ?? "").replace(/\n$/, "");
    return <HtmlPreviewBlock code={code} />;
  }
  return <pre {...props}>{children}</pre>;
}
