/**
 * Domain Agent Registry — Coding A2A 的核心調度層
 *
 * 每個 domain agent 在這裡註冊：
 *   - crewId（對應 data/crews/*.json）
 *   - agentId（URL path identifier，如 "architect"、"helpdesk"）
 *   - contextProviders（dispatch 時要載入哪些 context）
 *   - tools（agent 可用的工具）
 *   - maxTurns（agent loop 最大輪數）
 *
 * 外部 A2A route 和內部 /api/coding-crew/chat 都透過這裡 dispatch。
 */

import { readFile } from "fs/promises";
import { existsSync, readFileSync as readSync } from "fs";
import { resolve, join } from "path";
import { fileURLToPath } from "url";
import { dirname } from "path";
import { SECURITY_RULES } from "./security-rules.mjs";
import { A2A_PROTOCOL_VERSION } from "./a2a-constants.mjs";
import { DATA_HOME } from "../data-home.mjs";
import { loadWorkspaceMounts } from "./workspace-mounts.mjs";
import { getModuleCrew } from "./module-registry.mjs"; // 2026-10-13：動態 module agent 判定（見 getAgent）

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PAAW_ROOT = resolve(__dirname, "../../../..");
const CREWS_DIR = resolve(DATA_HOME, "crews");

// ── Crew cache (keyed by crewId only; project overrides merged at call time) ──
const _crewCache = {};

async function loadCrew(crewId, projectDir = null) {
  // 2026-10-09：module registry 優先（firmware crew 在 packages/modules/*/crews/）
  const { resolveCrew } = await import("./module-registry.mjs");
  const modResolved = resolveCrew(crewId, projectDir);
  if (modResolved.crew) return modResolved.crew;

  // fallback：user crew（data/crews）+ .paaw 顯示欄位疊加
  let crew = _crewCache[crewId];
  if (!crew) {
    const crewFile = join(CREWS_DIR, `${crewId}.json`);
    if (!existsSync(crewFile)) return null;
    try {
      crew = JSON.parse(readSync(crewFile, "utf-8"));
      _crewCache[crewId] = crew;
    } catch (err) {
      console.error(`[DomainAgent] Failed to load crew ${crewId}:`, err.message);  // nosemgrep: unsafe-formatstring
      return null;
    }
  }
  if (!crew) return null;

  // user crew 的 project 顯示覆蓋（title/imageUrl 等；非治理欄位）
  if (projectDir) {
    const { readProjectOverride } = await import("./module-registry.mjs");
    const projectOverride = readProjectOverride(crewId, projectDir);
    if (projectOverride) {
      const { rolePrompt, toolGroups, toolsDeny, ...displayOnly } = projectOverride; // eslint-disable-line no-unused-vars
      return { ...crew, ...displayOnly, id: crewId };
    }
  }

  return crew;
}

/** Clear crew cache (for hot-reload during dev) */
export function clearCrewCache() {
  for (const k of Object.keys(_crewCache)) delete _crewCache[k];
}

// ── Agent Card Builder ──

export function buildAgentCard(agentId, req) {
  const agent = DOMAIN_AGENTS[agentId];
  if (!agent) return null;

  const host = req.headers.host || `localhost:${process.env.PAAW_PORT || 4097}`;
  const protocol = req.headers["x-forwarded-proto"] || "http";
  const baseUrl = `${protocol}://${host}`;

  return {
    // 協定版本與 default card 同源（QA M1）：統一引用 a2a.mjs 的常數，避免兩處漂移
    protocolVersion: A2A_PROTOCOL_VERSION,
    name: agent.name,
    description: agent.description,
    url: `${baseUrl}/a2a/${agentId}`,
    version: "1.0.0",
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: true,
      ...(agent.requiresVision ? { vision: true } : {}), // Phase 3（2026-08-30）：requiresVision → 派工自動配 vision model
    },
    defaultInputModes: ["text"],
    defaultOutputModes: ["text"],
    skills: agent.skills || [],
    authentication: { schemes: ["none"] },
  };
}

// ── Domain Agent Definitions ──

