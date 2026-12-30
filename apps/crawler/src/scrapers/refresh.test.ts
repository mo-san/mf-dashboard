import type { Page } from "playwright";
import { afterEach, describe, expect, test, vi } from "vitest";
import { normalizeCrawlerError } from "../crawler-progress.js";
import { getHttpBody } from "./http.js";

vi.mock("./http.js", () => ({ getHttpBody: vi.fn<() => Promise<Buffer>>() }));
afterEach(() => vi.resetAllMocks());
import {
  clickRefreshButton,
  RefreshButtonTimeout,
  getMaxWaitMinutes,
  getRefreshStatus,
  navigateToAccountsPage,
  summarizeRefreshRows,
  type RefreshStatusRow,
} from "./refresh.js";

describe("getMaxWaitMinutes", () => {
  test.each([undefined, "", "0", "-1", "Infinity", "NaN"])(
    "invalid MAX_WAIT_MINUTES=%s は default 値を返す",
    (value) => {
      expect(getMaxWaitMinutes({ MAX_WAIT_MINUTES: value })).toBe(20);
    },
  );

  test("有限の正数を返す", () => {
    expect(getMaxWaitMinutes({ MAX_WAIT_MINUTES: "12.5" })).toBe(12.5);
  });
});

describe("summarizeRefreshRows", () => {
  test.each<{
    expected: { incompleteAccounts: string[]; remainingCount: number };
    name: string;
    rows: RefreshStatusRow[];
  }>([
    {
      name: "更新中のアカウント名と件数を返す",
      rows: [
        { name: "Institution A", statuses: ["更新中"] },
        { name: "Institution B", statuses: ["正常"] },
        { name: "Institution C", statuses: ["更新中"] },
      ],
      expected: {
        incompleteAccounts: ["Institution A", "Institution C"],
        remainingCount: 2,
      },
    },
    {
      name: "複数の状態セルに更新中があれば1件として数える",
      rows: [{ name: "Institution A", statuses: ["更新中", "正常"] }],
      expected: { incompleteAccounts: ["Institution A"], remainingCount: 1 },
    },
    {
      name: "完全一致しない状態は更新中として数えない",
      rows: [
        { name: "Institution A", statuses: ["更新中 → 一時停止中"] },
        { name: "Institution B", statuses: ["再更新中"] },
      ],
      expected: { incompleteAccounts: [], remainingCount: 0 },
    },
    {
      name: "空の行一覧は0件を返す",
      rows: [],
      expected: { incompleteAccounts: [], remainingCount: 0 },
    },
    {
      name: "名称がない更新中行も件数には含める",
      rows: [{ name: null, statuses: [" 更新中 "] }],
      expected: { incompleteAccounts: [], remainingCount: 1 },
    },
    {
      name: "空白のみの名称は除外し更新中行を件数には含める",
      rows: [{ name: " \t ", statuses: ["更新中"] }],
      expected: { incompleteAccounts: [], remainingCount: 1 },
    },
  ])("$name", ({ rows, expected }) => {
    expect(summarizeRefreshRows(rows)).toEqual(expected);
  });
});

