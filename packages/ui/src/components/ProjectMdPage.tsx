/**
 * ProjectMdPage — 📄 Prod Spec（PROJECT.md）唯讀渲染頁
 *
 * 2026-11-16 Fleming：product spec 做在 project page；tab 改名 Prod Spec、跟 PAAW project 解耦
 * 2026-11-16 Fleming（晚，定版）：頁面**唯讀** — render 好的 markdown + mermaid 圖
 *   人不直接改；全部從右邊林曉薇（架構師）side chat 討論 → 收斂後她用 spec_write 工具寫入
 * Style：與 ReleaseManager / Handover side chat 版面一致（ColResizer splitter + px-5 版距）
 * 檔案：.paaw/PROJECT.md（marker 切區，server lib/project-md.mjs 同 schema）
 */

import React, { useState, useEffect, useCallback } from "react";
import API_BASE from "../api";
import { useI18n } from "../i18n";
import AgentSideChat from "./AgentSideChat";
import MarkdownText from "./MarkdownText"; // 渲染 markdown + mermaid 圖（sequenceDiagram / flowchart）
import { useColResize, ColResizer } from "./ColResizer";

interface Props {
  rootPath: string;
  theme?: { bg?: string; bgMuted?: string; borderLight?: string; accent?: string; accentBg?: string; text?: string };
}

