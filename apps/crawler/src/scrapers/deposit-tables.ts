import type { PortfolioItem } from "@mf-dashboard/db/types";
import { mfUrls } from "@mf-dashboard/meta/urls";
import type { Page } from "playwright";
import { parseJapaneseNumber } from "../parsers.js";
import { extractAccountMfIdFromDetailUrl } from "./account-detail.js";

class DepositReadError extends Error {}

const DEPOSIT_TABLE_CATEGORIES = new Set(["預金・現金", "暗号資産", "電子マネー・プリペイド"]);

export function resolveDepositTableCategory(titleText: string): string {
  const category = titleText.trim();
  return DEPOSIT_TABLE_CATEGORIES.has(category) ? category : "預金・現金";
}

export function parseDepositPortfolioItem(
  category: string,
  nameText: string,
  institution: string,
  balanceText: string,
  accountMfId?: string | null,
): PortfolioItem | null {
  const name = nameText.trim();
  if (!name) return null;

  return {
    name,
    type: category,
    institution,
    balance: parseJapaneseNumber(balanceText.replaceAll("￥", "¥")),
    ...(accountMfId ? { accountMfId } : {}),
  };
}

// ブラウザ側で実行する。HTMLと現在のDOMに同じ抽出規則を適用する。
function snapshot(html?: string) {
  const root = html === undefined ? document : new DOMParser().parseFromString(html, "text/html");
  const tables = Array.from(root.querySelectorAll("table.table-depo"), (table) => {
    let previous = table.previousElementSibling;
    let heading = "";
    while (previous) {
      const title = previous.matches("h1") ? previous : previous.querySelector("h1.heading-normal");
      if (title) {
        heading = title.textContent?.trim() ?? "";
        break;
      }
      previous = previous.previousElementSibling;
    }
    const rows = Array.from(table.querySelectorAll("tbody tr"), (row) => {
      const cells = row.querySelectorAll("td");
      const link = cells[2]?.querySelector("a");
      return {
        name: cells[0]?.textContent?.trim() ?? "",
        balance: cells[1]?.textContent?.trim() ?? "",
        institution: (link ?? cells[2])?.textContent?.trim() ?? "",
        href: link?.getAttribute("href") ?? "",
        complete: cells.length >= 3,
      };
    });
    return { heading, rows };
  });
  const otherAssets = ["table-eq", "table-mf", "table-pns"].some((type) =>
    Array.from(root.querySelectorAll(`table.${type} tbody tr`)).some((row) => {
      const cells = row.querySelectorAll("td");
      const nameIndex = type === "table-eq" ? 1 : 0;
      return (
        cells.length >= 3 && cells[nameIndex]?.textContent?.trim() && cells[2]?.textContent?.trim()
      );
    }),
  );
  return { tables, otherAssets };
}

type Snapshot = ReturnType<typeof snapshot>;
type DepositRow = Snapshot["tables"][number]["rows"][number];

function readLink(href: string): {
  link: NonNullable<PortfolioItem["depositSource"]>["link"];
  id: string | null;
} {
  if (!href) return { link: "なし", id: null };
  const id = extractAccountMfIdFromDetailUrl(href, "show");
  if (id) return { link: "通常", id };
  return {
    link: extractAccountMfIdFromDetailUrl(href, "show_manual") ? "手動" : "その他",
    id: null,
  };
}

function validateRow(row: DepositRow) {
  if (!row.complete) return "必要なセルが不足";
  if (!row.name.trim()) return "明細名が空";
  if (!row.institution) return "口座名が空";
  const amount = row.balance.replace(/[¥￥円\s]/g, "");
  if (
    !/^[+\-−▲]?(?:\d+(?:\.\d+)?億)?(?:\d+(?:\.\d+)?万)?(?:\d+|\d{1,3}(?:,\d{3})+)?$/.test(amount) ||
    !/\d/.test(amount)
  ) {
    return "残高を読み取れない";
  }
  return null;
}

// 同じ明細の重複を保持しつつ、表内の並び替えを許容する。
function tableKeys({ tables }: Snapshot) {
  return tables
    .map(({ heading, rows }) =>
      JSON.stringify([heading, rows.map((row) => JSON.stringify(row)).sort()]),
    )
    .sort();
}

export function matchDeposits(source: Snapshot, current: Snapshot): PortfolioItem[] {
  if (
    !source.tables.length &&
    !current.tables.length &&
    !(source.otherAssets && current.otherAssets)
  ) {
    throw new DepositReadError("預金表の有無を確認できない");
  }
  const items: PortfolioItem[] = [];
  for (const [index, table] of current.tables.entries()) {
    if (!table.rows.length) throw new DepositReadError(`預金表 ${index + 1} に明細がない`);
    for (const [position, row] of table.rows.entries()) {
      const { link, id } = readLink(row.href);
      const depositSource = { table: index + 1, row: position + 1, link };
      const reason = validateRow(row);
      if (reason) {
        throw new DepositReadError(
          `預金表 ${index + 1} 行 ${position + 1} (リンク ${link}) ${reason}`,
        );
      }
      const item = parseDepositPortfolioItem(
        resolveDepositTableCategory(table.heading),
        row.name,
        row.institution,
        row.balance,
        id,
      );
      if (!item) throw new DepositReadError("預金明細の名前が空");
      items.push({ ...item, depositSource });
    }
  }
  if (JSON.stringify(tableKeys(source)) !== JSON.stringify(tableKeys(current))) {
    throw new DepositReadError("預金表のHTMLと画面が一致しない");
  }
  return items;
}

async function readPage(page: Page): Promise<PortfolioItem[]> {
  const response = await page.goto(mfUrls.portfolio, { waitUntil: "domcontentloaded" });
  if (!response?.ok() || page.url() !== mfUrls.portfolio) {
    throw new DepositReadError("資産明細画面を取得できない");
  }
  const deadline = performance.now() + 10000;
  await page.locator("h1.heading-normal").first().waitFor({ state: "visible", timeout: 10000 });
  const source = await page.evaluate(snapshot, await response.text());
  while (true) {
    const current = await page.evaluate(snapshot, undefined);
    try {
      return matchDeposits(source, current);
    } catch (error) {
      const remaining = deadline - performance.now();
      if (!(error instanceof DepositReadError) || remaining <= 0) throw error;
      await page.waitForTimeout(Math.min(200, remaining));
    }
  }
}

export async function readDeposits(page: Page): Promise<PortfolioItem[]> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await readPage(page);
    } catch (error) {
      if (attempt === 1) {
        if (error instanceof DepositReadError) throw error;
        // Playwrightの例外にはURLや画面の内容が含まれうる。
        throw new DepositReadError("資産明細画面の読み取りに失敗");
      }
    }
  }
  throw new DepositReadError("預金表の取得に失敗");
}