const DOMAIN_AGENTS = {
  architect: {
    agentId: "architect",
    crewId: "coding.architect",
    name: "林曉薇 架構師",
    description: "Architecture/Risk Agent — 分析架構、制定技術決策、規劃模組邊界",
    contextProviders: ["project", "decisions", "codeIntelligence"],
    tools: null, // null = use default agent loop tools (read_file, write_file, etc.)

    skills: [
      {
        id: "architect-review",
        name: "架構審查",
        description: "分析現有架構，找出設計缺陷和改進空間",
        tags: ["architecture", "review", "adr"],
      },
      {
        id: "architect-decide",
        name: "技術決策",
        description: "制定技術決策並記錄 ADR",
        tags: ["architecture", "decision", "adr"],
      },
      {
        id: "architect-plan",
        name: "架構規劃",
        description: "規劃模組邊界、依賴關係、分層策略",
        tags: ["architecture", "planning"],
      },
    ],
  },

  helpdesk: {
    agentId: "helpdesk",
    crewId: "coding.helpdesk",
    name: "小春 林 Helpdesk",
    description: "Helpdesk/Support Agent — 解決技術問題、排查 bug、操作指引",
    contextProviders: ["helpdesk"],
    tools: null,

    skills: [
      {
        id: "helpdesk-support",
        name: "技術支援",
        description: "解決技術問題、排查錯誤、提供修復建議",
        tags: ["support", "debug", "faq"],
      },
      {
        id: "helpdesk-guide",
        name: "操作指引",
        description: "引導使用者完成系統設定和配置",
        tags: ["support", "guide", "setup"],
      },
    ],
  },

  developer: {
    agentId: "developer",
    crewId: "coding.developer",
    name: "普里亞·夏爾馬 Developer",
    description: "Coding Agent — 實作功能、修 bug、refactor、全端開發",
    contextProviders: ["project", "decisions", "codeIntelligence"],
    tools: null,

    skills: [
      {
        id: "dev-implement",
        name: "功能實作",
        description: "根據需求實作新功能、API、UI組件",
        tags: ["coding", "implementation", "feature"],
      },
      {
        id: "dev-fix",
        name: "Bug 修復",
        description: "排查、定位、修復程式 bug",
        tags: ["coding", "bugfix", "debug"],
      },
      {
        id: "dev-refactor",
        name: "重構",
        description: "改善程式碼結構、可讀性、效能",
        tags: ["coding", "refactor", "quality"],
      },
    ],
  },

  tester: {
    agentId: "tester",
    crewId: "coding.tester",
    name: "迪維雅·雷迪 Test Agent",
    description: "Test Agent — 撰寫測試、執行測試、回報結果",
    contextProviders: ["project", "decisions", "codeIntelligence"],
    tools: null,

    skills: [
      {
        id: "test-write",
        name: "撰寫測試",
        description: "根據功能邏輯撰寫單元測試、整合測試、E2E 測試",
        tags: ["test", "unit", "integration", "e2e"],
      },
      {
        id: "test-run",
        name: "執行測試",
        description: "跑測試套件、分析覆蓋率、回報失敗",
        tags: ["test", "run", "coverage"],
      },
    ],
  },

  "doc-writer": {
    agentId: "doc-writer",
    crewId: "coding.doc-writer",
    name: "梅根·布魯克斯 Document Agent",
    description: "Document Agent — 撰寫 README、API docs、changelog、架構文件",
    contextProviders: ["project", "decisions", "codeIntelligence"],
    tools: null,

    skills: [
      {
        id: "doc-readme",
        name: "撰寫 README",
        description: "撰寫和更新專案 README",
        tags: ["doc", "readme"],
      },
      {
        id: "doc-changelog",
        name: "更新 Changelog",
        description: "根據 git log 和 action log 更新 changelog",
        tags: ["doc", "changelog"],
      },
    ],
  },

  qa: {
    agentId: "qa",
    crewId: "coding.qa",
    name: "武大安 QA Agent",
    description: "QA Agent — Code Review、測試覆蓋率、規格驗證、品質閘門",
    contextProviders: ["project", "decisions", "codeIntelligence"],
    tools: null,

    skills: [
      {
        id: "qa-review",
        name: "Code Review",
        description: "審查程式碼品質、找出潛在問題",
        tags: ["qa", "review", "quality"],
      },
      {
        id: "qa-coverage",
        name: "覆蓋率分析",
        description: "分析測試覆蓋率、找出未覆蓋的路徑",
        tags: ["qa", "coverage", "test"],
      },
    ],
  },

  em: {
    agentId: "em",
    crewId: "coding.em",
    name: "陳哲宇 EM 大總管",
    description: "Engineering Manager — 工作規劃、團隊調度、品質把關、夜間自動調度",
    contextProviders: ["project", "decisions", "codeIntelligence"],
    tools: null,
    maxTurns: 20,

    skills: [
      {
        id: "em-dispatch",
        name: "自動調度",
        description: "分析現況，規劃工作清單，派工給團隊",
        tags: ["em", "planning", "dispatch"],
      },
      {
        id: "em-report",
        name: "狀態報告",
        description: "讀取 action log 和 git status，報告專案現況",
        tags: ["em", "report", "status"],
      },
    ],
  },
  rm: {
    agentId: "rm",
    crewId: "coding.rm",
    name: "Release Manager 負責人",
    description: "Release Manager — 審證據不審碼，評估風險，批准/退回上線",
    contextProviders: ["project", "decisions", "codeIntelligence"],
    tools: null,
    maxTurns: 15,
    skills: [
      {
        id: "rm-review",
        name: "證據審查",
        description: "讀取 release 證據包，評估是否可安全上線",
        tags: ["rm", "evidence", "risk"],
      },
      {
        id: "rm-risk",
        name: "風險評估",
        description: "分析變更的影響面與回滾方案",
        tags: ["rm", "risk", "rollback"],
      },
    ],
  },
  handover: {
    agentId: "handover",
    crewId: "coding.handover",
    name: "交接導覽員",
    description: "Handover Specialist — 讓新工程師或新 AI agent 快速接手 release unit",
    contextProviders: ["project", "decisions", "codeIntelligence"],
    tools: null,
    maxTurns: 15,
    skills: [
      {
        id: "handover-brief",
        name: "交接簡報",
        description: "產出專案全貌：做什麼、為什麼、現况、怎麼接手",
        tags: ["handover", "onboarding"],
      },
    ],
  },
  ops: {
    agentId: "ops",
    crewId: "coding.ops",
    name: "維運值班工程師",
    description: "Operations/Troubleshooting — runbook 維護、線上診斷、修復指引",
    contextProviders: ["project", "decisions"],
    tools: null,
    maxTurns: 15,
    skills: [
      {
        id: "ops-diagnose",
        name: "事故診斷",
        description: "讀 log 和 runbook，定位問題，給修復步驟",
        tags: ["ops", "diagnose", "runbook"],
      },
      {
        id: "ops-runbook",
        name: "Runbook 生成",
        description: "為常見事故生成可執行的排障指南",
        tags: ["ops", "runbook"],
      },
    ],
  },
};

