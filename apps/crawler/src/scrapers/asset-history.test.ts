import type { Page } from "playwright";
import { afterEach, describe, expect, test, vi } from "vitest";
import { getAssetHistory } from "./asset-history.js";
import { getHttpBody } from "./http.js";
vi.mock("./http.js", () => ({ getHttpBody: vi.fn<() => Promise<Buffer>>() }));
afterEach(() => vi.resetAllMocks());
const page = { request: {} } as unknown as Page;

// Login expiry, missing premium access, and corrupt download pages cannot be
// induced safely in authenticated read-only E2E. Keep failure markup minimal.
const table =
  '<table class="table-bordered"><thead><tr><th>日付</th><th>合計</th><th>Category A</th><th>詳細</th></tr></thead><tbody></tbody></table>';
describe("getAssetHistory failures", () => {
  test("ログイン画面を空履歴とみなさない", async () => {
    vi.mocked(getHttpBody).mockResolvedValue(Buffer.from("<html>Sign in</html>"));
    await expect(getAssetHistory(page)).rejects.toThrow("Asset history table");
  });
  test.each([
    "",
    '<a href="https://example.com/bs/history/csv">CSV</a>',
    '<a href="/bs/history/csv">CSV</a><a href="/bs/history/csv">CSV</a>',
  ])("欠損・外部・重複したCSVリンクへ進まない", async (links) => {
    vi.mocked(getHttpBody).mockResolvedValue(Buffer.from(table + links));
    await expect(getAssetHistory(page)).rejects.toThrow("CSV download link missing or ambiguous");
    expect(getHttpBody).toHaveBeenCalledOnce();
  });
  test("CSV取得エラーをそのまま失敗として扱う", async () => {
    vi.mocked(getHttpBody)
      .mockResolvedValueOnce(Buffer.from(table + '<a href="/bs/history/csv">CSV</a>'))
      .mockRejectedValueOnce(new Error("download failed"));
    await expect(getAssetHistory(page)).rejects.toThrow("download failed");
  });
  test("不正なShift_JISを空履歴とみなさない", async () => {
    vi.mocked(getHttpBody)
      .mockResolvedValueOnce(Buffer.from(table + '<a href="/bs/history/csv">CSV</a>'))
      .mockResolvedValueOnce(Buffer.from([0x81]));
    await expect(getAssetHistory(page)).rejects.toThrow("Invalid asset history CSV encoding");
  });
});
