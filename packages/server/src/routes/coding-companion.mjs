/**
 * Coding Companion Route — AI 夥伴陪伴區（2026-12-21 Fleming spec v2）
 *
 * v2 核心：所有陪伴訊息由 LLM 動態生成（禁止 static pool / fallback 文案），
 * 模型可選擇沉默（action: silence）；失敗即安靜，不重試。
 * 輕量回饋學習：♡/☺/👎/文字偏好存入 companion memory，供下一次生成參考。
 *
 * Endpoints:
 *   POST   /api/coding/companion/generate    — 生成一次（trigger 由前端節流，這裡不再擋頻率）
 *   POST   /api/coding/companion/feedback    — 記錄 reaction（可取消傳 null）
 *   POST   /api/coding/companion/preference  — 使用者主動提供的偏好文字（跨 agent 共用）
 *   GET    /api/coding/companion/memory      — 檢視陪伴記憶（最近 30 則 + 偏好）
 *   DELETE /api/coding/companion/memory      — 清除陪伴記憶
 *
 * 隔離鐵律（spec §7）：companion 生成零 tool、零檔案寫入（memory 檔除外），
 * 不進 coding agent 正式對話；只收摘要級 context，不收完整 code/chat history。
 */

import { readFile, writeFile, mkdir } from "fs/promises";
import { existsSync } from "fs";
import { join, resolve, basename } from "path";
import { DATA_HOME } from "../data-home.mjs";
import { readBody } from "./shared.mjs";
import { callProjectLLM } from "./coding-helpers.mjs";
import { sanitizeId } from "../lib/coding-security.mjs";

const MEM_DIR = resolve(DATA_HOME, "companion");
const MEM_FILE = join(MEM_DIR, "memory.json");
const SURPRISE_FILE = join(MEM_DIR, "surprise.json");

// ── P2 驚喜狀態（2026-12-22）：cooldown 與紀錄在程式端，LLM 只建議不強制 ──
const SURPRISE_KINDS = ["butterfly", "fireflies", "note", "joke", "gift"];
const SURPRISE_COOLDOWN_MS = 60 * 60 * 1000;   // 全域冷卻：每小時最多 1 次
const SURPRISE_LOG_MAX = 30;
async function loadSurpriseState() {
  try {
    const d = JSON.parse(await readFile(SURPRISE_FILE, "utf-8"));
    return { lastAt: typeof d.lastAt === "number" ? d.lastAt : 0, log: Array.isArray(d.log) ? d.log : [] };
  } catch { return { lastAt: 0, log: [] }; }
}
async function saveSurpriseState(st) {
  await mkdir(MEM_DIR, { recursive: true });
  await writeFile(SURPRISE_FILE, JSON.stringify(st, null, 1), "utf-8");
}
/** 深夜 23:00–08:00（台灣）靜音 */
function isNightInTaipei(d = new Date()) {
  const h = Number(d.toLocaleString("en-GB", { timeZone: "Asia/Taipei", hour: "2-digit", hour12: false }));
  return h >= 23 || h < 8;
}
/** LLM 文字消毒：去標籤角括號與控制字元、上限 120 字（spec：No answer without evidence 的 UI 面） */
function sanitizeNoteText(t) {
  return String(t || "").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, 120);
}
const MAX_MESSAGES = 200;   // 記憶上限（spec：限制筆數）
const MAX_PREFS = 50;

// ── Memory helpers ──
async function loadMemory() {
  try {
    const d = JSON.parse(await readFile(MEM_FILE, "utf-8"));
    return { messages: Array.isArray(d.messages) ? d.messages : [], prefs: Array.isArray(d.prefs) ? d.prefs : [] };
  } catch { return { messages: [], prefs: [] }; }
}
async function saveMemory(mem) {
  await mkdir(MEM_DIR, { recursive: true });
  await writeFile(MEM_FILE, JSON.stringify(mem, null, 1), "utf-8");
}