// ── Public API ──

/** Get agent definition by agentId */
export function getAgent(agentId) {
  const a = DOMAIN_AGENTS[agentId];
  if (a) return a;
  // 🕴️ secret module（2026-10-03）：secret.* 直接對應同名 crew — 動態分類生成的 agent 免註冊即用
  if (agentId && agentId.startsWith("secret.") && /^[a-z][a-z0-9.-]*$/.test(agentId)) {
    return { agentId, crewId: agentId, secret: true, contextProviders: [], tools: null, skills: [] };
  }
  // 📊 pm module（2026-10-03）：pm.* 直接對應同名 crew — 動態專案生成的 agent 免註冊即用
  if (agentId && agentId.startsWith("pm.") && /^[a-z][a-z0-9.-]*$/.test(agentId)) {
    return { agentId, crewId: agentId, pm: true, contextProviders: [], tools: null, skills: [] };
  }
  // 🛡️ 通用 module agent（2026-10-13）：<module>.<name>（如 sre.*）→ crewId = agentId，免註冊即用。
  // 與 pm.*/secret.* 的差別：這裡要求「該 crew 真的存在」（firmware packages/modules/*/crews 或 data/crews），
  // 才放行 — 避免任何含點的亂字串都被當成 agent。
  if (agentId && /^[a-z][a-z0-9-]*\.[a-z][a-z0-9.-]*$/.test(agentId)) {
    const crewExists = !!getModuleCrew(agentId) || existsSync(join(CREWS_DIR, `${agentId}.json`));
    if (crewExists) return { agentId, crewId: agentId, dynamic: true, contextProviders: [], tools: null, skills: [] };
  }
  return null;
}

