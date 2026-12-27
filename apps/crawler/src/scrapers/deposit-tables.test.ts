import { mfUrls } from "@mf-dashboard/meta/urls";
import type { Page } from "playwright";
import { describe, expect, test, vi } from "vitest";
import { matchDeposits, readDeposits } from "./deposit-tables.js";

const row = {
  name: "Asset A",
  balance: "1,234円",
  institution: "Bank A",
  href: "",
  complete: true,
};
const table = { heading: "預金・現金", rows: [row] };
const full = { tables: [table], otherAssets: false };
const empty = { tables: [], otherAssets: true };

describe("預金表の照合", () => {
  test("表や行の順序を問わず重複を保持する", () => {
    const other = { ...row, name: "Asset B" };
    const source = { tables: [table, { ...table, rows: [row, other, row] }], otherAssets: false };
    const current = { tables: [{ ...table, rows: [other, row, row] }, table], otherAssets: false };
    expect(matchDeposits(source, current).map((item) => item.depositSource)).toEqual([
      { table: 1, row: 1, link: "なし" },
      { table: 1, row: 2, link: "なし" },
      { table: 1, row: 3, link: "なし" },
      { table: 2, row: 1, link: "なし" },
    ]);
  });

  test("後続の表が未描画なら9行を確定しない", () => {
    const first = { ...table, rows: Array(9).fill(row) };
    const source = { tables: [first, { ...table, rows: [row, row] }], otherAssets: true };
    expect(() => matchDeposits(source, { ...source, tables: [first] })).toThrow("一致しない");
    expect(matchDeposits(source, source)).toHaveLength(11);
  });

  test.each([
    { name: "Asset B" },
    { institution: "Bank B" },
    { balance: "0" },
    { href: "/accounts/show/account-a" },
  ])("件数が同じでも内容が異なる場合は拒否する %o", (change) => {
    const current = { ...full, tables: [{ ...table, rows: [{ ...row, ...change }] }] };
    expect(() => matchDeposits(full, current)).toThrow("一致しない");
  });

  test.each([
    [{ name: "" }, "明細名が空"],
    [{ institution: "" }, "口座名が空"],
    [{ balance: "" }, "残高を読み取れない"],
    [{ balance: "不明" }, "残高を読み取れない"],
    [{ complete: false }, "必要なセルが不足"],
  ] as const)("欠けた行を除外しない %o", (change, reason) => {
    const current = { ...full, tables: [{ ...table, rows: [{ ...row, ...change }] }] };
    expect(() => matchDeposits(current, current)).toThrow(`預金表 1 行 1 (リンク なし) ${reason}`);
  });

  test("0円は欠損として扱わず、口座リンクの形式を保持する", () => {
    const current = {
      ...full,
      tables: [
        {
          ...table,
          rows: [
            { ...row, balance: "0円", href: "/accounts/show/account-a" },
            { ...row, href: "/accounts/show_manual/account-b" },
          ],
        },
      ],
    };
    expect(matchDeposits(current, current)).toMatchObject([
      { balance: 0, accountMfId: "account-a", depositSource: { link: "通常" } },
      { depositSource: { link: "手動" } },
    ]);
  });

  test("預金がないときは他の資産表を両方で確認する", () => {
    expect(matchDeposits(empty, empty)).toEqual([]);
    expect(() => matchDeposits(empty, { ...empty, otherAssets: false })).toThrow("有無");
    expect(() => matchDeposits(full, empty)).toThrow("一致しない");
  });
});

function pageWithSnapshots(...snapshots: (typeof full)[]) {
  const goto = vi
    .fn<() => Promise<{ ok: () => boolean; text: () => Promise<string> }>>()
    .mockResolvedValue({ ok: () => true, text: async () => "HTML" });
  const evaluate = vi.fn<() => Promise<typeof full>>();
  for (const snapshot of snapshots) evaluate.mockResolvedValueOnce(snapshot);
  const page = {
    goto,
    url: () => mfUrls.portfolio,
    locator: () => ({ first: () => ({ waitFor: vi.fn<() => Promise<void>>() }) }),
    evaluate,
    waitForTimeout: vi.fn<() => Promise<void>>(),
  } as unknown as Page;
  return { page, goto };
}

describe("預金表の再取得", () => {
  test("同じページで揃えば照合済みの行を返す", async () => {
    const { page, goto } = pageWithSnapshots(full, empty, full);
    expect(await readDeposits(page)).toHaveLength(1);
    expect(goto).toHaveBeenCalledTimes(1);
  });

  test.each([true, false])("再取得は1回まで (回復 %s)", async (recovered) => {
    const { page, goto } = pageWithSnapshots(full, empty, full, recovered ? full : empty);
    const clock = vi.spyOn(performance, "now").mockImplementation(() => 0);
    clock
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(10000)
      .mockReturnValueOnce(10000)
      .mockReturnValueOnce(20000);
    try {
      const result = await readDeposits(page).then(
        (items) => items.length,
        (error: Error) => error.message,
      );
      expect(result).toBe(recovered ? 1 : "預金表のHTMLと画面が一致しない");
      expect(goto).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });
});