describe("getRefreshStatus", () => {
  // Navigation interruptions cannot be induced deterministically in read-only E2E.
  // This minimal anonymous fixture verifies the replacement never touches the DOM.
  const updating =
    '<table id="account-table"><tr><td>Institution A</td><td class="account-status">更新中</td></tr></table>';
  const complete =
    '<table id="account-table"><tr><td>Institution A</td><td class="account-status">正常</td></tr></table>';

  function mockPage() {
    const request = {};
    const locator = vi.fn<() => unknown>(() => {
      throw new Error("Execution context was destroyed");
    });
    const goto = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const click = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    return { request, locator, goto, click, page: { request, locator, goto } as unknown as Page };
  }

  test("ブラウザーの実行コンテキストに触れずHTTPで状態を取得する", async () => {
    vi.mocked(getHttpBody).mockResolvedValue(Buffer.from(updating));
    const { page, locator, goto, request } = mockPage();
    await expect(getRefreshStatus(page)).resolves.toEqual({
      incompleteAccounts: ["Institution A"],
      remainingCount: 1,
    });
    expect(getHttpBody).toHaveBeenCalledWith(
      request,
      "https://moneyforward.com/accounts",
      "text/html",
    );
    expect(locator).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  test.each([
    "<html>Sign in</html>",
    '<table id="account-table"></table><table id="account-table"></table>',
  ])("欠損・重複した表を完了とみなさない", async (html) => {
    // Expired login and DOM corruption cannot safely be requested from live E2E.
    vi.mocked(getHttpBody).mockResolvedValue(Buffer.from(html));
    await expect(getRefreshStatus(mockPage().page)).rejects.toThrow("table missing or ambiguous");
  });

  test("HTTP障害を更新完了とみなさない", async () => {
    vi.mocked(getHttpBody).mockRejectedValue(new Error("HTTP failure"));
    await expect(getRefreshStatus(mockPage().page)).rejects.toThrow("HTTP failure");
  });

  function refreshPage() {
    const mock = mockPage();
    mock.locator.mockImplementation(() => ({ first: () => ({ click: mock.click }) }) as never);
    const waitForTimeout = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    return { ...mock, page: { ...mock.page, waitForTimeout } as unknown as Page };
  }

  test("操作可能になる前のタイムアウトでは実際のクリックを送らない", async () => {
    const { page, click } = refreshPage();
    const timeout = new Error("timeout");
    timeout.name = "TimeoutError";
    click.mockRejectedValueOnce(timeout);
    await expect(clickRefreshButton(page)).rejects.toBeInstanceOf(RefreshButtonTimeout);
    expect(
      normalizeCrawlerError(new RefreshButtonTimeout("操作前の待機"), "refresh_failed").code,
    ).toBe("moneyforward_timeout");
    expect(click).toHaveBeenCalledOnce();
    expect(click).toHaveBeenCalledWith({ trial: true, timeout: 30000 });
  });

  test("クリック送信後の失敗は操作前のタイムアウトとして扱わない", async () => {
    const { page, click } = refreshPage();
    const timeout = new Error("timeout");
    timeout.name = "TimeoutError";
    click.mockResolvedValueOnce(undefined).mockRejectedValueOnce(timeout);
    await expect(clickRefreshButton(page)).rejects.toBe(timeout);
  });

  test("一括更新の開始後は画面遷移せず、更新中から完了へHTTPでポーリングする", async () => {
    vi.mocked(getHttpBody)
      .mockResolvedValueOnce(Buffer.from(updating))
      .mockResolvedValueOnce(Buffer.from(complete));
    const { page, goto, click } = refreshPage();
    const onWaiting = vi.fn<() => void>();
    await expect(clickRefreshButton(page, { pollIntervalMs: 0, onWaiting })).resolves.toEqual({
      completed: true,
      incompleteAccounts: [],
    });
    expect(click).toHaveBeenCalledTimes(2);
    expect(click).toHaveBeenNthCalledWith(1, { trial: true, timeout: 30000 });
    expect(click).toHaveBeenNthCalledWith(2, { timeout: 30000 });
    expect(goto).toHaveBeenCalledOnce();
    expect(goto).toHaveBeenCalledWith("https://moneyforward.com/", {
      waitUntil: "domcontentloaded",
    });
    expect(onWaiting).toHaveBeenCalledTimes(2);
    expect(onWaiting).toHaveBeenNthCalledWith(1, expect.objectContaining({ remainingCount: 1 }));
    expect(onWaiting).toHaveBeenNthCalledWith(2, expect.objectContaining({ remainingCount: 0 }));
  });

  test("待機期限を過ぎた場合もHTTPで未完了口座を返す", async () => {
    vi.mocked(getHttpBody).mockResolvedValue(Buffer.from(updating));
    await expect(clickRefreshButton(refreshPage().page, { maxWaitMinutes: 0 })).resolves.toEqual({
      completed: false,
      incompleteAccounts: ["Institution A"],
      remainingCount: 1,
    });
  });
});

describe("navigateToAccountsPage", () => {
  test.each([
    "page.goto: net::ERR_ABORTED at https://moneyforward.com/accounts",
    'page.goto: Navigation to "https://moneyforward.com/accounts" is interrupted by another navigation to "https://moneyforward.com/accounts"',
    "page.goto: Timeout 30000ms exceeded.",
  ])("一時的な遷移エラーを1回だけ再試行する: %s", async (message) => {
    const goto = vi
      .fn<(...args: any[]) => any>()
      .mockRejectedValueOnce(new Error(message))
      .mockResolvedValueOnce(null);
    const isClosed = vi.fn<(...args: any[]) => any>().mockReturnValue(false);
    const retryPage = { goto, isClosed } as unknown as Page;

    await navigateToAccountsPage(retryPage, { retryDelayMs: 0 });

    expect(goto).toHaveBeenCalledTimes(2);
    expect(goto).toHaveBeenCalledWith(
      "https://moneyforward.com/accounts",
      expect.objectContaining({ timeout: 60000, waitUntil: "domcontentloaded" }),
    );
  });

  test("Page crashedは再試行せず元のエラーを返す", async () => {
    const error = new Error("page.goto: Page crashed");
    const goto = vi.fn<(...args: any[]) => any>().mockRejectedValue(error);
    const page = {
      goto,
      isClosed: vi.fn<(...args: any[]) => any>().mockReturnValue(false),
    } as unknown as Page;

    await expect(navigateToAccountsPage(page, { retryDelayMs: 0 })).rejects.toBe(error);
    expect(goto).toHaveBeenCalledOnce();
  });
});