/** List all registered agents */
export function listAgents() {
  return Object.values(DOMAIN_AGENTS);
}

/** Resolve agentId from crewId (for internal dispatch) */
export function getAgentByCrewId(crewId) {
  for (const agent of Object.values(DOMAIN_AGENTS)) {
    if (agent.crewId === crewId) return agent;
  }
  return null;
}

/** Load crew data (rolePrompt, chatConfig, etc.) */
export async function getCrewData(crewId) {
  return loadCrew(crewId);
}

/**
 * Build system prompt for an agent — crew rolePrompt + context providers
 * @param {string} agentId
 * @param {Object} opts - { cwd, clientContext }
 * @returns {Promise<string>}
 */
/** Work summary 通用格式（2027-01-02 Fleming）— 所有 coding.* crew 的完成回報共用版型，內容各crew不同、格式一致 */
export const WORK_SUMMARY_FORMAT_BLOCK = `\n## ⚠️ 工作回報格式（全 crew 共用，2027-01-02 Fleming）\n\n### 第一步：先判斷這則訊息的意圖\n- 使用者叫你做事（開始 / go / 做 TASK-xxx / 指派工作）→ **直接開工**：用工具讀檔→實作→驗證→commit，做完才回報。**不要回報進度表、不要向使用者描述現況、不要再問「要開始嗎」**。\n- 使用者在問狀態/進度 → 才用下面的回報格式簡短回答。\n- 對話史裡曾經問過進度 ≠ 現在還在問進度；永遠以最新一則使用者訊息為準。\n- 只有真正需要人類決策的分歧才提問；「要不要開始」不算分歧。\n\n回覆是給人看的：內容依你的職責而定，但格式要一致、讓人**掃一眼就懂**。\n\n### 小事 / 單一修改\n兩三句話講結果就好（做了什麼、驗證結果）。\n\n### 完成報告（一個以上工作項目）— 固定模板\n\n開頭一行給結論，每個工作項目（task / issue / 任務）一個區塊：\n\n\`\`\`\n阿明您好，TASK-xxx（＋其他項目）已完成並 commit（\`hash\`）。\n\n**✅ TASK-053 — 一句話標題**\n- 改了什麼：一兩句（抽升/新增/修正…）\n- 使用者看到什麼：入口、行為、位置脈絡（bullet 各一行）\n- 手法重點：有取捨或特殊決策才寫\n\n**✅ TASK-054 — 一句話標題**\n（同上）\n\n**🔍 驗證**：怎麼驗的（build/測試/實測）、結果、QA/reference id\n**📝 備註**：minor 事項、已知取捨（ADR 編號）、需要人決定的事\n\`\`\`\n\n### 格式鐵律\n- **絕對不要在回覆裡貼程式碼**：不貼檔案內容、函式、diff、SQL、JSON 範例（連「一小段」都不要）。交付物一律寫進檔案，回覆只提路徑與 commit hash。當下沒有寫檔工具可用就回報「未交付、卡在哪」，**不要把程式碼貼進對話當交付**。\n- 每個工作項目用粗體標題行開區塊（\`**✅ TASK-id — 標題**\`），不要多個項目塞同一個段落\n- 短 bullet 優先：一行一個事實；「改了什麼」描述設計與取捨，不是列 code\n- 「驗證」和「備註」永遠獨立成行、放在最後\n- 開頭第一行就給結論（完成 + commit hash），不要先鋪陳\n- 不要貼檔案清單、不要樹狀圖、不要把 tool call 內容覆誦到回覆裡（詳細記錄走各自的記錄工具）\n- 整份回報超過一屏就代表寫錯了；回報是摘要，不是文件\n`;

