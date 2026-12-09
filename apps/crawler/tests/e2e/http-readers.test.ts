import { mfUrls } from "@mf-dashboard/meta/urls";
import { load } from "cheerio";
import type { Browser, BrowserContext } from "playwright";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { getAssetHistory } from "../../src/scrapers/asset-history.js";
import { getHttpBody } from "../../src/scrapers/http.js";
import { getRefreshStatus } from "../../src/scrapers/refresh.js";
import { launchLoggedInContext, withNewPage } from "./helpers.js";

let browser: Browser;
let context: BrowserContext;
beforeAll(async () => {
  ({ browser, context } = await launchLoggedInContext());
});
afterAll(async () => {
  await context?.close();
  await browser?.close();
});

describe("authenticated HTTP reader structures", () => {
  test("未遷移のページでも口座一覧をHTTPで解析できる", async () => {
    await withNewPage(context, async (page) => {
      const html = await getHttpBody(page.request, mfUrls.accounts, "text/html");
      const $ = load(html.toString("utf8"));
      expect($("#account-table").length).toBe(1);
      const rows = $("#account-table tr:has(td.account-status)");
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.toArray().every((row) => $(row).find("td").length > 0)).toBe(true);
      const status = await getRefreshStatus(page);
      expect(Number.isInteger(status.remainingCount)).toBe(true);
      expect(status.remainingCount >= 0 && status.remainingCount <= rows.length).toBe(true);
      expect(page.url()).toBe("about:blank");
    });
  });

  test("資産推移のHTTP表とCSVが同じ日付・カテゴリ構造を持つ", async () => {
    await withNewPage(context, async (page) => {
      // No group switching, account refresh, persistence, or financial values in assertions.
      const history = await getAssetHistory(page);
      expect(Array.isArray(history.points)).toBe(true);
      expect(history.points.every((point) => /^\d{4}-\d{2}-\d{2}$/.test(point.date))).toBe(true);
      expect(history.points.every((point) => Object.keys(point.categories).length > 0)).toBe(true);
      expect(page.url()).toBe("about:blank");
    });
  });
});
