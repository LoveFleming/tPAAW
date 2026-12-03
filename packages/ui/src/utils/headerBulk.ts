/**
 * headerBulk — API Tester headers 的 Postman 式 Bulk Edit 轉換（2026-12-03）
 *
 * 抽成純函式（無 React / 無 fetch）→ 可單元測試；ApiRequestTabSheet 只負責 UI。
 *
 * 格式：每行一個 header `key:value`
 *   - 空行忽略
 *   - 行首 `//` = 該 header 停用（enabled: false）
 *   - 沒有冒號的行 → 整行當 key、value 空（貼 `Bearer xxx` 不會炸）
 *   - 只切第一個冒號（value 內含 `https://...` 不受影響）
 */

export interface BulkHeader { key: string; value: string; enabled: boolean; }

/** headers → bulk 文字（停用的加 `//` 前綴；空 key/value 略過） */
export function headersToBulkText(headers: BulkHeader[]): string {
  return (headers || [])
    .filter(h => h && (h.key || h.value))
    .map(h => (h.enabled === false ? `//${h.key}:${h.value}` : `${h.key}:${h.value}`))
    .join("\n");
}

/** bulk 文字 → headers（Postman 行為：切回 key-value 即套用） */
export function bulkTextToHeaders(text: string): BulkHeader[] {
  const out: BulkHeader[] = [];
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    let enabled = true;
    if (line.startsWith("//")) { enabled = false; line = line.slice(2).trim(); }
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx < 0) {
      out.push({ key: line, value: "", enabled });
      continue;
    }
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (!key && !value) continue;
    out.push({ key, value, enabled });
  }
  return out;
}