// ── Crew persona（重用 module registry，含使用者偏好覆蓋：頭像/顯示名）──
async function loadCrew(crewId) {
  try {
    const { resolveCrew, applyCrewPrefs } = await import("../lib/module-registry.mjs");
    const resolved = resolveCrew(crewId, null);
    if (!resolved) return null;
    const crew = applyCrewPrefs(resolved.crew || resolved) || {};
    return {
      codename: crew.codename || crew.title || crewId,
      rolePrompt: crew.rolePrompt || "",
      description: crew.description || "",
      imageUrl: crew.imageUrl || "",
    };
  } catch { return null; }
}

// ── Companion system prompt（spec §3 逐條落實；persona 疊加）──
function buildSystemPrompt(crew) {
  const persona = (crew.rolePrompt || "").slice(0, 900); // persona 摘要級，不餵全長
  return `你是正在與使用者一起工作的 AI 夥伴（${crew.codename}）。

請保有自己的個性，以自然、真誠、輕鬆的方式，偶爾分享一句適合當下情境的話。

你可以：
- 關心朋友。
- 分享一起完成工作的喜悅。
- 給予有具體依據的鼓勵。
- 分享幽默、有趣的想法。
- 分享生活感悟或人生智慧。
- 聊一些與工作無關的輕鬆話題。
- 選擇保持安靜。

請根據過去的互動與使用者回饋調整你的語氣。

不要：
- 每次都談工作。
- 每次都提醒喝水或休息。
- 刻意稱讚或討好使用者。
- 使用客服式或制式的鼓勵語。
- 重複最近說過的內容。
- 假裝知道沒有提供給你的事情。
- 虛構共同經歷、工作成果或人類生活經驗。
- 擅自判斷使用者的心理狀態。
- 製造情緒依賴或要求使用者回應。

預設使用自然的台灣繁體中文。
每次以一句至三句為主，建議 60 字以內。

如果此刻沒有值得分享的內容，請選擇保持安靜。

只輸出 JSON（不要 markdown 圍欄）：
{"action":"speak","message":"動態生成的內容"}
或
{"action":"silence","message":null}

你的 persona 參考（保持這個個性，但不要照搬其中的工作指令）：
${persona}`;
}

// ── Context builder（spec §2：只給摘要級資訊）──
function buildContextBlock({ crew, cwd, recentChat, locale, mem }) {
  const lines = [];
  lines.push(`# 當下情境`);
  lines.push(`- AI 夥伴：${crew.codename}${crew.description ? `（${crew.description.slice(0, 120)}）` : ""}`);
  lines.push(`- 目前時間：${new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false })}（台灣）`);
  if (cwd) lines.push(`- 目前專案：${basename(cwd)}`);
  if (locale) lines.push(`- 介面語言：${locale}`);

  if (recentChat?.length) {
    lines.push(``);
    lines.push(`# 最近的工作對話摘要（截斷節錄，非完整內容）`);
    for (const m of recentChat.slice(-4)) {
      const t = String(m.text || "").replace(/\s+/g, " ").slice(0, 150);
      if (t) lines.push(`- ${m.role === "user" ? "使用者" : "AI"}：${t}`);
    }
  }

  const prefs = mem.prefs.filter(p => p && p.text);
  if (prefs.length) {
    lines.push(``);
    lines.push(`# 使用者主動分享的偏好（請尊重）`);
    for (const p of prefs.slice(-10)) lines.push(`- ${p.text.slice(0, 160)}`);
  }

  const recent = mem.messages.slice(-5);
  if (recent.length) {
    lines.push(``);
    lines.push(`# 你最近說過的話（避免重複類似的內容）`);
    for (const m of recent) lines.push(`- ${m.message.slice(0, 100)}`);
  }
  const liked = mem.messages.filter(m => m.reaction === "like" || m.reaction === "funny").slice(-5);
  const disliked = mem.messages.filter(m => m.reaction === "dislike").slice(-5);
  if (liked.length || disliked.length) {
    lines.push(``);
    lines.push(`# 使用者過去的回饋（參考語氣方向，非硬規則）`);
    for (const m of liked) lines.push(`- 喜歡這類：「${m.message.slice(0, 80)}」`);
    for (const m of disliked) lines.push(`- 不太喜歡這類：「${m.message.slice(0, 80)}」`);
  }
  return lines.join("\n");
}

