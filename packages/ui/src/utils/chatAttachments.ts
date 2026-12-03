/**
 * chatAttachments — chat 附件（🖼️ 貼圖 / 📄 文字檔）共用流程（2026-12-03 Fleming）
 *
 * 為什麼要有這支：
 *   原本 EMDashboard / AgentSideChat / CodingIDE 三處各自複製一份「上傳圖 → path、上傳文字檔 →
 *   小檔 inline / 大檔附 path」的邏輯。改一次要改三處 = 一定會走鐘（Fleming：下次改就不用改兩個地方）。
 *   現在單一來源，所有 chat 面（含未來新頁面）都呼叫這裡。
 *
 * 使用方式（配合 ChatInputBar 的 submit payload）：
 *   const uploadedPaths = await uploadPendingImages(images, { ruRoot });
 *   const { fileBlocks, fileMeta } = await buildUploadedFileBlocks(files, { ruRoot });
 *   const textPart = composeMessageText(text, { uploadedPaths, fileBlocks, fileMeta, defaultFileMsg });
 */

import API_BASE from "../api";
import { stableStringify } from "../utils";
import type { PendingImage, PendingFile } from "../components/ChatInputBar";

/** 文字檔內嵌上限（超過就只附 path，讓 agent 自己 read_file） */
export const INLINE_FILE_LIMIT = 8000;

export interface ChatUploadOptions {
  /** coding app：RU 根目錄 → 圖檔存進該 RU 的 .paaw/uploads（資產跟著 RU 走） */
  ruRoot?: string;
}

/** 🖼️ 上傳待送圖片（dataUrl）→ 回傳 agent 可用的 path 清單（失敗的略過） */
export async function uploadPendingImages(images: PendingImage[], opts?: ChatUploadOptions): Promise<string[]> {
  if (!images?.length) return [];
  const results = await Promise.all(images.map(async (img) => {
    try {
      const r = await fetch(`${API_BASE}/api/uploads`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dataUrl: img.dataUrl, ...(opts?.ruRoot ? { ruRoot: opts.ruRoot } : {}) }),
      });
      const d = await r.json();
      return d?.ok && d?.path ? String(d.path) : null;
    } catch { return null; }
  }));
  return results.filter(Boolean) as string[];
}

/** 📄 上傳文字檔 → 組出要 append 到訊息的文字區塊 + 氣泡用的檔名/大小 meta */
export async function buildUploadedFileBlocks(
  files: PendingFile[],
  opts?: ChatUploadOptions,
): Promise<{ fileBlocks: string; fileMeta: { name: string; size: number }[] }> {
  let fileBlocks = "";
  const fileMeta: { name: string; size: number }[] = [];
  for (const f of files || []) {
    fileMeta.push({ name: f.name, size: f.size });
    let uploaded: { abs?: string; rel?: string } | null = null;
    try {
      const r = await fetch(`${API_BASE}/api/uploads/text`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: stableStringify({ content: f.text, filename: f.name, ...(opts?.ruRoot ? { ruRoot: opts.ruRoot } : {}) }),
      });
      const j = await r.json();
      if (j?.ok) uploaded = { abs: j.abs, rel: j.rel };
    } catch { /* fallback inline */ }
    const ref = uploaded?.rel || uploaded?.abs;
    if (f.text.length <= INLINE_FILE_LIMIT) {
      const pathNote = ref ? `\npath: ${ref}（已存檔，可用 read_file 讀取）` : "";
      fileBlocks += `\n\n[User uploaded file: ${f.name}]${pathNote}\n\`\`\`\n${f.text}\n\`\`\``;
    } else if (ref) {
      fileBlocks += `\n\n[User uploaded file: ${f.name} (${f.text.length} chars)]\npath: ${ref}\n(檔案較大未內嵌 — 請用 read_file 讀取完整內容)`;
    } else {
      fileBlocks += `\n\n[Upload failed for ${f.name} — 檔案過大且上傳失敗，請提醒使用者重試]`;
    }
  }
  return { fileBlocks, fileMeta };
}

/** 合併「打的字 + 上傳檔區塊」→ 真正送出的 text（純圖 / 純檔也會有預設提示詞） */
export function composeMessageText(
  typed: string,
  { uploadedPaths, fileBlocks, fileMeta, defaultFileMsg }: {
    uploadedPaths: string[];
    fileBlocks: string;
    fileMeta: { name: string; size: number }[];
    defaultFileMsg: string;
  },
): string {
  const base = (typed || "").trim() || (uploadedPaths.length > 0 ? "請看這張圖" : "");
  if (!base && fileMeta.length > 0) return defaultFileMsg + fileBlocks;
  return base + fileBlocks;
}
