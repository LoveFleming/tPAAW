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
