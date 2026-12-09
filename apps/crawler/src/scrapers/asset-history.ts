import type { AssetHistory } from "@mf-dashboard/db/types";
import { mfUrls } from "@mf-dashboard/meta/urls";
import { load } from "cheerio";
import type { Page } from "playwright";
import { debug } from "../logger.js";
import { parseAssetHistoryCsv, validateHistoryCoverage } from "./asset-history-csv.js";
import { getHttpBody } from "./http.js";

export async function getAssetHistory(page: Page): Promise<AssetHistory> {
  debug("Getting asset history via HTTP and CSV...");
  const html = await getHttpBody(page.request, mfUrls.assetHistory, "text/html");
  const $ = load(html.toString("utf8"));
  const table = $("table.table-bordered");
  const headers = table
    .find("thead th")
    .toArray()
    .map((cell) => $(cell).text().trim());
  if (table.length !== 1 || headers.length < 4 || headers[0] !== "日付" || headers[1] !== "合計") {
    throw new Error("Asset history table missing or unexpected");
  }
  const dates = table
    .find("tbody tr")
    .toArray()
    .map((row) => $(row).find("th").first().text());
  const categories = headers.slice(2, -1);
  const csvEndpoint = new URL(mfUrls.assetHistoryCsv);
  // Use the advertised download link for the selected browser group.
  const links = $('a[href*="/bs/history/csv"]')
    .toArray()
    .map((link) => $(link).attr("href")!)
    .map((href) => new URL(href, mfUrls.assetHistory))
    .filter((url) => url.origin === csvEndpoint.origin && url.pathname === csvEndpoint.pathname);
  if (links.length !== 1) throw new Error("Asset history CSV download link missing or ambiguous");
  const body = await getHttpBody(page.request, links[0].href, "text/csv");
  let csv: string;
  try {
    // The service advertises UTF-8 but currently exports Windows-31J (CP932).
    csv = new TextDecoder("shift_jis", { fatal: true }).decode(body);
  } catch {
    throw new Error("Invalid asset history CSV encoding");
  }
  const history = parseAssetHistoryCsv(csv);
  validateHistoryCoverage(history, dates, categories);
  return history;
}