export default function ProjectMdPage({ rootPath, theme }: Props) {
  const { t } = useI18n();
  const tk = theme || {};
  const [exists, setExists] = useState<boolean | null>(null); // null = loading
  const [sections, setSections] = useState<string[]>(new Array(8).fill(""));
  const [activeIdx, setActiveIdx] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [showChat, setShowChat] = useState(true); // 林曉薇 side chat 開關（預設開）
  const [filling, setFilling] = useState(false); // ✨ AI 填整份進行中（2026-11-18）
  const [fillProg, setFillProg] = useState<{ done: number; total: number } | null>(null); // 分段進度（2026-12-10）
  const [failedSecs, setFailedSecs] = useState<string[]>([]);
  // 版本下拉（2026-11-21 Fleming：可選哪一版，預設最新；沒有就顯示沒有）
  const [versions, setVersions] = useState<Array<{ version: string }>>([]);
  const [viewVersion, setViewVersion] = useState<string>("current");
  const [verSections, setVerSections] = useState<string[] | null>(null);
  const [verMeta, setVerMeta] = useState<{ version: string; updatedAt?: string } | null>(null);
  const chatPane = useColResize(520, 300, 760); // 2026-11-19 Fleming：預設寬與 architect/handover/release/ops 統一（520）

  const load = useCallback(async () => {
    if (!rootPath) return;
    try {
      const r = await fetch(`${API_BASE}/api/coding-project/project-md?path=${encodeURIComponent(rootPath)}`);
      const d = await r.json();
      setExists(!!d.exists);
      setSections((d.specSections && d.specSections.length === 8) ? d.specSections : new Array(8).fill(""));
      try {
        const vr = await fetch(`${API_BASE}/api/coding-project/project-md/spec-versions?path=${encodeURIComponent(rootPath)}`).then(x => x.json());
        setVersions(Array.isArray(vr?.versions) ? vr.versions : []);
      } catch { setVersions([]); }
    } catch {
      setExists(false);
      setVersions([]);
    }
  }, [rootPath]);

  useEffect(() => { setExists(null); load(); }, [load]);

  // 看歷史版本（唯讀）
  useEffect(() => {
    if (viewVersion === "current") { setVerSections(null); setVerMeta(null); return; }
    if (!rootPath || !viewVersion) return;
    let alive = true;
    (async () => {
      try {
        const d = await fetch(`${API_BASE}/api/coding-project/project-md/spec-versions/${encodeURIComponent(viewVersion)}?path=${encodeURIComponent(rootPath)}`).then(x => x.json());
        if (!alive) return;
        const secs = d?.spec?.sections;
        setVerSections(Array.isArray(secs) && secs.length === 8 ? secs.map((x: any) => String(x || "")) : new Array(8).fill(""));
        setVerMeta({ version: d?.spec?.version || viewVersion, updatedAt: d?.spec?.updatedAt });
      } catch { if (alive) { setVerSections(new Array(8).fill("")); setVerMeta({ version: viewVersion }); } }
    })();
    return () => { alive = false; };
  }, [viewVersion, rootPath]);
  // 曉薇寫入後自動看到：切 tab 或視窗聚焦時重抓（輕量，不打擾）
  useEffect(() => {
    const onFocus = () => load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [load]);

  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  // 分段填寫 job：狀態輪詢（2026-12-10 — 8 節各自一次 LLM，寫完立刻落盤；可只重跑失敗節）
  const pollFill = useCallback(async () => {
    if (!rootPath) return null;
    try {
      const r = await fetch(`${API_BASE}/api/coding-project/project-md/spec-fill/status?path=${encodeURIComponent(rootPath)}`);
      const d = await r.json();
      if (d?.exists === false) return d;
      setFillProg({ done: d.done || 0, total: d.total || 8 });
      setFailedSecs(Array.isArray(d.failed) ? d.failed : []);
      return d;
    } catch { return null; }
  }, [rootPath]);

  const waitForFill = useCallback(async () => {
    const deadline = Date.now() + 45 * 60_000;
    let st = await pollFill();
    while (Date.now() < deadline) {
      if (st && st.running === false && st.finishedAt) return st;
      await new Promise(ok => setTimeout(ok, 2500));
      st = await pollFill();
    }
    return st;
  }, [pollFill]);

  // ✨ AI 填整份（2026-11-18；2026-12-10 改成分段 job + 進度；失敗節可只重跑那些節）
  const postFill = async (body: any) => {
    const r = await fetch(`${API_BASE}/api/coding-project/project-md/spec-fill?path=${encodeURIComponent(rootPath)}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}),
    });
    const d = await r.json();
    if (!r.ok || (!d.started && !d.alreadyRunning && !d.running)) {
      throw new Error(d?.error || d?.reason || "生成失敗 — 未寫入");
    }
    return waitForFill();
  };

  const startFill = async (body: any) => {
    if (filling) return;
    setFilling(true);
    setFailedSecs([]);
    try {
      let st = await postFill(body);
      await load();
      if (!st || st.running) { window.alert(t("projectMd.fillStillRunning")); return; }
      let failed: string[] = st.failed || [];
      // 有失敗節 → 問人要只重跑失敗節（不需整份重來）
      while (failed.length) {
        setFailedSecs(failed);
        const ok = window.confirm(
          t("projectMd.fillPartial").replace("{done}", String(st.done || 0)).replace("{total}", String(st.total || 8)).replace("{failed}", failed.join(", ")),
        );
        if (!ok) break;
        st = await postFill({ sections: failed });
        await load();
        if (!st || st.running) { window.alert(t("projectMd.fillStillRunning")); return; }
        failed = st.failed || [];
      }
      if (!failed.length) window.alert(t("projectMd.fillAllDone").replace("{n}", String(st.done || 0)));
    } catch (e) {
      window.alert(e instanceof Error ? e.message : "spec-fill 請求失敗");
    } finally {
      setFilling(false);
    }
  };

  const fillAll = async () => {
    if (filling) return;
    if (!window.confirm(t("projectMd.fillAllTitle") + "\n\n「OK」開始？")) return;
    await startFill({});
  };

  // 載入時若已有背景 job 在跑（或上次被打斷）→ 接續顯示進度
  useEffect(() => {
    if (!rootPath) return;
    let cancelled = false;
    (async () => {
      const st = await pollFill();
      if (cancelled || !st?.running) return;
      setFilling(true);
      const end = await waitForFill();
      if (cancelled) return;
      await load();
      setFilling(false);
      if (end?.failed?.length) setFailedSecs(end.failed);
    })();
    return () => { cancelled = true; };
  }, [rootPath, pollFill, waitForFill, load]);

  if (!rootPath) return null;
  if (exists === null) {
    return <div className="flex items-center justify-center h-full text-stone-400 text-sm">⏳ {t("projectMd.loading")}</div>;
  }

  const tabLabels = [
    t("projectMd.sec1"), t("projectMd.sec2"), t("projectMd.sec3"), t("projectMd.sec4"),
    t("projectMd.sec5"), t("projectMd.sec6"), t("projectMd.sec7"), t("projectMd.sec8"),
  ];

  return (
    <div className="flex h-full min-h-0">
      {/* ── 左：📄 Product Spec（唯讀渲染 — 全靠右邊曉薇用 spec_write 寫入）── */}
      <div className="flex-1 min-w-0 flex flex-col" style={{ scrollbarWidth: "thin" }}>

        {/* 8 個 section tabs（sticky header，ReleaseManager 同款版距）*/}
        <div className="px-5 py-2.5 border-b sticky top-0 bg-white/95 backdrop-blur z-10 flex items-center gap-1 overflow-x-auto flex-none" style={{ borderColor: tk.borderLight }}>
          {tabLabels.map((label, i) => (
            <button
              key={i}
              onClick={() => { setActiveIdx(i); load(); }}
              className={`px-3 py-1.5 text-xs whitespace-nowrap border-b-2 transition-colors flex items-center gap-1.5 ${i === activeIdx ? "font-bold" : "opacity-60 hover:opacity-90"}`}
              style={{ borderBottomColor: i === activeIdx ? (tk.accent || "#8b5e3c") : "transparent", color: i === activeIdx ? (tk.accent || "#8b5e3c") : undefined }}
            >
              <span>{i + 1}. {label}</span>
              {sections[i] ? <span className="w-1.5 h-1.5 rounded-full bg-green-500 flex-none" title={t("projectMd.hasContent")} /> : <span className="w-1.5 h-1.5 rounded-full flex-none" style={{ background: "#d6d3d1" }} />}
            </button>
          ))}
          <div className="flex-1" />
          <button
            onClick={fillAll}
            disabled={filling}
            className="text-xs px-2 py-1 rounded-lg border transition-colors disabled:opacity-40 whitespace-nowrap"
            style={{ borderColor: tk.borderLight || "#e7e5e4", color: tk.accent || "#8b5e3c" }}
            title={t("projectMd.fillAllTitle")}
          >{filling ? `⏳ ${fillProg ? `${fillProg.done}/${fillProg.total}` : ""} ${t("projectMd.fillAllRunning")}` : t("projectMd.fillAll")}</button>
          {!filling && failedSecs.length > 0 && (
            <button
              onClick={() => startFill({ sections: failedSecs })}
              className="text-xs px-2 py-1 rounded-lg border transition-colors whitespace-nowrap"
              style={{ borderColor: "#f59e0b", color: "#b45309" }}
              title={`${t("projectMd.fillRetryFailed")}：${failedSecs.join(", ")}`}
            >↻ {t("projectMd.fillRetryFailed")}</button>
          )}
          {versions.length > 0 && (
            <select
              value={viewVersion}
              onChange={e => setViewVersion(e.target.value)}
              className="text-xs px-1.5 py-1 border rounded-lg bg-white whitespace-nowrap"
              style={{ borderColor: tk.borderLight || "#e7e5e4", color: tk.accent || "#8b5e3c" }}
              title={t("projectMd.versionTitle")}
            >
              <option value="current">{t("projectMd.versionCurrent")}</option>
              {[...versions].reverse().map(v => <option key={v.version} value={v.version}>{v.version}</option>)}
            </select>
          )}
          <button
            onClick={refresh}
            disabled={refreshing}
            className="text-xs px-2 py-1 rounded-lg border transition-colors disabled:opacity-40"
            style={{ borderColor: tk.borderLight || "#e7e5e4", color: tk.accent || "#8b5e3c" }}
            title={t("projectMd.refreshTitle")}
          >{refreshing ? "⏳" : "🔄"}</button>
          <button
            onClick={() => setShowChat(v => !v)}
            className="text-xs px-2 py-1 rounded-lg border transition-colors"
            style={{ borderColor: tk.borderLight || "#e7e5e4", color: tk.accent || "#8b5e3c" }}
            title={t("projectMd.chatToggle")}
          >💬</button>
        </div>

        {/* 唯讀渲染區：markdown + mermaid 圖 */}
        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 text-sm leading-relaxed" style={{ color: tk.text || "#44403c", scrollbarWidth: "thin" }}>
          <div className="text-sm font-bold mb-3">
            📄 {activeIdx + 1}. {tabLabels[activeIdx]}
            {verSections && <span className="ml-2 text-amber-600 font-normal">👁️ {verMeta?.version || viewVersion} 唯讀</span>}
          </div>
          {(verSections || sections)[activeIdx]?.trim() ? (
            <MarkdownText>{(verSections || sections)[activeIdx]}</MarkdownText>
          ) : (
            <div className="text-center py-8 text-stone-400 text-sm">
              <div className="text-2xl mb-2">📄</div>
              {t("projectMd.emptySection")}
            </div>
          )}
        </div>
      </div>

      {/* ── 右：林曉薇 side chat（架構師 — 討論 + spec_write 寫入；ReleaseManager 同款 splitter）── */}
      <ColResizer onDown={chatPane.startDrag} className={showChat ? "hidden md:block" : "hidden"} />
      <div className="shrink-0 border-l hidden md:flex flex-col" style={{ width: chatPane.width, borderColor: tk.borderLight, display: showChat ? undefined : "none" }}>
            <AgentSideChat
              agentId="architect"
              agentName={t("projectMd.chatName")}
              agentEmoji="🏛️"
              greeting={t("projectMd.chatGreeting")}
              cwd={rootPath}
              accent={tk.accent || "#8b5e3c"}
              height="100%"
              persistCrewId="coding.spec-side"
              modelFeature="sideChat.architect"
              placeholder={t("projectMd.chatPlaceholder")}
              suggestions={[
                { label: t("projectMd.sugg4Label"), prompt: t("projectMd.sugg4Prompt") },
                { label: t("projectMd.sugg5Label"), prompt: t("projectMd.sugg5Prompt") },
                { label: t("projectMd.sugg1Label"), prompt: `${t("projectMd.sugg1Prompt")}「${activeIdx + 1}. ${tabLabels[activeIdx]}」` },
                { label: t("projectMd.sugg2Label"), prompt: t("projectMd.sugg2Prompt") },
                { label: t("projectMd.sugg3Label"), prompt: `${t("projectMd.sugg3Prompt")}「${activeIdx + 1}. ${tabLabels[activeIdx]}」` },
              ]}
            />
          </div>

    </div>
  );
}