export async function buildSystemPrompt(agentId, opts = {}) {
  const agent = getAgent(agentId);
  if (!agent) throw new Error(`Unknown agent: ${agentId}`);

  const projDir = opts.cwd ? resolve(opts.cwd) : null;
  const crew = await loadCrew(agent.crewId, projDir);
  if (!crew) throw new Error(`Crew not found: ${agent.crewId}`);

  const parts = [];

  // 0. Current date/time — so agents know what day it is（2026-09-06：時區改動態偵測，不再寫死 Asia/Taipei）
  const _now = new Date();
  const _tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const _offMin = -_now.getTimezoneOffset();
  const _offStr = `UTC${_offMin >= 0 ? "+" : "-"}${String(Math.floor(Math.abs(_offMin) / 60)).padStart(2, "0")}${Math.abs(_offMin) % 60 ? ":" + String(Math.abs(_offMin) % 60).padStart(2, "0") : ""}`;
  const _dateStr = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, "0")}-${String(_now.getDate()).padStart(2, "0")}`;
  const _weekday = ["日", "一", "二", "三", "四", "五", "六"][_now.getDay()];
  const _timeStr = `${String(_now.getHours()).padStart(2, "0")}:${String(_now.getMinutes()).padStart(2, "0")}`;
  parts.push(`=== 當前日期時間 ===\n今天是 ${_dateStr}（星期${_weekday}），時間 ${_timeStr}，時區 ${_tz} (${_offStr})`);

  // 0b. 使用者設定（2026-09-26 Fleming 定調：固定讀 data/user.json — 設定頁「使用者設定」API 同一份，注入所有 agent）
  try {
    const userProfilePath = resolve(DATA_HOME, "user.json");
    if (existsSync(userProfilePath)) {
      const _u = JSON.parse(readSync(userProfilePath, "utf-8"));
      if (_u && (_u.name || _u.intro || _u.style)) {
        parts.push(`=== 使用者資訊 ===\n- 名字：${_u.name || "未知"}\n- 介紹：${_u.intro || ""}\n- 偏好風格：${_u.style || "casual"}`);
      }
    }
  } catch {}

  // 0. If ai-settings/{agentId}/system-prompt.md exists, use it as base prompt
  const aiSettingsPromptPath = resolve(DATA_HOME, "ai-settings", agentId, "system-prompt.md");
  if (existsSync(aiSettingsPromptPath)) {
    try {
      const promptText = readSync(aiSettingsPromptPath, "utf-8").trim();
      if (promptText) parts.push(promptText);
    } catch {}
  }

  // 0c. 使用者偏好（2026-10-09：語氣偏好 — data/crew-preferences.json，結構化注入非自由 prompt）
  try {
    const prefsPath = resolve(DATA_HOME, "crew-preferences.json");
    if (existsSync(prefsPath)) {
      const prefs = JSON.parse(readSync(prefsPath, "utf-8"));
      const pref = prefs[agent.crewId];
      if (pref && typeof pref.tone === "string" && pref.tone) {
        const toneMap = {
          concise: "回答盡量簡潔，重點優先，不重複贅述",
          detailed: "回答可以詳細展開，附背景與脈絡",
          casual: "語氣輕鬆自然，像同事聊天",
          professional: "語氣專業正式，條理分明",
        };
        const toneText = toneMap[pref.tone] || "";
        if (toneText) parts.push(`=== 使用者偏好 ===\n${toneText}`);
      }
    }
  } catch {}

  // 1. Crew rolePrompt (fallback if no ai-settings prompt)
  if (crew.rolePrompt) parts.push(crew.rolePrompt);

  // 1a. Work summary 通用格式（2027-01-02 Fleming）：所有 coding.* crew 注入同一份回報版型
  if (String(crew.id || agent.crewId || "").startsWith("coding.")) {
    parts.push(WORK_SUMMARY_FORMAT_BLOCK);
  }

  // 1b. Expertise & Guardrails (if defined separately on crew JSON)
  if (crew.expertise && crew.expertise.trim()) {
    parts.push(`\n## 專業範圍\n${crew.expertise.trim()}`);
  }
  if (crew.guardrails) {
    const g = crew.guardrails;
    const lines = [];
    if (g.redirectRules && g.redirectRules.trim()) {
      lines.push("\n### 轉介規則");
      lines.push(g.redirectRules.trim());
    }
    if (g.refuseTopics && g.refuseTopics.trim()) {
      lines.push("\n### 拒絕主題");
      lines.push(g.refuseTopics.trim());
    }
    if (lines.length > 0) {
      parts.push(`\n## 護欄\n${lines.join("\n")}`);
    }
  }

  // 1c. Security rules (injected into every agent)
  parts.push(SECURITY_RULES);

  // 2. Context from providers
  const { contextProviders = {} } = await import("./context-providers.mjs");
  for (const providerName of agent.contextProviders) {
    const provider = contextProviders[providerName];
    if (!provider) continue;
    try {
      const ctx = await provider(opts);
      if (ctx) {
        for (const [key, value] of Object.entries(ctx)) {
          if (value) parts.push(`\n## ${key}\n${value}`);
        }
      }
    } catch (err) {
      console.error(`[DomainAgent] Context provider "${providerName}" error:`, err.message);  // nosemgrep: unsafe-formatstring
    }
  }

  // 3. Client context (from UI — active file, selected text)
  if (opts.clientContext?.activeFile) {
    parts.push(`\n## 目前開啟的檔案\n${opts.clientContext.activeFile}`);
    if (opts.clientContext.activeFileContent) {
      parts.push(`\n\`\`\`\n${opts.clientContext.activeFileContent.slice(0, 3000)}\n\`\`\``);
    }
  }

  // 4. Inject skill prompts from project crew skillBindings
  if (projDir) {
    try {
      const { readProjectSkills } = await import("./project-crew.mjs");
      const skillPrompts = readProjectSkills(projDir, agent.crewId);
      if (skillPrompts && skillPrompts.length > 0) {
        const skillSection = skillPrompts.map(s =>
          `### Skill: ${s.name}${s.path ? `\n（源路徑: ${s.path}）` : ""}\n${s.prompt}`
        ).join("\n\n");
        parts.push(`\n## 已掛載技能 (Skills)\n以下是綁定到此 Agent 的技能定義，請在對話中遵循這些規則（skill 定義優先於一般做法）：\n\n${skillSection}`);
      }
    } catch (err) {
      console.error(`[DomainAgent] Skill injection error for ${agent.crewId}:`, err.message);  // nosemgrep: unsafe-formatstring
    }
  }

  // 5. Inject knowledge + workspace reference paths (so agents know what's available)
  try {
    const refPaths = [];

    // Knowledge: just the directory path, don't expand contents
    const knowledgeDir = resolve(DATA_HOME, "knowledge");
    if (existsSync(knowledgeDir)) {
      refPaths.push(`📖 Knowledge (data/knowledge/) — 使用 reference_read(action="list|read|search", source="knowledge") 存取（唯讀）`);
    }

    // Workspace: external dirs from this RU's 📁 File Mounts merged with PAAW global mounts
    try {
      // 2026-12-28（Fleming）：本 RU ＋ PAAW 全域合併（以前只看全域 → 側邊欄加的目錄 RU agent 看不到）
      const wsDirs = loadWorkspaceMounts(projDir);
      if (wsDirs.length) {
        refPaths.push(`📂 Workspace 目錄（使用 reference_read(action="list|read|search", source="workspace", path="...") 存取）：\n${wsDirs.map(d => "  - " + d).join("\n")}`);
      }
    } catch {}

    if (refPaths.length > 0) {
      parts.push(`\n=== \u53c3\u8003\u8cc7\u6599\u8def\u5f91 ===\n${refPaths.join("\n\n")}\n\n\u4f7f\u7528 reference_read tool \u700f\u89bd\u548c\u641c\u5c0b\u4ee5\u4e0a\u8cc7\u6599\u3002\u958b\u767c\u76f8\u4f3c\u529f\u80fd\u6642\uff0c\u5148\u7528 reference_read(action="search", source="knowledge", path="\u95dc\u9375\u5b57") \u641c\u5c0b\u73fe\u6709\u7bc4\u4f8b\u3002`);
    }
  } catch {}

  return parts.join("\n\n");
}

export { DOMAIN_AGENTS };