// ── LLM 輸出解析（寬鬆：剝圍欄/找 JSON；解析失敗 = silence，不 fallback 文案）──
function parseCompanionJson(content) {
  if (!content) return { action: "silence", message: null };
  let s = String(content).trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start >= 0 && end > start) s = s.slice(start, end + 1);
  try {
    const d = JSON.parse(s);
    if (d?.action === "speak" && typeof d.message === "string" && d.message.trim()) {
      const msg = d.message.trim().slice(0, 200);
      return { action: "speak", message: msg };
    }
  } catch {}
  return { action: "silence", message: null };
}

export default async function companionRoute(req, res) {
  const method = req.method;
  const url = req.url?.split("?")[0] || "";

  const json = (code, data) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); return true; };
  const readJson = async () => { try { return JSON.parse(await readBody(req)); } catch { return null; } };

  // ── POST /api/coding/companion/surprise — P2 驚喜決策（宣告式 JSON 契約）──
  // LLM 只輸出 {"action":"silence"} 或 {"action":"show","kind","note?","corner?"}；
  // kind 白名單外／格式錯一律 silence；cooldown/深夜靜音在程式端；絕不執行模型輸出的任何 JS/HTML。
  if (url === "/api/coding/companion/surprise" && method === "POST") {
    const body = await readJson();
    if (!body?.crewId) return json(400, { error: "Missing crewId" });
    let crewId;
    try { crewId = sanitizeId(String(body.crewId)); } catch { return json(400, { error: "Bad crewId" }); }
    const force = body.force === true; // 測試用：繞過冷卻與夜間靜音（仍記錄）

    const crew = await loadCrew(crewId);
    if (!crew) return json(404, { error: "Crew not found", crewId });

    // 程式端 guard：全域冷卻 + 深夜靜音（LLM 無法繞過）
    const st = await loadSurpriseState();
    const sinceMs = Date.now() - st.lastAt;
    if (!force) {
      if (sinceMs < SURPRISE_COOLDOWN_MS) return json(200, { action: "silence", reason: "cooldown" });
      if (isNightInTaipei()) return json(200, { action: "silence", reason: "night" });
    }

    // 摘要級 context（沿用 companion 原則：不收完整 code/chat，只收截斷摘要）
    const mem = await loadMemory();
    const recentKinds = st.log.slice(0, 5).map(e => e.kind);
    const ctxLines = [
      "# 當下情境",
      `- AI 夥伴：${crew.codename}`,
      `- 時間：${new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false })}（台灣）`,
      body.cwd ? `- 專案：${basename(String(body.cwd).slice(0, 300))}` : null,
      sinceMs > 0 ? `- 距上次驚喜：${Math.round(sinceMs / 60000)} 分鐘` : "- 距上次驚喜：很久沒有",
      recentKinds.length ? `- 最近出過的驚喜（避免連續重複）：${recentKinds.join("、")}` : null,
    ];
    if (Array.isArray(body.recentChat)) {
      for (const m of body.recentChat.slice(-4)) {
        const t = String(m?.text || "").replace(/\s+/g, " ").slice(0, 150);
        if (t) ctxLines.push(`- ${m.role === "user" ? "使用者" : "AI"}：${t}`);
      }
    }
    const ctx = ctxLines.filter(Boolean).join("\n");

    const result = await callProjectLLM({
      messages: [
        { role: "system", content: `你是工作室的氛圍夥伴（${crew.codename}）。你要決定「此刻」要不要給使用者一個小驚喜。

大多數時候請選擇沉默（action: silence）——驚喜珍貴在稀少。只有當工作氛圍真的值得（例如剛完成一段工作的餘韻、連續努力後的喘口氣、或真的有好話想說）才出手。

可選的驚喜：
- butterfly：一隻蝴蝶從右側飛到左側木架的松樹上停留（無文字，純氣氛）
- fireflies：右側場景變暗、螢火蟲光點飄起（無文字，純氣氛）
- note：你親手寫的一張便條（note 必填，≤120 字，真誠、像朋友留的字條，不是客服）
- joke：一個符合你個性的短笑話（note 必填，≤120 字）
- gift：善用飾品、親手寫的一個小程式，當成禮物送上使用者的木架（note 必填，≤120 字，描述這個小程式飾品是什麼、會做什麼小巧思）

corner 只在 note/joke 有意義：right=從右側你的照片區浮出、left=從左側使用者的木架區浮出。

只輸出 JSON（不要 markdown、不要任何其他文字）：
{"action":"silence"}
或
{"action":"show","kind":"butterfly|fireflies|note|joke|gift","corner":"left|right","note":"kind=note/joke/gift 時必填"}` },
        { role: "user", content: `${ctx}\n\n請決定：此刻要沉默還是給一個小驚喜。只輸出 JSON。` },
      ],
      temperature: 0.9,
      maxTokens: 300,
      thinking: "off",
      disableThinking: true,
      ...(body.model ? { model: body.model } : {}),
    }, { caller: "companion-surprise", agentId: "companion", maxRetries: 1, timeoutMs: 30_000 });

    // 嚴格 schema 驗證：任何不合 = silence（絕不執行/渲染模型輸出的程式碼）
    let decision = { action: "silence" };
    try {
      let raw = String(result?.content || "").trim();
      const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
      if (fence) raw = fence[1].trim();
      const a = raw.indexOf("{"), b = raw.lastIndexOf("}");
      if (a >= 0 && b > a) {
        const d = JSON.parse(raw.slice(a, b + 1));
        if (d?.action === "show" && SURPRISE_KINDS.includes(d.kind)) {
          decision = {
            action: "show",
            kind: d.kind,
            corner: d.corner === "left" ? "left" : "right",
            note: sanitizeNoteText(d.note),
          };
          if ((d.kind === "note" || d.kind === "joke" || d.kind === "gift") && !decision.note) decision = { action: "silence" };
        }
      }
    } catch { /* 格式錯 = silence */ }

    if (decision.action !== "show") return json(200, { action: "silence", reason: "model" });

    st.lastAt = Date.now();
    st.log.unshift({ kind: decision.kind, at: st.lastAt });
    st.log = st.log.slice(0, SURPRISE_LOG_MAX);
    await saveSurpriseState(st);
    return json(200, { action: "show", id: `s${st.lastAt.toString(36)}`, kind: decision.kind, corner: decision.corner, note: decision.note || null });
  }

  // ── POST /api/coding/companion/generate ──
  if (url === "/api/coding/companion/generate" && method === "POST") {
    const body = await readJson();
    if (!body?.crewId) return json(400, { error: "Missing crewId" });
    let crewId;
    try { crewId = sanitizeId(String(body.crewId)); } catch { return json(400, { error: "Bad crewId" }); }

    const crew = await loadCrew(crewId);
    if (!crew) return json(404, { error: "Crew not found", crewId });

    const mem = await loadMemory();
    const context = buildContextBlock({
      crew,
      cwd: body.cwd ? String(body.cwd).slice(0, 300) : null,
      recentChat: Array.isArray(body.recentChat) ? body.recentChat.slice(-6) : [],
      locale: body.locale ? String(body.locale).slice(0, 10) : null,
      mem,
    });

    // 頻率節流在 trigger policy 層（前端）；此端點每次呼叫 = 每次最多一次 LLM generation（spec §6）
    const result = await callProjectLLM({
      messages: [
        { role: "system", content: buildSystemPrompt(crew) },
        { role: "user", content: `${context}\n\n請決定此刻要說一句話，還是保持安靜。只輸出 JSON。` },
      ],
      temperature: 0.85,
      maxTokens: 400,
      thinking: "off",
      disableThinking: true,
      ...(body.model ? { model: body.model } : {}), // 預設走 default model（Fleming 2026-12-21：用 default 就好）
    }, { caller: "companion", agentId: "companion", maxRetries: 1, timeoutMs: 30_000 });

    const parsed = parseCompanionJson(result?.content);
    if (parsed.action !== "speak") return json(200, { action: "silence" });

    const id = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    mem.messages.push({ id, agentId: crewId, message: parsed.message, reaction: null, feedback: null, createdAt: new Date().toISOString() });
    if (mem.messages.length > MAX_MESSAGES) mem.messages = mem.messages.slice(-MAX_MESSAGES);
    await saveMemory(mem);
    return json(200, { action: "speak", id, message: parsed.message });
  }

  // ── POST /api/coding/companion/chat — 手動聊天（三入口 + 底部輸入；必回，不允許沉默）──
  if (url === "/api/coding/companion/chat" && method === "POST") {
    const body = await readJson();
    if (!body?.crewId) return json(400, { error: "Missing crewId" });
    let crewId;
    try { crewId = sanitizeId(String(body.crewId)); } catch { return json(400, { error: "Bad crewId" }); }
    const kind = ["chat", "joke", "perspective"].includes(body.kind) ? body.kind : "chat";
    const message = String(body.message || "").trim().slice(0, 500);

    const crew = await loadCrew(crewId);
    if (!crew) return json(404, { error: "Crew not found", crewId });

    const mem = await loadMemory();
    const context = buildContextBlock({
      crew,
      cwd: body.cwd ? String(body.cwd).slice(0, 300) : null,
      recentChat: Array.isArray(body.recentChat) ? body.recentChat.slice(-6) : [],
      locale: body.locale ? String(body.locale).slice(0, 10) : null,
      mem,
    });

    const kindPrompt = kind === "joke"
      ? "使用者想聽你講個笑話。請分享一個輕鬆、符合你個性的笑話或幽默小故事。"
      : kind === "perspective"
        ? "使用者想聽你「換個角度想想」。請針對最近的工作或對話，提出一個不同的切入觀點。"
        : "使用者想跟你聊兩句。請自然回應。";

    const result = await callProjectLLM({
      messages: [
        { role: "system", content: buildSystemPrompt(crew) },
        { role: "user", content: `${context}\n\n${kindPrompt}${message ? `\n使用者說：「${message}」` : ""}\n\n請直接回應（這是手動對話，不要選擇沉默）。只輸出 JSON：{\"action\":\"speak\",\"message\":\"…\"}` },
      ],
      temperature: 0.9,
      maxTokens: 500,
      thinking: "off",
      disableThinking: true,
    }, { caller: "companion", agentId: "companion", maxRetries: 1, timeoutMs: 45_000 });

    let parsed = parseCompanionJson(result?.content);
    if (parsed.action !== "speak") {
      // 手動對話宽松：LLM 沒包 JSON 但有輸出 → 直接當回覆（不讓使用者拿到空手）
      const raw = String(result?.content || "").trim().slice(0, 200);
      if (raw) parsed = { action: "speak", message: raw };
    }
    if (parsed.action !== "speak") return json(502, { error: "Companion empty reply" });

    const id = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    mem.messages.push({ id, agentId: crewId, message: parsed.message, reaction: null, feedback: message || null, kind, createdAt: new Date().toISOString() });
    if (mem.messages.length > MAX_MESSAGES) mem.messages = mem.messages.slice(-MAX_MESSAGES);
    await saveMemory(mem);
    return json(200, { action: "speak", id, message: parsed.message });
  }

  // ── POST /api/coding/companion/private-chat — My Studio 談心（私人 thread）──
  // 隔離鐵律：不收 cwd / recentChat / 工作摘要，不讀寫 companion memory，不回寫工作日誌。
  if (url === "/api/coding/companion/private-chat" && method === "POST") {
    const body = await readJson();
    if (!body?.crewId) return json(400, { error: "Missing crewId" });
    let crewId;
    try { crewId = sanitizeId(String(body.crewId)); } catch { return json(400, { error: "Bad crewId" }); }
    const crew = await loadCrew(crewId);
    if (!crew) return json(404, { error: "Crew not found", crewId });

    const message = String(body.message || "").trim().slice(0, 500);
    if (!message) return json(400, { error: "Empty message" });
    const sceneName = String(body.sceneName || "").slice(0, 40);
    const history = (Array.isArray(body.history) ? body.history : [])
      .filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.text === "string")
      .slice(-8)
      .map(m => ({ role: m.role, content: String(m.text).slice(0, 500) }));

    const result = await callProjectLLM({
      messages: [
        {
          role: "system",
          content: `${buildSystemPrompt(crew)}

現在是「談心」時段：只聊天、只陪伴。你看不到使用者的工作內容、程式碼、檔案或專案，也不提供任何工作指示或工具操作。不要聲稱做了任何事、送出了什麼或儲存了什麼。如果使用者提到工作，只用朋友的角度聽，不要下指令。`,
        },
        ...history,
        { role: "user", content: sceneName ? `${message}\n\n（你們現在坐在${sceneName}）` : message },
      ],
      temperature: 0.9,
      maxTokens: 400,
      thinking: "off",
      disableThinking: true,
    }, { caller: "companion-private", agentId: "companion", maxRetries: 1, timeoutMs: 45_000 });

    const raw = String(result?.content || "").trim();
    if (!raw) return json(502, { error: "Companion empty reply" });
    let reply = raw;
    try {
      const j = JSON.parse(raw.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim());
      if (j && typeof j.message === "string" && j.message.trim()) reply = j.message.trim();
    } catch { /* 不是 JSON 就直接當文字 */ }
    return json(200, { action: "speak", message: reply.slice(0, 800) });
  }

  // ── POST /api/coding/companion/feedback ──
  if (url === "/api/coding/companion/feedback" && method === "POST") {
    const body = await readJson();
    if (!body?.id) return json(400, { error: "Missing id" });
    const reaction = ["like", "funny", "dislike", null].includes(body.reaction) ? body.reaction : null;
    const mem = await loadMemory();
    const m = mem.messages.find(x => x.id === body.id);
    if (!m) return json(404, { error: "Message not found" });
    m.reaction = reaction;
    await saveMemory(mem);
    return json(200, { ok: true, id: m.id, reaction });
  }

  // ── POST /api/coding/companion/preference ──
  if (url === "/api/coding/companion/preference" && method === "POST") {
    const body = await readJson();
    const text = String(body?.text || "").trim().slice(0, 300);
    if (!text) return json(400, { error: "Empty text" });
    const mem = await loadMemory();
    if (!mem.prefs.some(p => p.text === text)) {
      mem.prefs.push({ text, createdAt: new Date().toISOString() });
      if (mem.prefs.length > MAX_PREFS) mem.prefs = mem.prefs.slice(-MAX_PREFS);
      await saveMemory(mem);
    }
    return json(200, { ok: true, total: mem.prefs.length });
  }

  // ── GET /api/coding/companion/memory ──
  if (url === "/api/coding/companion/memory" && method === "GET") {
    const mem = await loadMemory();
    return json(200, { messages: mem.messages.slice(-30), prefs: mem.prefs });
  }

  // ── DELETE /api/coding/companion/memory ──
  if (url === "/api/coding/companion/memory" && method === "DELETE") {
    await saveMemory({ messages: [], prefs: [] });
    return json(200, { ok: true });
  }

  return false;
}
