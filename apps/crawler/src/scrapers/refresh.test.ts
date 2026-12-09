import type { Page } from "playwright";
import { chromium } from "playwright";
import { describe, expect, test, vi } from "vitest";
import {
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
  test("実際のページ遷移で読み取りが中断されても再取得し、リンクがない口座名も保持する", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      // The interruption and a missing service link cannot be induced safely in
      // read-only service E2E. Keep this navigation failure fixture anonymous/minimal.
      await page.route("https://moneyforward.com/accounts", (route) =>
        route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: '<table id="account-table"><tr><td>Institution A</td><td class="account-status">更新中</td></tr></table>',
        }),
      );
      await page.goto("https://moneyforward.com/accounts");
      const locate = page.locator.bind(page);
      const table = locate("#account-table");
      const evaluate = table.evaluate.bind(table);
      const interrupt = () =>
        page.evaluate(
          () =>
            new Promise<never>(() => {
              window.location.reload();
            }),
        );
      const evaluateSpy = vi
        .spyOn(table, "evaluate")
        .mockImplementation(evaluate)
        .mockImplementationOnce(interrupt);
      vi.spyOn(page, "locator").mockImplementation((selector) => {
        if (selector === "#account-table") return table;
        // Exercise the same real navigation failure against the old per-cell reader.
        if (selector === "#account-table tr:has(td.account-status)")
          return {
            count: async () => 1,
            nth: () => ({ locator: () => ({ allTextContents: interrupt }) }),
          } as unknown as ReturnType<Page["locator"]>;
        return locate(selector);
      });
      // The second read must use the real DOM extraction, rather than a mock result.
      await expect(getRefreshStatus(page)).resolves.toEqual({
        incompleteAccounts: ["Institution A"],
        remainingCount: 1,
      });
      expect(evaluateSpy).toHaveBeenCalledTimes(2);
    } finally {
      await browser.close();
    }
  });

  function mockPage(read: () => Promise<RefreshStatusRow[]>, closed = false) {
    const evaluate = vi.fn<() => Promise<RefreshStatusRow[]>>(read);
    const goto = vi.fn<() => Promise<null>>().mockResolvedValue(null);
    const locator = vi
      .fn<(selector: string) => { evaluate: typeof evaluate }>()
      .mockReturnValue({ evaluate });
    const page = {
      locator,
      goto,
      isClosed: vi.fn<() => boolean>().mockReturnValue(closed),
    } as unknown as Page;
    return { page, evaluate, goto, locator };
  }

  test("1回の読み取り結果から更新中の口座を集計する", async () => {
    const { page, evaluate, locator } = mockPage(async () => [
      { name: " Institution A ", statuses: ["更新中"] },
      { name: "Institution B", statuses: ["正常"] },
    ]);
    await expect(getRefreshStatus(page)).resolves.toEqual({
      incompleteAccounts: ["Institution A"],
      remainingCount: 1,
    });
    expect(evaluate).toHaveBeenCalledOnce();
    expect(locator).toHaveBeenCalledWith("#account-table");
  });

  test("遷移で読み取りが中断されたら口座一覧を開き直して1回だけ再取得する", async () => {
    const read = vi
      .fn<() => Promise<RefreshStatusRow[]>>()
      .mockRejectedValueOnce(
        new Error(
          "locator.evaluate: Execution context was destroyed, most likely because of a navigation",
        ),
      )
      .mockResolvedValueOnce([{ name: "Institution A", statuses: ["更新中"] }]);
    const { page, evaluate, goto } = mockPage(read);
    await expect(getRefreshStatus(page)).resolves.toEqual({
      incompleteAccounts: ["Institution A"],
      remainingCount: 1,
    });
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(goto).toHaveBeenCalledOnce();
    expect(goto).toHaveBeenCalledWith("https://moneyforward.com/accounts", expect.any(Object));
  });

  test("遷移による中断が続いたら2回目のエラーを返す", async () => {
    const failure = new Error("Execution context was destroyed");
    const { page, evaluate, goto } = mockPage(async () => {
      throw failure;
    });
    await expect(getRefreshStatus(page)).rejects.toBe(failure);
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(goto).toHaveBeenCalledOnce();
  });

  test.each([
    "Page crashed",
    "Timeout 60000ms exceeded",
    "Target page, context or browser has been closed",
  ])("遷移による中断以外は再試行しない: %s", async (message) => {
    const failure = new Error(message);
    const { page, evaluate, goto } = mockPage(async () => {
      throw failure;
    });
    await expect(getRefreshStatus(page)).rejects.toBe(failure);
    expect(evaluate).toHaveBeenCalledOnce();
    expect(goto).not.toHaveBeenCalled();
  });

  test("ページが閉じていたら遷移エラーでも再試行しない", async () => {
    const failure = new Error("Execution context was destroyed");
    const { page, evaluate, goto } = mockPage(async () => {
      throw failure;
    }, true);
    await expect(getRefreshStatus(page)).rejects.toBe(failure);
    expect(evaluate).toHaveBeenCalledOnce();
    expect(goto).not.toHaveBeenCalled();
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
