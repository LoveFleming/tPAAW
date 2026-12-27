/**
 * EMDashboard — Engineering Manager 大總管 Landing Page
 *
 * 佈局：
 *   左側 (60%): EM Chat 對話視窗
 *   全寬 sub-tab：💬 EM Chat | 🏛 派工 Auto Dispatch（CU 狀態 slim bar 在 chat 頂部）
 */
import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import API_BASE from "../api";
import DispatchWizard from "./DispatchWizard";
import ChatMessages from "./ChatMessages"; // kept for reference — EM chat now uses custom rich renderer
import ModelSelector from "./ModelSelector";
import { stableStringify, cn } from "../utils";
import { useI18n } from "../i18n";
import MarkdownText from "./MarkdownText";
import SkillPicker from "./SkillPicker";
import { uiAlertError, uiConfirm } from "./ui/uiFeedback";
// 2026-12-03 Fleming：EM 大總管 chat 輸入列跟其他 chat 完全一致（貼圖/上傳/自動長高）
import ChatInputBar, { type ChatInputBarHandle, type PendingImage, type PendingFile } from "./ChatInputBar";
import { uploadPendingImages, buildUploadedFileBlocks, composeMessageText } from "../utils/chatAttachments";

// 2026-10-17: EM chat 訊息時間戳格式化（事件實際發生時間 → 本地 HH:MM:SS）
const fmtChatTs = (ts?: string) => {
  if (!ts) return "";
  const d = new Date(ts);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("zh-TW", { hour12: false });
};

interface ChatMessage {
  role: string;
  content: string;
  ts?: string;
  _thinking?: boolean;
  _launchTs?: string; // 2026-11-09：派工精靈起動訊息的定位 key（launchDispatchJob 更新同一則）
  _streamId?: string | null;
  _emProgress?: boolean;
  // Rich EM actions — clickable links/buttons embedded in chat
  actions?: ChatAction[];
  images?: string[]; // 使用者貼圖（上傳後 uploads/ 路徑）
  files?: { name: string; size: number }[]; // 使用者上傳文字檔 chip
  reportRef?: string; // e.g. "security", "code-intelligence", "test-intelligence"
}

interface ChatAction {
  label: string; // e.g. "📄報告", "🔧修復", "💻派 Developer"
  type: "openReport" | "dispatchCrew" | "confirmPlan" | "cancelPlan";
  reportId?: string; // for openReport
  crewId?: string; // for dispatchCrew
  prompt?: string; // for dispatchCrew — pre-filled message
  findingIndex?: number; // specific finding to highlight
  planData?: { workList: any[]; situationReport: string }; // for confirmPlan
}

// Pending EM plan state (awaiting user confirmation)
interface PendingPlan {
  workList: any[];
  situationReport: string;
}

interface CodeUnderstandingStep {
  id: string;
  name: string;
  status: "pending" | "running" | "done" | "error" | "skip";
  size?: number;
  error?: string;
  progress?: string; // 2026-09-06：step_progress 即時進度（如「🤖 feature 41/64」）
}

interface EMDashboardProps {
  rootPath: string;
  theme: { bg: string; bgMuted: string; borderLight: string; accent: string; accentBg: string; text: string; accentBorder?: string };
  // Code Understanding (was AI Initialize)
  onStartCodeUnderstanding?: (forceRerun?: boolean) => void;
  codeUnderstanding?: { running: boolean; steps: CodeUnderstandingStep[] };
  // Dispatch to crew with pre-filled message
  onDispatchToCrew?: (crewId: string, message: string) => void;
  // 開 subtask-detail tab 用（AutoDispatchPanel 內嵌）
  openMainTab?: (tab: any) => void;
  adRefreshTrigger?: number;
  model?: string;
  onModelChange?: (m: string) => void;
  /** 2026-09-06 Fleming：外部請求開 CU modal（wizard「開始 Scan」— 只開 modal 不直接跑，先綁 skill）；遞增觸發 */
  cuModalRequest?: number;
  /** 2026-10-16：外部預填輸入框（Release Manager 補強 CTA → 引導派工）；變更時填入並聚焦 */
  prefillMessage?: string;
  /** 2026-10-25 Fleming：派工報告改獨立 tab page — EM 內 📄 / 查看 → / openReport action 改開 dispatch-reports tab（date 可選） */
  onOpenDispatchReports?: (date?: string | null) => void;
}

export default function EMDashboard({ rootPath, theme: tk, onStartCodeUnderstanding, codeUnderstanding, onDispatchToCrew, openMainTab, adRefreshTrigger = 0, model, onModelChange, cuModalRequest = 0, prefillMessage, onOpenDispatchReports }: EMDashboardProps) {
  // 🚀 派工精靈（2026-11-07 Fleming）
  const [showDispatchWizard, setShowDispatchWizard] = useState(false);
  // ── EM Profile (avatar from crew API) ──
  const [emProfile, setEmProfile] = useState<{ codename?: string; imageUrl?: string; emoji?: string }>({});
  useEffect(() => {
    fetch(`${API_BASE}/api/coding-crew/coding.em`).then(r => r.json()).then(d => {
      setEmProfile({ codename: d.codename, imageUrl: d.imageUrl, emoji: d.emoji });
    }).catch(() => {});
  }, []);

  // ── Recent Dispatch (health tasks) ──
    // ── Chat State ──
  const EM_CHAT_ID = "coding.em";
  // 2026-09-20：loadedForRoot 取代 messagesLoaded — RU 切換（rootPath 變）要重載對話。
  // 舊的一次性 flag 載入後永遠 true，換 RU 時不會重載（Fleming 回報：chat 不隨 RU 切換）
  const [loadedForRoot, setLoadedForRoot] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // 2026-10-16：外部預填（補強 CTA 跳入時帶派工指令）— 值變了才套用，套用後聚焦輸入框
  const chatInputRef = useRef<ChatInputBarHandle | null>(null);
  const lastPrefillRef = useRef("");
  useEffect(() => {
    if (prefillMessage && prefillMessage !== lastPrefillRef.current) {
      lastPrefillRef.current = prefillMessage;
      setTimeout(() => { chatInputRef.current?.setText(prefillMessage); chatInputRef.current?.focus(); }, 60);
    }
  }, [prefillMessage]);
  const [loading, setLoading] = useState(false);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const prevMsgLenRef = useRef(0);
  // 2026-08-29: tab 切換保留 scroll — 持續記錄 chat scroll 位置
  const chatScrollTopRef = useRef(0);
  const { t } = useI18n();
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Load persisted EM chat — rootPath 變（換 RU）就重載；載入中又換 RU 的舊回應直接丢掉
  useEffect(() => {
    if (!rootPath || loadedForRoot === rootPath) return;
    let cancelled = false;
    (async () => {
      let msgs: ChatMessage[];
      try {
        const res = await fetch(`${API_BASE}/api/coding-crew/conversations/${encodeURIComponent(EM_CHAT_ID)}?cwd=${encodeURIComponent(rootPath)}`);
        const data = await res.json();
        msgs = data.messages?.length > 0
          ? data.messages
          : [{ role: "assistant", content: "🎖️ 我是陳哲宇 Ethan，EM 大總管。我可以幫你規劃工作、調度 agent、審查進度。\n\n告訴我你想做什麼，或點「🚀 EM 自動調度」讓我自動規劃。", ts: new Date().toISOString() }];
      } catch {
        msgs = [{ role: "assistant", content: "🎖️ 我是陳哲宇 Ethan，EM 大總管。我可以幫你規劃工作、調度 agent、審查進度。\n\n告訴我你想做什麼，或點「🚀 EM 自動調度」讓我自動規劃。", ts: new Date().toISOString() }];
      }
      if (cancelled) return;
      setMessages(msgs);
      setActiveSessionId("active"); // 換 RU 回到 active session（不看舊 RU 的歷史檢視）
      setLoadedForRoot(rootPath);
    })();
    return () => { cancelled = true; };
  }, [rootPath, loadedForRoot]);

  // Save EM chat (debounced) — only when viewing active session，且只存「已載入完成的 RU」
  // （換 RU 空檔不把舊 RU 的 messages 寫進新 rootPath — 防跨 RU 汙染）
  useEffect(() => {
    if (!rootPath || loadedForRoot !== rootPath || messages.length === 0) return;
    if (activeSessionId !== "active") return; // Don't save when viewing history
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(async () => {
      try {
        await fetch(`${API_BASE}/api/coding-crew/conversations/${encodeURIComponent(EM_CHAT_ID)}?cwd=${encodeURIComponent(rootPath)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messages }),
        });
      } catch {}
    }, 2000);
    return () => { if (saveTimerRef.current) clearTimeout(saveTimerRef.current); };
  }, [messages, rootPath, loadedForRoot]);

  // ── Project Status ──
  // Project status state removed — was only for git/unpushed display
  // actionLog/report state removed — Auto Dispatch tab handles both

  // ── EM Sessions (active + history) ──
  const [emSessions, setEmSessions] = useState<{ sessionId: string; title: string; messageCount: number; lastUpdated: string | null; isActive?: boolean }[]>([]);
  const [showSessions, setShowSessions] = useState(false);
  const [activeSessionId, setActiveSessionId] = useState<string>("active");

  const fetchEmSessions = useCallback(async () => {
    if (!rootPath) return;
    try {
      const res = await fetch(`${API_BASE}/api/coding-crew/conversations/${encodeURIComponent(EM_CHAT_ID)}/sessions?cwd=${encodeURIComponent(rootPath)}`);
      const d = await res.json();
      setEmSessions(d.sessions || []);
    } catch {}
  }, [rootPath]);

  // 2026-08-29: 自動派工狀態輪詢 — chat view 頂部 slim bar 顯示進度（cron / 派工頁啟動的也能看到）
  const [adStatus, setAdStatus] = useState<any>(null);
  useEffect(() => {
    if (!rootPath) return;
    let stopped = false;
    const poll = async () => {
      try {
        const res = await fetch(`${API_BASE}/api/coding-auto-dispatch/status?path=${encodeURIComponent(rootPath)}`);
        if (!stopped) setAdStatus(await res.json());
      } catch {}
    };
    poll();
    const id = setInterval(poll, adStatus?.status === "running" ? 4000 : 20000);
    return () => { stopped = true; clearInterval(id); };
  }, [rootPath, adStatus?.status]);

  // 派工結束 5 分鐘內顯示結果 bar
  const adRecentlyFinished = adStatus && adStatus.status !== "running" && adStatus.status !== "never" && adStatus.completedAt
    && (Date.now() - new Date(adStatus.completedAt).getTime()) < 5 * 60 * 1000;

  // 2026-08-29: running 期間把 status events 轉成 chat 進度訊息（cron / 派工頁 / chat 觸發的都看得到）
  const adEventsSeenRef = useRef<number | null>(null);
  const [stopAsked, setStopAsked] = useState(false);
  useEffect(() => {
    const evts: any[] = adStatus?.events || [];
    if (adEventsSeenRef.current !== null && evts.length < adEventsSeenRef.current) {
      adEventsSeenRef.current = null; // 新一輪派工（events 重置）→ 重新計數
    }
    if (adEventsSeenRef.current === null) {
      // 首次觀察：執行中才倒帶（補齊進度）；間置狀態不倒歷史，避免洗版
      adEventsSeenRef.current = adStatus?.status === "running" ? 0 : evts.length;
      if (adEventsSeenRef.current === 0 && evts.length === 0) return;
      if (adEventsSeenRef.current !== 0) return;
    }
    const fresh = evts.slice(adEventsSeenRef.current);
    if (!fresh.length) {
      if (adStatus?.status !== "running") setStopAsked(false);
      return;
    }
    adEventsSeenRef.current = evts.length;

    const agentIcon: Record<string, string> = {
      architect: "🏛️", developer: "💻", tester: "🧪",
      "doc-writer": "📝", qa: "🔬", helpdesk: "🌸",
    };
    // 2026-10-17: 進度訊息帶事件本身的 ts（倒帶補齊也能看到實際發生時間），不是「現在」的時間
    const pending: { content: string; ts?: string }[] = [];
    for (const e of fresh) {
      const m = e.meta || {};
      if (e.type === "task_start") {
        pending.push({ ts: e.ts, content: `▶️ [${m.index ?? "?"}${m.total ? `/${m.total}` : ""}] ${agentIcon[m.agent] || "🔧"} **${m.agent}** 開始執行${m.subtaskId ? ` — ${m.subtaskId}` : ""}` });
      } else if (e.type === "task_done") {
        // 2026-10-17: EM 自決編制結束但 orchestration blocked 時 preview="blocked" — 顯示 ⚠️ 而不是假 ✅
        const blocked = String(e.message || "").trim().toLowerCase() === "blocked";
        pending.push({ ts: e.ts, content: `${blocked ? "⚠️" : "✅"} [${m.index ?? "?"}] **${m.agent}** ${blocked ? "已 blocked（升級人類處理）" : "完成"}${m.subtaskId ? ` — ${m.subtaskId}` : ""}` });
      } else if (e.type === "task_error") {
        // 2026-10-17: task_error 的原因在 data.error（writer 已補進 message）— 空白時也要有 fallback，不要只印「失敗：」
        pending.push({ ts: e.ts, content: `❌ [${m.index ?? "?"}] **${m.agent}** 失敗：${(e.message || "（原因未記錄）").slice(0, 150)}` });
      } else if (e.type === "done") {
        const head = m.interrupted ? t("emDash.dispatchSummaryInterrupted") : t("emDash.dispatchSummaryDone");
        pending.push({ ts: e.ts, content: `${m.interrupted ? "⏹️" : "🏁"} ${head} — 成功 **${m.succeeded ?? 0}** / 失敗 **${m.failed ?? 0}** / 共 ${m.totalTasks ?? 0} 項，統整報告見「自動派工」分頁` });
      } else if (e.type === "info" && e.message) {
        pending.push({ ts: e.ts, content: String(e.message).slice(0, 120) });
      }
    }
    if (pending.length) {
      setMessages(prev => [...prev, ...pending.map(p => ({ role: "assistant", content: p.content, ts: p.ts || new Date().toISOString() } as ChatMessage))]);
      requestAnimationFrame(() => {
        const el = chatScrollRef.current;
        if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 300) el.scrollTop = el.scrollHeight;
      });
    }
    if (adStatus?.status !== "running") setStopAsked(false);
  }, [adStatus]);

  useEffect(() => { fetchEmSessions(); }, [fetchEmSessions]);
  const [emRunning, setEmRunning] = useState(false);
  const [pendingPlan, setPendingPlan] = useState<PendingPlan | null>(null);
  const [showEmContextDebug, setShowEmContextDebug] = useState(false);
  const [emContextDebug, setEmContextDebug] = useState<any>(null);
  const [emAction, setEmAction] = useState(""); // current EM action (thinking vs tool)
  const [emToolLog, setEmToolLog] = useState<{ name: string; args: string; result: string }[]>([]); // ⚡ tool call log
  const [showCUModal, setShowCUModal] = useState(false);
  // 2026-12-01 Fleming：CU 排程（每日定時全量）+ delta 觸發控制
  const [cuSchedule, setCuSchedule] = useState<{ enabled: boolean; time: string; nextRun?: string | null } | null>(null);
  const [cuScheduleSaving, setCuScheduleSaving] = useState(false);

  // ── EM Config ──
  const [emConfig, setEmConfig] = useState<any>(null);
  const [showEmConfig, setShowEmConfig] = useState(false);
  // 📋 派工報告（2026-10-25：改獨立 tab page — modal/state 移除，EM 內按鈕透過 onOpenDispatchReports 跳 tab）
  const [emConfigDirty, setEmConfigDirty] = useState(false);
  const [emProviders, setEmProviders] = useState<any[]>([]); // 2026-09-29：EM model 設定用

  // 2026-09-29 Fleming：em-config 的 model.planning / model.dispatch 加進 UI（原本只能手改檔）
  useEffect(() => {
    fetch(`${API_BASE}/api/models`)
      .then(r => r.json())
      .then(data => { if (data.providers) setEmProviders(data.providers); })
      .catch(() => {});
  }, []);

  const emModelOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string; group: string }> = [
      { value: "", label: "（使用全域預設）", group: "" },
    ];
    for (const p of emProviders) {
      for (const m of (p.models || [])) {
        opts.push({ value: `${p.id}/${m.id}`, label: m.name || m.id, group: p.name });
      }
    }
    return opts;
  }, [emProviders]);

  const fetchEmConfig = useCallback(async () => {
    if (!rootPath) return;
    try {
      const res = await fetch(`${API_BASE}/api/coding-em/config?path=${encodeURIComponent(rootPath)}`);
      const d = await res.json();
      setEmConfig(d);
      setEmConfigDirty(false);
    } catch {}
  }, [rootPath]);

  useEffect(() => { fetchEmConfig(); }, [fetchEmConfig]);

  const patchEmConfig = async (patch: any) => {
    setEmConfig((prev: any) => ({ ...prev, ...patch }));
    setEmConfigDirty(true);
  };

  const patchEmConfigDeep = async (section: string, key: string, value: any) => {
    setEmConfig((prev: any) => {
      if (!prev) return prev;
      const sectionData = prev[section] || {};
      return { ...prev, [section]: { ...sectionData, [key]: value } };
    });
    setEmConfigDirty(true);
  };

  const saveEmConfig = async () => {
    if (!rootPath || !emConfig) return;
    try {
      await fetch(`${API_BASE}/api/coding-em/config?path=${encodeURIComponent(rootPath)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(emConfig),
      });
      setEmConfigDirty(false);
    } catch (e: any) {
      uiAlertError("儲存 EM 設定失敗: " + e.message);
    }
  };

  const resetEmConfig = async () => {
    if (!rootPath) return;
    if (!(await uiConfirm("重置 EM 設定為預設值？", { danger: true }))) return;
    try {
      const res = await fetch(`${API_BASE}/api/coding-em/config/reset?path=${encodeURIComponent(rootPath)}`, { method: "POST" });
      const d = await res.json();
      setEmConfig(d.config);
      setEmConfigDirty(false);
    } catch (e: any) {
      uiAlertError("重置失敗: " + e.message);
    }
  };

  // ── CU step definitions (must match server) ──
  const CU_STEPS = [
    { id: "scan-skeleton", name: "⚙️ 專案骨架（程式解析）", file: "scan-skeleton.json" },
    { id: "scan", name: "🔍 掃描專案結構（語意盤點）", file: "scan.json" },
    { id: "feature-map", name: "🗺️ API Map 前置處理（API-first）", file: "features/FEATURES.json" },
    { id: "api-map", name: "🌐 API Map", file: "api-map.json" }, // API-first（2026-11-01）：marker 檔 api-map.json
    { id: "ui-map", name: "🖥️ UI Map", file: "api-map.json" }, // 2026-11-08：server ui-map 步驟補上（marker 同 api-map，看 cu-status 為準）
    { id: "code-intelligence", name: "🧠 Code Intelligence", file: "code-intelligence/summary.json" },
    { id: "test-intelligence", name: "🧪 Test Intelligence", file: "code-intelligence/test-intelligence.json" },
    { id: "error-codes", name: "🔢 Error Codes", file: "error-codes.json" },
    { id: "c4-model", name: "🏛️ C4 Model", file: "c4-model.json" },
  ];

  // ── Load persisted step statuses when opening Modal ──
  const [persistedSteps, setPersistedSteps] = useState<Array<{ id: string; name: string; status: string; size?: number; error?: string; progress?: string }>>([]);
  // 2026-10-31 Fleming：從沒跑過 CU → 按鈕只顯示「開始掃描」一顆
  // ⚠️ 機械層（code/test-intelligence）開專案就自動跑成 done — 不算「跑過」，否則 learning-space 這種新 import 還是彈兩顆按鈕
  const CU_MECHANICAL_IDS = new Set(["code-intelligence", "test-intelligence", "scan-skeleton"]);
  const cuHasAnyRun = persistedSteps.some(s => (s.status === "done" || s.status === "error") && !CU_MECHANICAL_IDS.has(s.id));
  // ── CU step skill 綁定（PAAW skill 綁到 cu.<stepId>）──
  const [cuSkillBindings, setCuSkillBindings] = useState<Record<string, string[]>>({});
  const [cuSkillNames, setCuSkillNames] = useState<Record<string, string>>({});
  const [cuSkillPickerStep, setCuSkillPickerStep] = useState<string | null>(null);
  // CU lifecycle 原料（cu-status 擴充回傳）— phase 派生用
  const [cuMeta, setCuMeta] = useState<{ hasPaaw: boolean; sourceFiles: number; doneCount: number; codeLastModified?: string | null; staleSteps?: Array<{ id: string; mechanical: boolean; manual?: boolean }>; staleCount?: number } | null>(null);
  const [cuInitBusy, setCuInitBusy] = useState(false);
  const [cuRescanBusy, setCuRescanBusy] = useState(false);
  const [cuRescanMsg, setCuRescanMsg] = useState<string>(""); // "" | "fail" | ✅ 摘要文字
  // 重掃回報：content-addressed diff 摘要（+新增/-消失/~修改；無變更 = model 未重寫，git 零 diff）
  const reportRescan = useCallback(async (r: Response) => {
    if (!r.ok) { setCuRescanMsg("fail"); setTimeout(() => setCuRescanMsg(""), 3000); return; }
    const d = await r.json().catch(() => null);
    const t = d?.ruDiff?.tables;
    if (t) {
      const fmt = (label: string, x?: { added: number; removed: number; modified: number }) =>
        !x || x.added + x.removed + x.modified === 0 ? "" : ` ${label}+${x.added}/-${x.removed}/~${x.modified}`;
      const parts = [fmt("API", t.apis), fmt("feat", t.features), fmt("test", t.tests), fmt("chg", t.changes)].filter(Boolean);
      setCuRescanMsg(parts.length ? `✅ 重掃：${parts.join("，")}` : "✅ 重掃完成 — 無變更（model 未重寫）");
    } else setCuRescanMsg("✅ 已重掃+重建 RU model");
    setTimeout(() => setCuRescanMsg(""), 5000);
  }, []);

  // ── CU lifecycle phase（派生，不存儲）──
  // missing=無 .paaw｜no-code=code 尚少不催（剛建立/剛 import 還沒寫 code）｜ready=該跑｜partial=跑一半｜done=完成
  const CU_NO_CODE_THRESHOLD = 5;
  // ⚠️ no-code 只在 CU 從未跑過時成立（doneCount===0）— 小專案跑完 CU 不該再被叫「先寫 code」（2026-09-06 Fleming）
  const cuPhase: "missing" | "no-code" | "ready" | "partial" | "done" | "stale" | null = cuMeta && rootPath
    ? (cuMeta.doneCount === 0 && cuMeta.sourceFiles < CU_NO_CODE_THRESHOLD ? "no-code"
      : !cuMeta.hasPaaw ? "missing"
      : cuMeta.doneCount >= CU_STEPS.length ? (
          // manual-only stale（人寫文件較舊）不算知識過期 — 進 done + 小字提示（2026-08-22）
          ((cuMeta.staleSteps ?? []).some(s => !s.mechanical && !s.manual) || (cuMeta.staleSteps ?? []).some(s => s.mechanical)) ? "stale" : "done")
      : cuMeta.doneCount > 0 ? "partial"
      : "ready")
    : null;
  const staleMechanical = (cuMeta?.staleSteps ?? []).filter(s => s.mechanical).length;
  const staleManual = (cuMeta?.staleSteps ?? []).filter(s => (s as any).manual).length; // 人寫文件（CU 重跑不會更新）
  const staleSmart = (cuMeta?.staleSteps ?? []).filter(s => !s.mechanical && !(s as any).manual).length;
  // ── CU step skill 綁定：載入 / 儲存 ──
  const loadCuSkillBindings = useCallback(async () => {
    if (!rootPath) return;
    try {
      const res = await fetch(`${API_BASE}/api/coding-project/cu-skills?path=${encodeURIComponent(rootPath)}`);
      if (res.ok) {
        const data = await res.json();
        setCuSkillBindings(data.bindings || {});
      }
      const res2 = await fetch(`${API_BASE}/api/coding-project/skills`);
      if (res2.ok) {
        const data2 = await res2.json();
        const names: Record<string, string> = {};
        for (const sk of data2.skills || []) names[sk.id] = sk.name;
        setCuSkillNames(names);
      }
    } catch {}
  }, [rootPath]);

  const saveCuSkillBinding = useCallback(async (stepId: string, skills: string[]) => {
    setCuSkillBindings(prev => ({ ...prev, [stepId]: skills }));
    try {
      await fetch(`${API_BASE}/api/coding-project/cu-skills?path=${encodeURIComponent(rootPath)}`, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stepId, skills }),
      });
    } catch {}
  }, [rootPath]);

  const loadPersistedSteps = useCallback(async () => {
    if (!rootPath) return [];
    let steps: Array<{ id: string; name: string; status: string; size?: number; error?: string; progress?: string }> = [];
    // 2026-12-02 Fleming：CU 一律不自動觸發 — 只跑每日定時全量（cu-schedule）+ 手動按鈕。
    // 開專案/輪詢都純查狀態，不帶 auto。
    try {
      const res = await fetch(`${API_BASE}/api/coding-project/cu-status?path=${encodeURIComponent(rootPath)}`);
      if (res.ok) {
        const data = await res.json();
        // CU lifecycle 原料（phase 派生用 + staleness）
        setCuMeta({
          hasPaaw: data.hasPaaw !== false,
          sourceFiles: data.sourceFiles ?? 0,
          doneCount: data.doneCount ?? 0,
          codeLastModified: data.codeLastModified ?? null,
          staleSteps: data.staleSteps ?? [],
          staleCount: data.staleCount ?? 0,
        });
        steps = CU_STEPS.map(s => {
          const st = data.steps?.[s.id];
          if (st?.status === "done") {
            return { id: s.id, name: s.name, status: "done", size: st.size };
          } else if (st?.status === "error") {
            return { id: s.id, name: s.name, status: "error", error: st.error };
          } else {
            return { id: s.id, name: s.name, status: "pending" };
          }
        });
        setPersistedSteps(steps);
        return steps;
      }
    } catch {}
    // Fallback: check file existence
    steps = [];
    for (const s of CU_STEPS) {
      try {
        const res = await fetch(`${API_BASE}/api/coding-project/file?path=${encodeURIComponent(rootPath)}&file=${encodeURIComponent(s.file)}`);
        if (res.ok) {
          const content = await res.text();
          if (content.trim() && content.length > 50 && !content.includes("(待補充)") && !content.includes("(auto-detect)")) {
            steps.push({ id: s.id, name: s.name, status: "done", size: content.length });
          } else {
            steps.push({ id: s.id, name: s.name, status: "pending" });
          }
        } else {
          steps.push({ id: s.id, name: s.name, status: "pending" });
        }
      } catch {
        steps.push({ id: s.id, name: s.name, status: "pending" });
      }
    }
    setPersistedSteps(steps);
    return steps;
  }, [rootPath]);

  // ── API Map 分批重跑（2026-12-08 Fleming：504 修正 — 分批生成 + 只重跑失敗批 + timeout 可調）──
  type ApiMapBatch = { index: number; id: string; kind: string; files: number; routes: number; status: string; entries: number; error?: string | null };
  const [apiMapBatches, setApiMapBatches] = useState<ApiMapBatch[] | null>(null);
  const [apiMapBatchMeta, setApiMapBatchMeta] = useState<{ entryCount: number; total: number } | null>(null);
  const [apiMapRerun, setApiMapRerun] = useState<{ running: boolean; msg: string } | null>(null);
  const [apiMapTimeoutMin, setApiMapTimeoutMin] = useState(5);
  const loadApiMapBatches = useCallback(async () => {
    if (!rootPath) return;
    try {
      const res = await fetch(`${API_BASE}/api/coding-project/cu-batches/api-map?path=${encodeURIComponent(rootPath)}`);
      if (res.ok) {
        const d = await res.json();
        setApiMapBatches(d?.state?.batches || null);
        setApiMapBatchMeta(d?.state ? { entryCount: d.state.entryCount ?? 0, total: d.state.batches?.length ?? 0 } : null);
      } else { setApiMapBatches(null); setApiMapBatchMeta(null); }
    } catch { setApiMapBatches(null); setApiMapBatchMeta(null); }
  }, [rootPath]);
  // 開 CU 視窗時載入批次狀態
  useEffect(() => { if (showCUModal && !codeUnderstanding?.running) loadApiMapBatches(); }, [showCUModal, codeUnderstanding?.running, loadApiMapBatches]);
  const rerunApiMapBatches = useCallback(async (batch: "failed" | "all" | number) => {
    if (!rootPath || apiMapRerun?.running) return;
    setApiMapRerun({ running: true, msg: "" });
    try {
      const res = await fetch(`${API_BASE}/api/coding-project/cu-batches/api-map/rerun?path=${encodeURIComponent(rootPath)}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ batch, timeoutMs: Math.max(1, apiMapTimeoutMin) * 60_000 }),
      });
      if (!res.ok || !res.body) { setApiMapRerun({ running: false, msg: `HTTP ${res.status}` }); return; }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          try {
            const d = JSON.parse(line.slice(6));
            if (d.step === "api-map") {
              if (d.error) setApiMapRerun({ running: true, msg: `❌ ${d.error}` });
              else if (d.message) setApiMapRerun({ running: true, msg: d.message });
            }
            if (d.message && String(d.message).includes("complete")) break;
          } catch {}
        }
      }
    } catch (err: any) {
      setApiMapRerun({ running: false, msg: err?.message || String(err) });
      return;
    }
    setApiMapRerun(null);
    await loadApiMapBatches();
    await loadPersistedSteps();
  }, [rootPath, apiMapRerun?.running, apiMapTimeoutMin, loadApiMapBatches, loadPersistedSteps]);

  // 進 dashboard 就載 CU 狀態（auto-popup + 狀態條用）
  useEffect(() => { if (rootPath) loadPersistedSteps(); }, [rootPath]);
  useEffect(() => { if (showCUModal) loadCuSkillBindings(); }, [showCUModal, loadCuSkillBindings]);
  // 2026-12-01：開 CU 視窗時載入每日定時全量排程
  useEffect(() => {
    if (!showCUModal) return;
    fetch(`${API_BASE}/api/coding-project/cu-schedule`).then(r => r.ok ? r.json() : null).then(d => { if (d) setCuSchedule(d); }).catch(() => {});
  }, [showCUModal]);

  // 2026-09-06 Fleming：移除 auto-popup CU modal（ready/missing 自動彈）— 與 onboarding wizard 疊 modal
  // （没 .paaw 的專案進來：wizard 跳 + CU modal 也自動開 → 兩個 z-50 疊畫面全亂）
  // 現在 CU modal 只由：wizard 最後一步「開始 Scan」/頂部按鈕 開啟（2026-09-06 單步重跑按鈕已移除 — 一律整批增量跑）

  // 2026-09-06 Fleming：外部請求開 CU modal（wizard「開始 Scan」）— 只開 modal 不直接跑，讓使用者先綁 skill 再按執行
  const cuModalReqRef = useRef(0);
  useEffect(() => {
    if (cuModalRequest > cuModalReqRef.current) {
      cuModalReqRef.current = cuModalRequest;
      loadPersistedSteps();
      setShowCUModal(true);
    }
  }, [cuModalRequest, loadPersistedSteps]);

  // 2026-09-06 Fleming：CU 開始跑（running false→true）自動開進度 modal — 任何入口（wizard 開始 Scan / 執行 CU 按鈕 / API）都會跳出
  const cuRunningEdge = codeUnderstanding?.running;
  useEffect(() => { if (cuRunningEdge) setShowCUModal(true); }, [cuRunningEdge]);

  // ── When bulk Code Understanding finishes (running false→true→false), refresh persisted steps + code status ──
  const prevRunningRef = useRef(false);
  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    const isRunning = codeUnderstanding?.running;
    if (wasRunning && !isRunning) {
      // 2026-09-04 Fleming：CU bulk 完成 → 自動收起 modal（不然跳去 Features tab 也被 modal 蓋住）
      setShowCUModal(false);
      // Bulk run just finished — merge live step results into persistedSteps first
      // (in case .paaw/ files aren't written yet, we still show what the frontend knows)
      loadPersistedSteps().then(() => { loadCuSkillBindings(); 
        setPersistedSteps(prev => {
          // If loadPersistedSteps returned all pending but we have live results, use live results
          const liveSteps = codeUnderstanding?.steps || [];
          const liveDone = liveSteps.filter(s => s.status === "done");
          if (liveDone.length > 0 && prev.every(s => s.status === "pending")) {
            return liveSteps.map(s => ({ id: s.id, name: s.name, status: s.status, size: s.size, error: s.error }));
          }
          return prev;
        });
      });
    }
    prevRunningRef.current = !!isRunning;
  }, [codeUnderstanding?.running, loadPersistedSteps]);

  // Auto-scroll to bottom instantly (no smooth animation flicker)
  useEffect(() => {
    if (messages.length > prevMsgLenRef.current) {
      // Use direct scrollTop for instant jump, avoid smooth scroll animation
      const el = chatScrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
    prevMsgLenRef.current = messages.length;
  }, [messages]);

  // ── Send chat to EM via A2A ──
  // 2026-12-03 Fleming：改吃 ChatInputBar payload（text + 貼圖 + 文字檔），跟其他 chat 一致
  const sendMessage = async ({ text, images, files }: { text: string; images: PendingImage[]; files: PendingFile[] }) => {
    const msg = text.trim();
    if ((!msg && images.length === 0 && files.length === 0) || loading) return;
    if (adStatus?.status === "running") return; // 派工執行中 input 鎖定

    // 2026-12-03 Fleming：上傳/組訊息走共用 util（single source — 跟 AgentSideChat / CodingIDE 同一份）
    const uploadedPaths = await uploadPendingImages(images);
    const { fileBlocks, fileMeta } = await buildUploadedFileBlocks(files);
    const textPart = composeMessageText(msg, {
      uploadedPaths, fileBlocks, fileMeta,
      defaultFileMsg: t("chat.fileDefaultMsg"),
    });
    if (!textPart) return;

    const userMsg: ChatMessage = {
      role: "user", content: textPart, ts: new Date().toISOString(),
      ...(uploadedPaths.length > 0 ? { images: uploadedPaths } : {}),
      ...(fileMeta.length > 0 ? { files: fileMeta } : {}),
    };
    setMessages(prev => [...prev, userMsg]);
    setLoading(true);

    const ac = new AbortController();
    abortRef.current = ac;

    // Reset tool log
    setEmToolLog([]);
    setEmAction("思考中");

    try {
      const res = await fetch(`${API_BASE}/a2a/em`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: stableStringify({
          jsonrpc: "2.0",
          method: "message/stream",
          params: {
            message: { role: "user", parts: [{ type: "text", text: textPart }, ...uploadedPaths.map(p => ({ type: "image", path: p }))] },
            context: { cwd: rootPath },
            conversationHistory: [...messages, { role: "user", content: textPart }].filter(m => !m._thinking),
            ...(model ? { metadata: { model } } : {}),
          },
          id: `em-chat-${Date.now()}`,
        }),
        signal: ac.signal,
      });

      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let fullText = "";
      let currentEvent = "";

      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (line.startsWith("event: ")) { currentEvent = line.slice(7).trim(); continue; }
          if (!line.startsWith("data: ")) continue;
          try {
            const d = JSON.parse(line.slice(6));

            if (currentEvent === "thinking" && d.content) {
              // Update action indicator — no message bubble
              setEmAction("💭 思考中...");
            } else if ((currentEvent === "tool" || currentEvent === "tool_result") && d.name) {
              // 2026-09-29 fix：server 的 tool 結果是獨立 event:tool_result（非 event:tool 帶 result）
              // 舊碼只配對 currentEvent==="tool" → tool_result 永遠進不來 → ⚡ 面板全部卡 ⏳ 不轉 ✓、
              // 指示器停在上一個工具標籤不回「思考中」（Fleming 2026-09-29 回報 tool calls 顯示內容不對）
              // Tool call — track in tool log (like CodingIDE agentToolLog)
              if (d.args !== undefined) {
                // tool_start: add entry with result = "..."
                const actionLabels: Record<string, string> = {
                  read_file: "📖 讀取檔案",
                  write_file: "✏️ 寫入檔案",
                  edit_file: "✏️ 編輯檔案",
                  glob: "🔍 搜尋檔案",
                  grep: "🔍 搜尋內容",
                  bash: "⚡ 執行指令",
                  git: "🔄 Git 操作",
                  diff: "🔍 比較差異",
                  ask_user: "❓ 詢問用戶",
                  dispatch_agent: "🔧 派工",
                  task_list: "📋 任務清單",
                  task_update: "📝 更新任務",
                  browser_test: "🌐 瀏覽器測試",
                };
                const actionLabel = actionLabels[d.name] || `🔧 ${d.name}`;
                const argsObj = typeof d.args === "string" ? (() => { try { return JSON.parse(d.args); } catch { return {}; } })() : d.args;
                const detail = argsObj?.path || argsObj?.file || argsObj?.pattern || argsObj?.command || argsObj?.question || "";
                setEmAction(detail ? `${actionLabel} ${detail.split(/[\/\\]/).pop()}` : actionLabel);
                setEmToolLog(prev => [...prev, { name: d.name, args: typeof d.args === "string" ? d.args : JSON.stringify(d.args), result: "..." }]);
              }
              if (d.result !== undefined && d.result !== "...") {
                // tool_end: update last matching entry's result
                setEmToolLog(prev => {
                  const updated = [...prev];
                  const idx = updated.length - 1;
                  if (idx >= 0 && updated[idx].name === d.name) {
                    updated[idx] = { ...updated[idx], result: d.result };
                  }
                  return updated;
                });
                setEmAction("💭 思考中...");
              }
            } else if (currentEvent === "content" && d.content) {
              // Final response — add as permanent message
              fullText = d.content;
              setMessages(prev => [...prev, { role: "assistant", content: d.content, ts: new Date().toISOString() }]);
            } else if (currentEvent === "error" && d.error) {
              setMessages(prev => [...prev, { role: "assistant", content: `❌ Error: ${typeof d.error === "string" ? d.error : d.error.error || d.error.message || "unknown"}`, ts: new Date().toISOString() }]);
              fullText = "__error__";
            } else if (currentEvent === "info" && d.message) {
              // Info messages — update action indicator
              setEmAction(d.message.slice(0, 60));
            }
            // A2A JSON-RPC format
            else if (d.result) {
              const r = d.result;
              if (r.artifacts?.[0]?.parts?.[0]?.text) {
                fullText = r.artifacts[0].parts[0].text;
                setMessages(prev => [...prev, { role: "assistant", content: fullText, ts: new Date().toISOString() }]);
              }
            } else if (d.error) {
              setMessages(prev => [...prev, { role: "assistant", content: `❌ Error: ${d.error.message || "unknown"}`, ts: new Date().toISOString() }]);
              fullText = "__error__";
            }

            currentEvent = "";
          } catch {}
        }
      }

      // If stream ended with no content, show fallback
      if (!fullText || fullText === "__error__") {
        if (fullText !== "__error__" && emToolLog.length === 0) {
          setMessages(prev => [...prev, { role: "assistant", content: "（AI 回應完成但無文字內容）", ts: new Date().toISOString() }]);
        }
      }

      // Refresh action log after EM responds
    } catch (err: any) {
      if (err.name === "AbortError") {
        setMessages(prev => [...prev, { role: "assistant", content: "⏹️ 已中斷", ts: new Date().toISOString() }]);
      } else {
        setMessages(prev => [...prev, { role: "assistant", content: `❌ ${err.message}`, ts: new Date().toISOString() }]);
      }
    }
    abortRef.current = null;
    setEmAction("");
    setEmToolLog([]);
    setLoading(false);
    // 2026-08-29: EM 回完立刻刷新派工狀態 — auto_dispatch start 後 input 鎖定要即時生效
    fetch(`${API_BASE}/api/coding-auto-dispatch/status?path=${encodeURIComponent(rootPath)}`).then(r => r.json()).then(setAdStatus).catch(() => {});
  };

  const stopAgent = () => {
    if (abortRef.current) {
      abortRef.current.abort();
    }
  };

  // ── 2026-11-09 Fleming：DispatchWizard 按下派工 → 立刻關精靈回 EM chat，進度/結果直接寫進聊天流 ──
  const launchDispatchJob = useCallback(async (job: any, values: Record<string, any>) => {
    const ts = new Date().toISOString();
    const update = (content: string) => setMessages(prev => prev.map(m => (m as any)._launchTs === ts ? { ...m, content } : m));
    setMessages(prev => [...prev, { role: "assistant", content: `🚀 已派工：${job.emoji} ${job.label}（啟動中…）`, ts, _launchTs: ts } as any]);
    setEmAction(`🚀 ${job.label} 執行中…`);
    const ep = job.entrypoint || {};
    // SSE 讀取（與 DispatchWizard 同邏輯，移到 EM chat 流）
    const readSSE = async (r: Response, onEvent: (d: any) => boolean | void) => {
      if (!r.ok || !r.body) {
        const d = await r.json().catch(() => ({}));
        update(`❌ ${d.error || r.status}`); return;
      }
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = ""; let finished = false;
      while (!finished) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const events = buf.split("\n\n"); buf = events.pop() || "";
        for (const ev of events) {
          const line = ev.split("\n").find(l => l.startsWith("data: "));
          if (!line) continue;
          try { const d = JSON.parse(line.slice(6)); if (onEvent(d) === true) finished = true; } catch {}
        }
      }
    };
    try {
      if (ep.kind === "em-job") {
        const r = await fetch(`${API_BASE}${ep.url}`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cwd: rootPath, job: ep.job, action: "run" }),
        });
        const d = await r.json().catch(() => ({}));
        if (d.error) { update(`❌ ${d.error}`); }
        else {
          const lines = (d.tickets || []).map((x: any, i: number) => `${i + 1}. [${x.priority || "medium"}/${x.type || "dev"}] ${String(x.title).slice(0, 70)}`);
          update(`${d.emoji || ""} **${d.label || ep.job}** ${(d.findingsCount ?? 0)} findings（${((d.durationMs || 0) / 1000).toFixed(0)}s）\n${d.summary || ""}\n${d.message || ""}${lines.length ? `\n${lines.join("\n")}` : ""}`);
        }
      } else if (ep.kind === "auto-start") {
        const r = await fetch(`${API_BASE}${ep.url}?path=${encodeURIComponent(rootPath)}`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}),
        });
        const d = await r.json().catch(() => ({}));
        update(d.error ? `❌ ${d.error}` : "⚡ 已啟動 task-driven 閉環（進度見 🎖️ EM Dashboard 狀態列 / 派工報告）");
      } else if (ep.kind === "dispatch") {
        update("⏳ 已派工，串流執行中…");
        const r = await fetch(`${API_BASE}${ep.url}`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agentId: values.agentId, task: values.task, cwd: rootPath }),
        });
        await readSSE(r, (d) => {
          if (d.error) { update(`❌ ${d.error}`); return true; }
          if (d.event === "done" || d.done) { update("✅ 已派工並執行完成（詳情見派工報告）"); return true; }
        });
      } else if (ep.kind === "review-run") {
        const logs: string[] = [];
        const r = await fetch(`${API_BASE}${ep.url}`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cwd: rootPath, days: values.days === "全部" ? "all" : values.days === "上次 release 起" ? "baseline" : (Number(values.days) || 7) }),
        });
        await readSSE(r, (d) => {
          if (d.error) { update(`❌ ${d.error}`); return true; }
          if (d.event === "progress") { logs.push(d.message); update(`🏛️ 審查中…\n${logs.slice(-4).join("\n")}`); }
          if (d.event === "done") { update(`🏛️ ${t("dw.rvDone")}（${d.decision || "?"}）\n\n${d.result || ""}`); return true; }
        });
      } else {
        update(`❌ 未知 entrypoint：${ep.kind}`);
      }
    } catch (err: any) { update(`❌ ${err.message}`); }
    setEmAction("");
  }, [rootPath, t]);

  // ── 確認後執行：走 /start API 背景執行（2026-08-29 改版 — 不再前端 SSE 掛長連線）──
  // 進度由 adStatus 輪詢（4s）把 events 轉成 chat 訊息；執行中 input 鎖定 + 中斷 button
  const confirmEMPlan = async (_plan: PendingPlan) => {
    if (!rootPath || adStatus?.status === "running") return;
    setPendingPlan(null);
    setMessages(prev => [...prev, { role: "user", content: "✅ 確認執行自動派工", ts: new Date().toISOString() } as ChatMessage]);
    try {
      const res = await fetch(`${API_BASE}/api/coding-auto-dispatch/start?path=${encodeURIComponent(rootPath)}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "em", model: model || undefined }),
      });
      const d = await res.json();
      if (!d.ok) throw new Error(d.error || "start failed");
      // 樂觀標記 running → input 立刻鎖定 + 中斷 button 出現（下一輪 poll 會校正）
      setAdStatus({ status: "running", startedAt: new Date().toISOString(), events: [] });
      setMessages(prev => [...prev, {
        role: "assistant",
        content: `🚀 ${t("emDash.dispatchStarted")}`,
        ts: new Date().toISOString(),
      } as ChatMessage]);
      requestAnimationFrame(() => {
        const el = chatScrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      });
    } catch (err: any) {
      setMessages(prev => [...prev, { role: "assistant", content: `❌ ${err.message}`, ts: new Date().toISOString() } as ChatMessage]);
    }
  };

  // ── 中斷自動派工（安全中斷點：目前 task 完成後停止，剩餘標 skipped）──
  const stopDispatch = async () => {
    if (!rootPath || adStatus?.status !== "running") return;
    try {
      const res = await fetch(`${API_BASE}/api/coding-auto-dispatch/stop?path=${encodeURIComponent(rootPath)}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      });
      const d = await res.json();
      if (d.ok) {
        setStopAsked(true);
        setMessages(prev => [...prev, { role: "assistant", content: `⏹️ ${t("emDash.interruptAsked")}`, ts: new Date().toISOString() } as ChatMessage]);
      } else {
        setMessages(prev => [...prev, { role: "assistant", content: `⚠️ ${d.message || "目前沒有在執行"}`, ts: new Date().toISOString() } as ChatMessage]);
      }
    } catch {}
  };

  
  if (!rootPath) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 text-center">
        <span className="text-5xl opacity-40">🎖️</span>
        <p className="text-sm text-stone-400">開啟專案後即可查看 EM 大總管 Dashboard</p>
      </div>
    );
  }

  return (
    <>
    {showDispatchWizard && <DispatchWizard rootPath={rootPath} theme={tk} onClose={() => setShowDispatchWizard(false)} onLaunch={launchDispatchJob} />}
    <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
      {/* 2026-08-29: 兩個 view 常駐掛載，用 hidden 切換 — 保留雙方 scroll 位置與元件狀態 */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        {/* Header — matches crew agent header layout */}
        <div className="studio-chrome shrink-0 px-4 py-3 border-b relative" data-glass="agent" style={{ borderColor: tk.borderLight, background: `linear-gradient(135deg, #8b5cf611 0%, #8b5cf608 100%)` }}>
          <div className="flex items-center gap-3">
            {emProfile.imageUrl ? (
              <img src={`${API_BASE}${emProfile.imageUrl}`} className="w-10 h-10 rounded-full object-cover" style={{ border: "2px solid #8b5cf644" }} />
            ) : (
              <div className="w-10 h-10 rounded-full flex items-center justify-center text-xl" style={{ backgroundColor: "#8b5cf622", border: "2px solid #8b5cf644" }}>🎖️</div>
            )}
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-sm font-bold text-stone-800">{emProfile.codename || "EM 大總管"}</span>
                <span className="text-[11px] text-stone-400">Engineering Manager</span>
              </div>
              <p className="text-[11px] text-stone-500 mt-0.5 line-clamp-1">規劃工作、調度 agent、審查進度</p>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {/* 2026-09-12 Fleming：agent chat icon 排統一 accent 色外框，跟 CodingIDE 主 chat / 林雨晴視窗一致 */}
                            {/* 🚀 派工精靈（2026-11-07） */}
              <button
                onClick={() => setShowDispatchWizard(true)}
                className="text-xs px-2 py-1 rounded-lg border transition-colors hover:bg-stone-50"
                style={{ borderColor: tk.accentBorder || tk.accent, color: tk.accent }}
                title={t("dw.title")}
              >{t("dw.title")}</button>
              {/* 2026-11-08 Fleming：CU 入口統一到派工旁邊（stale 提示 bar 退休 — 過期白動背景重跑）*/}
              <button
                onClick={() => { loadPersistedSteps(); setShowCUModal(true); }}
                className="text-xs px-2 py-1 rounded-lg border transition-colors hover:bg-stone-50"
                style={{ borderColor: tk.accentBorder || tk.accent + "99", color: tk.accent }}
                title="🧠 Code Understanding"
              >🧠</button>
              {/* EM Settings */}
              <button
                onClick={() => { if (!showEmConfig) fetchEmConfig(); setShowEmConfig(!showEmConfig); }}
                className={cn("text-xs px-2 py-1 rounded-lg border transition-colors hover:bg-stone-50",
                  showEmConfig && "bg-stone-100")}
                style={{ borderColor: tk.accentBorder || tk.accent + "99", color: tk.accent }}
                title="EM 調度設定"
              >
                ⚙️
              </button>
              {/* History button */}
              <button
                onClick={() => { setShowSessions(!showSessions); if (!showSessions) fetchEmSessions(); }}
                className="text-xs px-2 py-1 rounded-lg border transition-colors hover:bg-stone-50"
                style={{ borderColor: tk.accentBorder || tk.accent + "99", color: tk.accent }}
                title="歷史對話"
              >
                📋
              </button>
              {/* Context debug button — 2026-11-08 Fleming：🧠 跟 CU 按鈕撞 emoji，改 👁️（查看注入的 Context） */}
              <button
                onClick={async () => {
                  try {
                    const res = await fetch(`${API_BASE}/a2a/em/system-prompt${rootPath ? `?cwd=${encodeURIComponent(rootPath)}` : ""}`);
                    const data = await res.json();
                    setEmContextDebug(data);
                    setShowEmContextDebug(true);
                  } catch (e: any) {
                    setEmContextDebug({ error: e.message });
                    setShowEmContextDebug(true);
                  }
                }}
                className="text-xs px-2 py-1 rounded-lg border transition-colors hover:bg-stone-50"
                style={{ borderColor: tk.accentBorder || tk.accent + "99", color: tk.accent }}
                title="查看注入的 Context & Prompts"
              >
                👁️
              </button>
              {/* 📋 派工報告（2026-10-25：改獨立 tab page — 點了開 👷 生產 → 派工報告 tab） */}
              <button
                onClick={() => onOpenDispatchReports?.()}
                className="text-xs px-2 py-1 rounded-lg border transition-colors hover:bg-stone-50"
                style={{ borderColor: tk.accentBorder || tk.accent + "99", color: tk.accent }}
                title={t("emDash.reportsTitle")}
              >
                📄
              </button>
              {/* New conversation button — 2026-09-12：✨ 改 💬（跟林雨晴 chat 圖示一致） */}
              <button
                onClick={async () => {
                  if (messages.length <= 1) return;
                  try {
                    await fetch(`${API_BASE}/api/coding-crew/conversations/${encodeURIComponent(EM_CHAT_ID)}/new-session?cwd=${encodeURIComponent(rootPath)}`, { method: "POST" });
                    setMessages([{ role: "assistant", content: "🎖️ 新對話已開啟。告訴我你想做什麼！", ts: new Date().toISOString() }]);
                    setActiveSessionId("active");
                    await fetchEmSessions();
                  } catch (e: any) {
                    uiAlertError("切換新對話失敗: " + e.message);
                  }
                }}
                disabled={messages.length === 0}
                className="text-xs px-2 py-1 rounded-lg border transition-colors hover:bg-stone-50 disabled:opacity-30"
                style={{ borderColor: tk.accentBorder || tk.accent + "99", color: tk.accent }}
                title="開新對話"
              >
                💬
              </button>
              {/* Model selector */}
              {onModelChange && (
                <ModelSelector feature="codingIDE.emDashboard" value={model || ""} onChange={onModelChange} />
              )}
              {/* Divider */}
              <div className="w-px h-5 bg-stone-200 mx-1" />
              {/* 2026-08-29: 🚀 EM 規劃 button 已移除 — 改成在 input 敲「自動派工」觸發確認制派工 */}
            </div>
          </div>
        </div>

        {/* EM sessions dropdown */}
        {showSessions && (
          <div className="absolute z-50 mt-1 w-80 bg-white rounded-lg shadow-2xl border border-stone-200 max-h-96 overflow-y-auto" style={{ right: 8 }}>
            <div className="px-3 py-2 border-b border-stone-100 flex items-center justify-between">
              <span className="text-sm font-bold text-stone-700">📜 對話歷史</span>
              <button onClick={() => setShowSessions(false)} className="text-xs text-stone-400 hover:text-stone-600">✕</button>
            </div>
            {emSessions.length === 0 ? (
              <div className="px-3 py-4 text-center text-sm text-stone-400">暫無歷史對話</div>
            ) : (
              emSessions.map(s => (
                <button
                  key={s.sessionId}
                  onClick={async () => {
                    if (s.isActive) {
                      // Already active, just reload
                      const res = await fetch(`${API_BASE}/api/coding-crew/conversations/${encodeURIComponent(EM_CHAT_ID)}?cwd=${encodeURIComponent(rootPath)}`);
                      const d = await res.json();
                      setMessages(d.messages || []);
                      setActiveSessionId("active");
                    } else {
                      // Load historical session
                      const res = await fetch(`${API_BASE}/api/coding-crew/conversations/${encodeURIComponent(EM_CHAT_ID)}/sessions/${encodeURIComponent(s.sessionId)}?cwd=${encodeURIComponent(rootPath)}`);
                      const d = await res.json();
                      setMessages(d.messages || []);
                      setActiveSessionId(s.sessionId);
                    }
                    setShowSessions(false);
                  }}
                  className="w-full text-left px-3 py-2 hover:bg-stone-50 border-b border-stone-50 transition-colors"
                  style={{ background: activeSessionId === s.sessionId ? "#fef3c7" : undefined }}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium text-stone-700 truncate flex-1">
                      {s.isActive && "🟢 "}{s.title || "未命名對話"}
                    </span>
                    {s.lastUpdated && (
                      <span className="text-[10px] text-stone-400 ml-2 shrink-0">
                        {new Date(s.lastUpdated).toLocaleString("zh-TW", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
                      </span>
                    )}
                  </div>
                </button>
              ))
            )}
          </div>
        )}

        {/* EM Config Panel */}
        {showEmConfig && emConfig && (
          <div className="border-b bg-stone-50" style={{ borderColor: tk.borderLight, maxHeight: "70%", overflowY: "auto" }}>
            <div className="flex items-center justify-between px-4 py-2 border-b sticky top-0 bg-white z-10" style={{ borderColor: tk.borderLight }}>
              <span className="text-sm font-bold text-stone-700">⚙️ EM 調度設定</span>
              <div className="flex items-center gap-2">
                {emConfigDirty && <span className="text-[10px] text-amber-600">● 未儲存</span>}
                <button onClick={saveEmConfig} disabled={!emConfigDirty} className="text-xs px-2 py-1 rounded bg-blue-500 text-white disabled:opacity-30 hover:bg-blue-600">💾 儲存</button>
                <button onClick={resetEmConfig} className="text-xs px-2 py-1 rounded text-stone-500 hover:bg-stone-100">↩️ 重置</button>
                <button onClick={() => setShowEmConfig(false)} className="text-xs text-stone-400 hover:text-stone-600">✕</button>
              </div>
            </div>
            <div className="px-4 py-3 space-y-4">
              {/* Dispatch Strategy */}
              <div>
                <label className="text-xs font-bold text-stone-600 block mb-1.5">🧭 調度策略</label>
                <div className="flex gap-1.5">
                  {[
                    { v: "conservative", label: "保守", desc: "每步都問人" },
                    { v: "balanced", label: "平衡", desc: "計畫→確認→執行" },
                    { v: "aggressive", label: "積極", desc: "收到目標直接做完" },
                  ].map(s => (
                    <button key={s.v} onClick={() => patchEmConfig({ dispatchStrategy: s.v })}
                      className={cn("text-xs px-3 py-1.5 rounded-md border transition-all",
                        emConfig.dispatchStrategy === s.v ? "bg-purple-100 border-purple-300 text-purple-700 font-bold" : "bg-white border-stone-200 text-stone-500 hover:border-stone-300")}
                      title={s.desc}
                    >{s.label}</button>
                  ))}
                </div>
              </div>

              {/* EM Models（2026-09-29：.paaw/em/em-config.json 的 model 區塊 — 原本只能手改檔）*/}
              <div>
                <label className="text-xs font-bold text-stone-600 block mb-1.5">🧠 Model 設定（排程模式）</label>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-[10px] text-stone-500 block mb-0.5">🧠 Planning（EM 規劃決策 — 建議強模型）</label>
                    <select value={emConfig.model?.planning ?? ""}
                      onChange={e => patchEmConfigDeep("model", "planning", e.target.value)}
                      className="w-full px-2 py-1 rounded border border-stone-200 text-xs bg-white"
                    >
                      {emModelOptions.map(m => <option key={`pl_${m.value || "_default"}`} value={m.value}>{m.group ? `[${m.group}] ` : ""}{m.label}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="text-[10px] text-stone-500 block mb-0.5">🚀 Dispatch（EM 派工呼叫 — 可用便宜模型）</label>
                    <select value={emConfig.model?.dispatch ?? ""}
                      onChange={e => patchEmConfigDeep("model", "dispatch", e.target.value)}
                      className="w-full px-2 py-1 rounded border border-stone-200 text-xs bg-white"
                    >
                      {emModelOptions.map(m => <option key={`dp_${m.value || "_default"}`} value={m.value}>{m.group ? `[${m.group}] ` : ""}{m.label}</option>)}
                    </select>
                  </div>
                </div>
                <p className="text-[10px] text-stone-400 mt-1">空 = 全域預設。Dispatch 是全部 agent 的下限：個別 agent 有設 EM Dispatch Model 的以該 agent 爲優先（Crew 管理員 → 各成員）。</p>
              </div>

              {/* 🏛️ Review 委員會（2026-10-03）：multiAgentReview / reviewModels / autoRework */}
              <div>
                <label className="text-xs font-bold text-stone-600 block mb-1.5">🏛️ Review 委員會（多 Model 交叉審查）</label>
                <label className="flex items-center gap-1.5 text-xs cursor-pointer mb-2">
                  <input type="checkbox"
                    checked={!!emConfig.reviewConfig?.multiAgentReview}
                    onChange={e => patchEmConfigDeep("reviewConfig", "multiAgentReview", e.target.checked)}
                    className="accent-purple-500"
                  />
                  <span className={emConfig.reviewConfig?.multiAgentReview ? "text-stone-700 font-medium" : "text-stone-400"}>多席交叉驗證</span>
                </label>
                {emConfig.reviewConfig?.multiAgentReview && (
                  <div className="grid grid-cols-2 gap-2 mb-2">
                    {[0, 1].map(i => (
                      <div key={`rm_${i}`}>
                        <label className="text-[10px] text-stone-500 block mb-0.5">{i === 0 ? "👤 委員 1" : "👤 委員 2"}</label>
                        <select
                          value={emConfig.reviewConfig?.reviewModels?.[i] ?? ""}
                          onChange={e => {
                            const cur = Array.isArray(emConfig.reviewConfig?.reviewModels) ? [...emConfig.reviewConfig.reviewModels] : ["", ""];
                            cur[i] = e.target.value;
                            patchEmConfigDeep("reviewConfig", "reviewModels", cur.filter(Boolean));
                          }}
                          className="w-full px-2 py-1 rounded border border-stone-200 text-xs bg-white"
                        >
                          <option value="">（未選）</option>
                          {emModelOptions.filter(m => m.value).map(m => <option key={`rm${i}_${m.value}`} value={m.value}>{m.group ? `[${m.group}] ` : ""}{m.label}</option>)}
                        </select>
                      </div>
                    ))}
                  </div>
                )}
                <label className="flex items-center gap-1.5 text-xs cursor-pointer">
                  <input type="checkbox"
                    checked={emConfig.reviewConfig?.autoRework !== false}
                    onChange={e => patchEmConfigDeep("reviewConfig", "autoRework", e.target.checked)}
                    className="accent-purple-500"
                  />
                  <span className={emConfig.reviewConfig?.autoRework !== false ? "text-stone-700 font-medium" : "text-stone-400"}>判 critical 自動開打回單</span>
                </label>
                <p className="text-[10px] text-stone-400 mt-1">開啟後要選滿 2 個不同 model，不足時委員會啟動會報錯（不偷偷降級）。跟 EM 或 QA 說「審一下」開會，會議記錄在 .paaw/review-board/。</p>
              </div>

              {/* Auto-Execute Rules */}
              <div>
                <label className="text-xs font-bold text-stone-600 block mb-1.5">⚡ 自動執行規則</label>
                <div className="grid grid-cols-2 gap-1.5">
                  {[
                    { key: "tests", label: "補測試" },
                    { key: "docs", label: "寫文件" },
                    { key: "refactor", label: "重構" },
                    { key: "securityFix", label: "安全修復" },
                    { key: "breakingChange", label: "破壞性變更" },
                  ].map(r => (
                    <label key={r.key} className="flex items-center gap-1.5 text-xs cursor-pointer">
                      <input type="checkbox"
                        checked={!!emConfig.autoExecute?.[r.key]}
                        onChange={e => patchEmConfigDeep("autoExecute", r.key, e.target.checked)}
                        className="accent-purple-500"
                      />
                      <span className={emConfig.autoExecute?.[r.key] ? "text-stone-700 font-medium" : "text-stone-400"}>{r.label}</span>
                    </label>
                  ))}
                </div>
                <p className="text-[10px] text-stone-400 mt-1">未勾選的項目 EM 會先問人再執行</p>
              </div>

              {/* Task Decomposition */}
              <div>
                <label className="text-xs font-bold text-stone-600 block mb-1.5">📋 任務拆分設定</label>
                <div className="flex flex-wrap gap-3">
                  <label className="flex items-center gap-1 text-xs text-stone-600">
                    最多子任務:
                    <input type="number" min={1} max={50}
                      value={emConfig.taskDecomposition?.maxSubtasks ?? 10}
                      onChange={e => patchEmConfigDeep("taskDecomposition", "maxSubtasks", parseInt(e.target.value) || 10)}
                      className="w-14 px-1.5 py-0.5 rounded border border-stone-200 text-xs"
                    />
                  </label>
                  <label className="flex items-center gap-1 text-xs text-stone-600">
                    預設 Effort:
                    <select value={emConfig.taskDecomposition?.defaultEffort ?? "S"}
                      onChange={e => patchEmConfigDeep("taskDecomposition", "defaultEffort", e.target.value)}
                      className="px-1.5 py-0.5 rounded border border-stone-200 text-xs bg-white"
                    >
                      <option value="XS">XS</option>
                      <option value="S">S</option>
                      <option value="M">M</option>
                      <option value="L">L</option>
                    </select>
                  </label>
                  <label className="flex items-center gap-1 text-xs text-stone-600">
                    <input type="checkbox"
                      checked={!!emConfig.taskDecomposition?.requireEstimate}
                      onChange={e => patchEmConfigDeep("taskDecomposition", "requireEstimate", e.target.checked)}
                      className="accent-purple-500"
                    />
                    拆完附估時
                  </label>
                </div>
              </div>

              {/* Reporting */}
              <div>
                <label className="text-xs font-bold text-stone-600 block mb-1.5">📊 報告格式</label>
                <div className="flex flex-wrap gap-3">
                  <select value={emConfig.reporting?.format ?? "summary"}
                    onChange={e => patchEmConfigDeep("reporting", "format", e.target.value)}
                    className="px-2 py-1 rounded border border-stone-200 text-xs bg-white"
                  >
                    <option value="summary">摘要</option>
                    <option value="detailed">詳細</option>
                    <option value="executive">執行摘要</option>
                  </select>
                  <label className="flex items-center gap-1 text-xs text-stone-600">
                    <input type="checkbox"
                      checked={!!emConfig.reporting?.includeCodeChanges}
                      onChange={e => patchEmConfigDeep("reporting", "includeCodeChanges", e.target.checked)}
                      className="accent-purple-500"
                    />
                    附 Code Diff
                  </label>
                  <label className="flex items-center gap-1 text-xs text-stone-600">
                    <input type="checkbox"
                      checked={!!emConfig.reporting?.includeActionLog}
                      onChange={e => patchEmConfigDeep("reporting", "includeActionLog", e.target.checked)}
                      className="accent-purple-500"
                    />
                    附 Action Log
                  </label>
                </div>
              </div>

              {/* Planning Scope */}
              <div>
                <label className="text-xs font-bold text-stone-600 block mb-1.5">🔍 規劃範圍</label>
                <div className="grid grid-cols-2 gap-1.5">
                  {[
                    { key: "gitChanges", label: "Git 變更" },
                    { key: "openIssues", label: "Open Issues" },
                    { key: "openTasks", label: "Open Tasks" },
                    { key: "securityFindings", label: "安全發現" },
                    { key: "testCoverage", label: "測試覆蓋率" },
                  ].map(r => (
                    <label key={r.key} className="flex items-center gap-1.5 text-xs cursor-pointer">
                      <input type="checkbox"
                        checked={!!emConfig.planningScope?.[r.key]}
                        onChange={e => patchEmConfigDeep("planningScope", r.key, e.target.checked)}
                        className="accent-purple-500"
                      />
                      <span className={emConfig.planningScope?.[r.key] ? "text-stone-700 font-medium" : "text-stone-400"}>{r.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ── CU lifecycle slim bar — 知識庫狀態一行掌握 ── */}
        <div className="studio-chrome shrink-0 flex items-center gap-2 px-4 py-1.5 border-b text-xs" style={{ borderColor: tk.borderLight, backgroundColor: tk.bgMuted }}>
          {cuPhase === null && (
            <span className="text-stone-400 truncate">⏳ 載入知識庫狀態…</span>
          )}
          {cuPhase === "missing" && (
            <>
              <span className="text-stone-500 truncate flex-1" title="這個 Release Unit 還沒有 .paaw 知識庫 — 初始化或跑 Code Understanding 建立">🌱 尚未初始化 — 還沒有 .paaw 知識庫</span>
              <button
                onClick={async () => {
                  if (!rootPath || cuInitBusy) return;
                  setCuInitBusy(true);
                  try {
                    await fetch(`${API_BASE}/api/coding-project/init?path=${encodeURIComponent(rootPath)}`, { method: "POST" });
                    await loadPersistedSteps();
                  } finally { setCuInitBusy(false); }
                }}
                disabled={cuInitBusy}
                className="shrink-0 px-2 py-0.5 rounded bg-stone-600 text-white hover:bg-stone-700 font-bold disabled:opacity-50"
              >{cuInitBusy ? "⏳ 初始化中..." : "🌱 初始化 .paaw"}</button>
            </>
          )}
          {cuPhase === "no-code" && (
            <>
              <span className="text-stone-400 truncate flex-1">🌱 代碼尚少（{cuMeta?.sourceFiles ?? 0} 個檔案）— 先寫 code，Code Understanding 之後再跑也可以</span>
              <button onClick={() => { loadPersistedSteps(); setShowCUModal(true); }}
                title="代碼尚少 — 先寫 code 再跑更有意義，但仍可手動執行"
                className="shrink-0 px-2 py-0.5 rounded bg-stone-100 text-stone-500 hover:bg-stone-200 font-bold"
              >🧠 Code Understanding</button>
            </>
          )}
          {cuPhase === "ready" && (
            <>
              <span className="text-emerald-700 truncate flex-1">🧠 待探索（{cuMeta?.sourceFiles ?? 0} 個檔案）— 跑 Code Understanding 建立知識庫</span>
              <button onClick={() => { loadPersistedSteps(); setShowCUModal(true); }}
                className="shrink-0 px-2 py-0.5 rounded bg-emerald-600 text-white hover:bg-emerald-700 font-bold animate-pulse"
              >🧠 Code Understanding</button>
            </>
          )}
          {cuPhase === "partial" && (
            <>
              <span className="text-amber-700 truncate flex-1">⏳ 進行中 {cuMeta?.doneCount ?? 0}/{CU_STEPS.length} — 知識庫部分完成，可繼續跑完</span>
              <button onClick={() => { loadPersistedSteps(); setShowCUModal(true); }}
                className="shrink-0 px-2 py-0.5 rounded bg-emerald-600 text-white hover:bg-emerald-700 font-bold"
              >🧠 Code Understanding</button>
            </>
          )}
          {cuPhase === "done" && (
            <>
              <span className="text-green-700 truncate flex-1" title={((cuMeta?.staleSteps ?? []).filter(s => s.manual).length > 0) ? t("cu.stale.manualDetailDone") : undefined}>
                ✅ 已完成 {cuMeta?.doneCount ?? 0}/{CU_STEPS.length} — 知識庫就緒
              </span>
              <button onClick={() => { loadPersistedSteps(); setShowCUModal(true); }}
                className="shrink-0 px-2 py-0.5 rounded bg-stone-100 text-stone-600 hover:bg-stone-200 font-bold"
              >🧠 Code Understanding</button>
            </>
          )}
        </div>

        {/* 2026-08-29: 自動派工即時狀態 slim bar（執行中/剛結束） */}
        {(adStatus?.status === "running" || adRecentlyFinished) && (
          <div className="shrink-0 px-3 py-1.5 border-b flex items-center gap-2 text-[11px]" style={{ borderColor: tk.borderLight, background: adStatus?.status === "running" ? "#8b5cf611" : adStatus?.status === "failed" ? "#ef444411" : "#22c55e11" }}>
            <span className={adStatus?.status === "running" ? "animate-pulse" : ""}>{adStatus?.status === "running" ? "🌙" : adStatus?.status === "failed" ? "❌" : "✅"}</span>
            <span className="font-bold shrink-0" style={{ color: adStatus?.status === "failed" ? "#dc2626" : adStatus?.status === "running" ? "#7c3aed" : "#16a34a" }}>
              {adStatus?.status === "running" ? t("emDash.dispatchRunning") : adStatus?.status === "failed" ? t("emDash.dispatchFailed") : t("emDash.dispatchDone")}
            </span>
            <span className="text-stone-500 truncate flex-1 min-w-0" title={adStatus?.lastEvent?.message || adStatus?.error || ""}>
              {adStatus?.status === "running"
                ? (adStatus?.lastEvent?.message || "...")
                : (adStatus?.status === "failed" ? (adStatus?.error || "") : (adStatus?.duration ? `${Math.round(adStatus.duration / 1000)}s` : ""))}
            </span>
            <button onClick={() => onOpenDispatchReports?.()} className="shrink-0 px-2 py-0.5 rounded bg-stone-100 text-stone-600 hover:bg-stone-200 font-bold">{t("emDash.view")} →</button>
          </div>
        )}

        {/* Chat Messages */}
        <div ref={chatScrollRef} onScroll={(e) => { chatScrollTopRef.current = e.currentTarget.scrollTop; }} className="flex-1 overflow-y-auto px-4 py-3" data-glass="chat" style={{ scrollbarWidth: "thin" }}>
          {messages.map((msg, i) => (
            <div key={i} className="mb-3 flex gap-2.5" data-glass="clear">
              {/* Avatar */}
              <div className="flex-shrink-0 mt-0.5">
                {msg.role === "user" ? (
                  <div className="w-7 h-7 rounded-full flex items-center justify-center text-white text-xs font-bold shadow-sm" style={{ background: "linear-gradient(135deg, #f59e0b, #d97706)" }}>你</div>
                ) : emProfile.imageUrl ? (
                  <img src={`${API_BASE}${emProfile.imageUrl}`} className="w-7 h-7 rounded-full object-cover" style={{ border: "1px solid #8b5cf633" }} />
                ) : (
                  <div className="w-7 h-7 rounded-full flex items-center justify-center text-sm" style={{ backgroundColor: "#8b5cf622", border: "1px solid #8b5cf633" }}>🎖️</div>
                )}
              </div>
              {/* Bubble */}
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 mb-0.5" data-glass="meta">
                  <span className="text-xs font-medium text-stone-600">{msg.role === "user" ? "你" : (emProfile.codename || "EM 大總管")}</span>
                  {/* 2026-10-17: 名字旁顯示時間戳 — 看得出何時開始、何時停住 */}
                  {fmtChatTs(msg.ts) && <span className="text-[10px] text-stone-400 tabular-nums">{fmtChatTs(msg.ts)}</span>}
                </div>
                {msg.role === "user" ? (
                  <>
                    {/* 👁 使用者貼圖縮圖（2026-12-03：EM chat 支援貼圖）*/}
                    {Array.isArray(msg.images) && msg.images.length > 0 && (
                      <div className="flex flex-wrap gap-2 mb-1.5">
                        {msg.images.map((img, ii) => {
                          const src = img.startsWith("http") || img.startsWith("/") ? img : `${API_BASE}${img.startsWith("/") ? "" : "/api/"}${img}`;
                          return (
                            <img key={ii} src={src} alt="" className="w-28 h-28 object-cover rounded-xl border border-stone-200 cursor-pointer hover:opacity-80 transition-opacity"
                              onClick={() => window.open(img.startsWith("http") || img.startsWith("/") ? img : `${API_BASE}/api/${img}`, "_blank")} />
                          );
                        })}
                      </div>
                    )}
                    {Array.isArray(msg.files) && msg.files.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 mb-1.5">
                        {msg.files.map((f, fi) => (
                          <span key={fi} className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg bg-white border border-stone-200 text-[10px] text-stone-600 max-w-[220px]">
                            <span>📄</span><span className="truncate" title={f.name}>{f.name}</span>
                            <span className="text-stone-400 shrink-0">{(f.size / 1024).toFixed(1)}KB</span>
                          </span>
                        ))}
                      </div>
                    )}
                    <span data-glass="mine" className="inline-block px-3 py-1.5 rounded-2xl text-sm bg-stone-50 text-stone-700 max-w-[80%] whitespace-pre-wrap">{msg.content}</span>
                  </>
                ) : (
                  <div className="inline-block max-w-[92%] px-4 py-2.5 rounded-2xl bg-white shadow-sm border border-stone-100 text-sm text-stone-700 leading-relaxed" data-glass="reply">
                  <MarkdownText>{msg.content}</MarkdownText>
                  {/* Rich action buttons */}
                  {msg.actions && msg.actions.length > 0 && (
                    <div className="flex items-center gap-2 mt-2 flex-wrap">
                      {msg.actions.map((action, j) => (
                        <button
                          key={j}
                          onClick={() => {
                            if (action.type === "confirmPlan" && action.planData) {
                              confirmEMPlan(action.planData);
                            }
                            if (action.type === "cancelPlan") {
                              setMessages(prev => [...prev, {
                                role: "assistant",
                                content: "❌ EM 調度計畫已取消。",
                                ts: new Date().toISOString(),
                              }]);
                            }
                            if (action.type === "dispatchCrew" && onDispatchToCrew) {
                              onDispatchToCrew(action.crewId || "", action.prompt || "");
                            // Push dispatch confirmation to chat
                            setMessages(prev => [...prev, {
                              role: "assistant",
                              content: `🔧 已派交 **${action.crewId}** 處理：${(action.prompt || "").slice(0, 60)}...`,
                              ts: new Date().toISOString(),
                            }]);
                            const el2 = chatScrollRef.current;
                            if (el2) el2.scrollTop = el2.scrollHeight;
                            }
                            if (action.type === "openReport" && action.reportId) {
                              // 📋 派工報告（2026-10-25：改獨立 tab page — 開 tab 並選到該日期）
                              onOpenDispatchReports?.(String(action.reportId));
                            }
                          }}
                          disabled={action.type === "confirmPlan" && emRunning}
                          className={cn(
                            "text-xs px-2.5 py-1.5 rounded-md font-semibold transition-colors",
                            action.type === "confirmPlan"
                              ? "bg-emerald-600 text-white hover:bg-emerald-700 border border-emerald-300"
                              : action.type === "cancelPlan"
                              ? "bg-red-50 text-red-600 hover:bg-red-100 border border-red-200"
                              : action.type === "openReport"
                              ? "bg-blue-50 text-blue-700 hover:bg-blue-100 border border-blue-200"
                              : "bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200"
                          )}
                        >
                          {action.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                )}
            </div>
            </div>
          ))}
          {loading && (
            <div className="flex gap-2.5">
              <div className="flex-shrink-0 mt-0.5">
                {emProfile.imageUrl ? (
                  <img src={`${API_BASE}${emProfile.imageUrl}`} className="w-7 h-7 rounded-full object-cover" style={{ border: "1px solid #8b5cf633" }} />
                ) : (
                  <div className="w-7 h-7 rounded-full flex items-center justify-center text-sm" style={{ backgroundColor: "#8b5cf622", border: "1px solid #8b5cf633" }}>🎖️</div>
                )}
              </div>
              <div>
                <span className="text-xs font-medium text-stone-600">{emProfile.codename || "EM 大總管"}</span>
                <div className="flex items-center gap-2 py-2">
                  {(!emAction || emAction.includes("思考") || emAction.includes("規劃")) ? (
                    <div className="flex gap-1.5">
                      <span className="w-2 h-2 rounded-full animate-pulse" style={{ backgroundColor: "#8b5cf6", animationDelay: "0ms" }} />
                      <span className="w-2 h-2 rounded-full animate-pulse" style={{ backgroundColor: "#8b5cf6", animationDelay: "200ms" }} />
                      <span className="w-2 h-2 rounded-full animate-pulse" style={{ backgroundColor: "#8b5cf6", animationDelay: "400ms" }} />
                    </div>
                  ) : (
                    <span className="w-3.5 h-3.5 border-[2px] rounded-full animate-spin" style={{ borderColor: "#8b5cf6", borderTopColor: "transparent" }} />
                  )}
                  <span className={`text-xs font-medium ${(!emAction || emAction.includes("思考") || emAction.includes("規劃")) ? "opacity-70" : ""}`} style={{ color: "#8b5cf6" }}>{emAction || "思考中"}</span>
                </div>
              </div>
            </div>
          )}
          <div ref={chatEndRef} />
        </div>

        {/* ⚡ Tool Calls panel — same style as CodingIDE */}
        {loading && emToolLog.length > 0 && (
          <div className="shrink-0 max-h-32 overflow-y-auto border-t px-3 py-2 space-y-1" style={{ borderColor: tk.borderLight, scrollbarWidth: "thin" }}>
            <div className="text-xs font-semibold text-stone-400 mb-1">⚡ Tool Calls</div>
            {emToolLog.slice(-8).map((t, i) => (
              <div key={i} className="flex items-center gap-1.5 text-[10px]">
                <span className={t.result !== "..." ? "text-green-500" : "text-blue-400 animate-pulse"}>
                  {t.result !== "..." ? "✓" : "⏳"}
                </span>
                <span className="font-mono text-stone-600">{t.name}</span>
                <span className="text-stone-400 truncate max-w-[480px]" title={t.args}>{t.args}</span>
              </div>
            ))}
          </div>
        )}

        {/* Input — 共用 ChatInputBar（🖼️ 貼圖 / 📄 上傳檔案 / 自動長高，跟其他 chat 一致）
            2026-12-03 Fleming：EM 大總管原本自己一支 textarea，沒有貼圖/上傳、也還是固定 1 行 */}
        <ChatInputBar
          ref={chatInputRef}
          accent={tk.accent}
          loading={loading || adStatus?.status === "running"}
          onSubmit={sendMessage}
          onStop={adStatus?.status === "running" ? stopDispatch : stopAgent}
          placeholder={adStatus?.status === "running"
            ? t("emDash.inputLocked")
            : `跟 ${emProfile.codename || "EM 大總管"}對話，想派工就說一聲（例如「把 tasks 跑一輪」）...`}
        />
      </div>

      {/* Auto Dispatch panel removed (feature-first: reports in EM chat) */}

    </div>

    {/* ══ Code Understanding Progress Modal ══ */}
    {showCUModal && (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={() => { if (!codeUnderstanding?.running) setShowCUModal(false); }}>
        <div className="bg-white rounded-none shadow-2xl border flex flex-col" style={{ width: "min(880px, 94vw)", maxHeight: "82vh" }} onClick={e => e.stopPropagation()}>
          {/* Header */}
          <div className="flex items-center justify-between px-5 py-3 border-b" style={{ backgroundColor: "#f0fdf4", borderColor: "#bbf7d0" }}>
            <h3 className="text-base font-bold text-emerald-700">🧠 Code Understanding</h3>
            {/* ✕ close always visible — disabled while running */}
            <button
              onClick={() => setShowCUModal(false)}
              disabled={!!codeUnderstanding?.running}
              className={cn("text-lg transition-colors", codeUnderstanding?.running ? "text-stone-200 cursor-not-allowed" : "text-stone-400 hover:text-stone-600")}
            >✕</button>
          </div>
          {/* 2026-09-06：執行中提示 — CU 在 server 端跑，關視窗不會中斷（Fleming 回饋：使用者不知道會等多久）*/}
          {codeUnderstanding?.running && (
            <div className="mx-5 mt-3 px-3 py-2 rounded-lg text-[11px] leading-relaxed" style={{ background: "#f0fdf4", color: "#15803d", border: "1px solid #bbf7d0" }}>
              💡 {t("cu.serverRunHint")}
            </div>
          )}
          {/* Use live steps if bulk running, otherwise use persisted steps */}
          {(() => {
            const isBulkRunning = codeUnderstanding?.running && codeUnderstanding.steps.length > 0;
            const steps = isBulkRunning ? codeUnderstanding.steps : persistedSteps;
            const isRunning = isBulkRunning;
            if (steps.length === 0) return (
              <div className="flex-1 flex items-center justify-center text-sm text-stone-400 py-12">
                載入中...
              </div>
            );
            {/* 2026-11-15 Fleming：左右分欄（左機械/右智慧）+ 方形卡片 + 無捲軸 — 一目了然 */}
          return (<>
          {/* Steps — 兩欄：左機械（deterministic）/ 右智慧（LLM）*/}
          <div className="flex-1 flex gap-3 px-5 py-3 min-h-0">
            {(() => {
              const isMech = (id: string) => id === "code-intelligence" || id === "test-intelligence" || id === "scan-skeleton";
              const mech = steps.filter(s => isMech(s.id));
              const smart = steps.filter(s => !isMech(s.id));
              const StepTile = (step: any) => (
                <div key={step.id} className={`flex items-start gap-2 px-2.5 py-1.5 border rounded-none transition-colors ${step.status === "running" ? "border-emerald-400 bg-emerald-50" : step.status === "error" ? "border-red-300 bg-red-50" : step.status === "done" ? "border-stone-200 bg-stone-50" : "border-stone-200"}`}>
                  <span className="text-sm shrink-0 mt-0.5">
                    {step.status === "done" ? "✅" : step.status === "running" ? "⏳" : step.status === "error" ? "❌" : step.status === "skip" ? "⏭️" : "⬜"}
                  </span>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className={cn("text-xs font-semibold", step.status === "running" ? "text-emerald-700" : step.status === "done" ? "text-stone-600" : step.status === "error" ? "text-red-500" : "text-stone-400")}>
                        {step.name}
                        {step.status === "running" && <span className="ml-1 inline-block animate-pulse">●</span>}
                      </span>
                      {!isMech(step.id) && (
                        <button
                          onClick={() => setCuSkillPickerStep(step.id)}
                          disabled={isRunning}
                          className={cn("text-[10px] px-1 py-0.5 border rounded-none transition-colors",
                            (cuSkillBindings[step.id]?.length || 0) > 0
                              ? "border-violet-300 bg-violet-50 text-violet-600 hover:bg-violet-100"
                              : "border-stone-200 bg-stone-50 text-stone-400 hover:bg-stone-100")}
                          title={(cuSkillBindings[step.id]?.length || 0) > 0 ? (cuSkillBindings[step.id] || []).map((id: string) => cuSkillNames[id] || id).join("、") : t("cu.skillBindTitle")}
                        >🧩 {(cuSkillBindings[step.id]?.length || 0) > 0 ? cuSkillBindings[step.id].length : "+"}</button>
                      )}
                    </div>
                    {step.status === "running" && step.progress && (
                      <div className="text-[10px] text-emerald-600 truncate" title={step.progress}>{step.progress}</div>
                    )}
                    {step.status === "done" && step.size && (
                      <span className="text-[10px] text-stone-300">{step.size.toLocaleString()} chars</span>
                    )}
                    {step.status === "error" && step.error && (
                      <div className="text-[10px] text-red-400 truncate" title={step.error}>{step.error}</div>
                    )}
                    {step.status === "skip" && (
                      <span className="text-[10px] text-stone-300">Skipped</span>
                    )}
                    {/* 2026-12-08 Fleming：API Map 分批重跑面板（504 修正）— 批次籤 + 失敗批重跑 + timeout 可調 */}
                    {step.id === "api-map" && !isRunning && (apiMapBatches || apiMapRerun?.running) && (
                      <div className="mt-1 flex flex-col gap-1">
                        {apiMapRerun?.running ? (
                          <div className="text-[10px] text-emerald-600" title={apiMapRerun.msg}>{apiMapRerun.msg || t("cu.apiMapBatch.running")}</div>
                        ) : (
                          <>
                            {apiMapBatches && (
                              <div className="flex items-center gap-1 flex-wrap">
                                <span className="text-[10px] text-stone-400 shrink-0">{t("cu.apiMapBatch.label")} {apiMapBatches.filter(b => b.status === "done").length}/{apiMapBatches.length}</span>
                                {apiMapBatches.map(b => (
                                  <button
                                    key={b.id}
                                    onClick={() => { if (b.status !== "done" || apiMapBatches.filter(x => x.status !== "done").length === 0) rerunApiMapBatches(b.index); }}
                                    disabled={apiMapRerun?.running || b.status === "running"}
                                    title={`批 ${b.index + 1}：${b.files} 檔 / ${b.routes} routes / ${b.entries} entries${b.error ? `\n${b.error}` : ""}${b.status !== "done" ? `\n${t("cu.apiMapBatch.rerunOne")}` : ""}`}
                                    className={`text-[9px] px-1 py-0.5 border rounded-none leading-tight ${
                                      b.status === "done" ? "border-stone-200 bg-stone-50 text-stone-400"
                                        : b.status === "error" ? "border-red-300 bg-red-50 text-red-500 hover:bg-red-100 cursor-pointer"
                                        : "border-amber-300 bg-amber-50 text-amber-600 hover:bg-amber-100 cursor-pointer"}`}
                                  >{b.index + 1}{b.status === "done" ? "✓" : b.status === "error" ? "✗" : "…"}</button>
                                ))}
                                {apiMapBatchMeta && apiMapBatchMeta.entryCount > 0 && (
                                  <span className="text-[10px] text-stone-300">· {apiMapBatchMeta.entryCount} entries</span>
                                )}
                              </div>
                            )}
                            <div className="flex items-center gap-1.5">
                              {apiMapBatches && apiMapBatches.some(b => b.status === "error") && (
                                <button onClick={() => rerunApiMapBatches("failed")}
                                  className="text-[10px] px-1.5 py-0.5 border rounded-none border-red-300 bg-red-50 text-red-600 hover:bg-red-100 font-bold"
                                >🔁 {t("cu.apiMapBatch.rerunFailed")}（{apiMapBatches.filter(b => b.status === "error").length}）</button>
                              )}
                              {apiMapBatches && apiMapBatches.length > 0 && (
                                <button onClick={() => rerunApiMapBatches("all")}
                                  className="text-[10px] px-1.5 py-0.5 border rounded-none border-stone-200 bg-stone-50 text-stone-500 hover:bg-stone-100"
                                >🔄 {t("cu.apiMapBatch.rerunAll")}</button>
                              )}
                              <label className="flex items-center gap-1 text-[10px] text-stone-400">
                                {t("cu.apiMapBatch.timeout")}
                                <input type="number" min={1} max={30} value={apiMapTimeoutMin}
                                  onChange={e => setApiMapTimeoutMin(Math.max(1, Math.min(30, Number(e.target.value) || 5)))}
                                  className="w-10 px-0.5 py-0.5 border border-stone-300 rounded text-[10px]" />
                              </label>
                            </div>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
              return (<>
                {/* 左：機械層 */}
                <div className="w-[38%] shrink-0 flex flex-col gap-1.5 min-h-0">
                  <div className="text-[11px] font-bold text-stone-500 pb-0.5 border-b" style={{ borderColor: "#e7e5e4" }}>⚙️ 機械層（deterministic）</div>
                  {mech.map(StepTile)}
                  <div className="mt-auto text-[10px] text-stone-300 leading-relaxed">程式掃描 — 免 LLM、不吃 token</div>
                </div>
                {/* 右：智慧層 */}
                <div className="flex-1 flex flex-col gap-1.5 min-h-0">
                  <div className="text-[11px] font-bold text-stone-500 pb-0.5 border-b" style={{ borderColor: "#e7e5e4" }}>🤖 智慧層（LLM 生成）</div>
                  {smart.map(StepTile)}
                </div>
              </>);
            })()}
          </div>
          {/* 2026-12-01 Fleming：每日定時全量排程（時間預設 00:00；白天不自動跑，增量只在 import/開專案時） */}
          <div className="px-5 py-2 border-t flex items-center gap-2.5 text-xs flex-wrap" style={{ borderColor: "#f0f0f0", backgroundColor: "#fafaf9" }}>
            <span className="font-bold text-stone-600 shrink-0" title={t("cu.schedule.hint")}>🌙 {t("cu.schedule.title")}</span>
            <input
              type="time" value={cuSchedule?.time || "00:00"}
              onChange={(e) => setCuSchedule(s => s ? { ...s, time: e.target.value } : { enabled: true, time: e.target.value })}
              disabled={!cuSchedule || cuSchedule.enabled === false}
              className="px-1.5 py-0.5 rounded border border-stone-300 text-xs"
            />
            <label className="flex items-center gap-1 text-stone-600 shrink-0 cursor-pointer">
              <input type="checkbox" checked={cuSchedule ? cuSchedule.enabled !== false : true}
                onChange={(e) => setCuSchedule(s => ({ enabled: e.target.checked, time: s?.time || "00:00", nextRun: s?.nextRun }))} />
              {t("cu.schedule.enabled")}
            </label>
            {cuSchedule?.enabled !== false && cuSchedule?.nextRun && (
              <span className="text-stone-400 truncate">{t("cu.schedule.next")} {new Date(cuSchedule.nextRun).toLocaleString()}</span>
            )}
            <button
              onClick={async () => {
                if (cuScheduleSaving) return;
                setCuScheduleSaving(true);
                try {
                  const r = await fetch(`${API_BASE}/api/coding-project/cu-schedule`, {
                    method: "POST", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ enabled: cuSchedule ? cuSchedule.enabled !== false : true, time: cuSchedule?.time || "00:00" }),
                  });
                  if (r.ok) {
                    const d = await fetch(`${API_BASE}/api/coding-project/cu-schedule`).then(x => x.ok ? x.json() : null);
                    if (d) setCuSchedule(d);
                  }
                } catch {} finally { setCuScheduleSaving(false); }
              }}
              disabled={cuScheduleSaving}
              className="shrink-0 px-2 py-0.5 rounded bg-stone-800 text-white font-bold hover:bg-stone-900 disabled:opacity-50"
            >{cuScheduleSaving ? "⏳" : t("cu.schedule.save")}</button>
          </div>
          {/* Footer */}
          <div className="px-5 py-3 border-t flex items-center justify-between" style={{ borderColor: "#f0f0f0" }}>
            <span className="text-sm text-stone-400">
              {isBulkRunning
                ? "AI 正在分析專案..."
                : `${persistedSteps.filter(s => s.status === "done").length}/${persistedSteps.length} 完成`}
            </span>
            <div className="flex gap-2">
              {/* 2026-10-31 Fleming：從沒跑過 → 只給一顆「開始掃描」；跑過才出現「重跑/增量」兩顆 */}
              {!isBulkRunning && cuHasAnyRun ? (
                <>
                  <button
                    onClick={() => { if (onStartCodeUnderstanding) { onStartCodeUnderstanding(true); } }}
                    title="忽略 watermark，全部 step 重跑（會燒 token）"
                    className="px-3 py-1.5 text-sm font-bold rounded-lg border transition-colors"
                    style={{ borderColor: "#fde68a", color: "#b45309", backgroundColor: "#fffbeb" }}
                  >
                    🔄 全量重跑
                  </button>
                  <button
                    onClick={() => { if (onStartCodeUnderstanding) { onStartCodeUnderstanding(false); } }} // 2026-09-06：增量模式 — server 只重跑有變更的步驟（watermark 比對）；force 全量留給特殊情況

                    className="px-4 py-1.5 text-sm font-bold rounded-lg border transition-colors disabled:opacity-50"
                    style={{ borderColor: "#bbf7d0", color: "#059669", backgroundColor: "#f0fdf4" }}
                  >
                    🚀 執行（增量）
                  </button>
                </>
              ) : !isBulkRunning ? (
                <button
                  onClick={() => { if (onStartCodeUnderstanding) { onStartCodeUnderstanding(false); } }}
                  className="px-4 py-1.5 text-sm font-bold rounded-lg border transition-colors"
                  style={{ borderColor: "#bbf7d0", color: "#059669", backgroundColor: "#f0fdf4" }}
                >
                  🚀 開始掃描
                </button>
              ) : null}
              {/* Close button — replaces 完成 ✅ */}
              {!isBulkRunning && (
                <button onClick={() => { setShowCUModal(false); }} className="px-4 py-1.5 text-sm font-bold text-white rounded-lg bg-emerald-600 hover:bg-emerald-700">
                  關閉
                </button>
              )}
            </div>
          </div>
            </>);
          })()}
        </div>
      </div>
    )}

    {/* CU Skill Picker Modal */}
    {cuSkillPickerStep && (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={() => setCuSkillPickerStep(null)}>
        <div className="bg-white rounded-2xl shadow-2xl border border-stone-200 flex flex-col" style={{ width: "min(560px, 90vw)", maxHeight: "75vh" }} onClick={e => e.stopPropagation()}>
          <div className="flex items-center justify-between px-5 py-3 border-b border-stone-200">
            <h3 className="text-sm font-bold text-stone-800">🧩 綁定 PAAW Skill — {persistedSteps.find(x => x.id === cuSkillPickerStep)?.name || cuSkillPickerStep}</h3>
            <button onClick={() => setCuSkillPickerStep(null)} className="text-stone-400 hover:text-stone-600 text-lg">✕</button>
          </div>
          <div className="flex-1 overflow-y-auto p-4">
            <SkillPicker
              rootPath={rootPath}
              selected={cuSkillBindings[cuSkillPickerStep] || []}
              onChange={(skills: string[]) => saveCuSkillBinding(cuSkillPickerStep, skills)}
              theme={tk}
            />
          </div>
          <div className="px-5 py-3 border-t border-stone-200 flex justify-end">
            <button onClick={() => setCuSkillPickerStep(null)} className="px-4 py-1.5 text-sm font-bold text-white rounded-lg bg-violet-600 hover:bg-violet-700">完成</button>
          </div>
        </div>
      </div>
    )}

    {/* Context Debug Modal */}
    {showEmContextDebug && emContextDebug && (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={() => setShowEmContextDebug(false)}>
        <div className="bg-white rounded-xl shadow-2xl w-[90vw] max-w-4xl max-h-[85vh] flex flex-col" onClick={e => e.stopPropagation()}>
          <div className="shrink-0 px-5 py-3 border-b border-stone-200 flex items-center justify-between">
            <h3 className="text-sm font-bold text-stone-800">🔍 EM Context Debug — {emContextDebug.agentId || "architect"}</h3>
            <div className="flex items-center gap-3">
              {emContextDebug.totalLength != null && typeof emContextDebug.totalLength === "number" && (
                <span className="text-xs px-2 py-1 rounded bg-blue-50 text-blue-600">{emContextDebug.totalLength.toLocaleString()} chars total</span>
              )}
              <button onClick={() => setShowEmContextDebug(false)} className="text-stone-400 hover:text-stone-600 text-lg">✕</button>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto p-5 space-y-4 text-sm">
            {emContextDebug.error && (
              <div className="p-3 rounded bg-red-50 text-red-700">❌ {emContextDebug.error}</div>
            )}
            <div>
              <div className="flex items-center gap-2 mb-1">
                <span className="font-bold text-stone-700">📝 Base System Prompt</span>
                {typeof emContextDebug.baseSystemPromptLength === "number" && (
                  <span className="text-xs text-stone-400">({emContextDebug.baseSystemPromptLength.toLocaleString()} chars)</span>
                )}
              </div>
              <pre className="whitespace-pre-wrap text-xs bg-stone-50 p-3 rounded-lg max-h-64 overflow-y-auto border border-stone-200">{emContextDebug.baseSystemPrompt || "(empty)"}</pre>
            </div>
            {(emContextDebug.dynamicContext || []).map((ctx: any, i: number) => (
              <div key={i}>
                <div className="flex items-center gap-2 mb-1">
                  <span className="font-bold text-stone-700">📂 {ctx.source}</span>
                  <span className="text-xs text-stone-400">({(typeof ctx.content === "string" ? ctx.content.length : JSON.stringify(ctx.content).length)?.toLocaleString() || "?"} chars)</span>
                </div>
                <pre className="whitespace-pre-wrap text-xs bg-stone-50 p-3 rounded-lg max-h-48 overflow-y-auto border border-stone-200">{typeof ctx.content === "string" ? ctx.content : JSON.stringify(ctx.content, null, 2) || "(empty)"}</pre>
              </div>
            ))}
          </div>
        </div>
      </div>
    )}
    {/* 📋 派工報告 modal 已移除（2026-10-25 Fleming：改獨立 tab page — 👷 生產 menu → 派工報告；EM 內按鈕走 onOpenDispatchReports） */}
    </>
  );
}

// ── Git Changes Preview Panel removed ──
// EM chat works from commit changes directly, no need for a separate panel

