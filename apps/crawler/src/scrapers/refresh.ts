import { setTimeout } from "node:timers/promises";
import type { RefreshResult } from "@mf-dashboard/db/types";
import { mfUrls } from "@mf-dashboard/meta/urls";
import { load } from "cheerio";
import type { Page } from "playwright";
import { debug, info, warn } from "../logger.js";
import { getHttpBody } from "./http.js";
import { gotoWithRetry } from "./navigation.js";

const DEFAULT_MAX_WAIT_MINUTES = 20;
const POLL_INTERVAL_MS = 30000; // 30 seconds
const NAVIGATION_TIMEOUT_MS = 60000;
const REFRESH_BUTTON_TIMEOUT_MS = 30000;

export class RefreshButtonTimeout extends Error {
  override name = "TimeoutError";
  readonly waitMs = REFRESH_BUTTON_TIMEOUT_MS;
}

interface NavigationOptions {
  retryDelayMs?: number;
}

export async function navigateToAccountsPage(
  page: Page,
  options: NavigationOptions = {},
): Promise<void> {
  await gotoWithRetry(page, mfUrls.accounts, {
    waitUntil: "domcontentloaded",
    timeout: NAVIGATION_TIMEOUT_MS,
    retryDelayMs: options.retryDelayMs,
  });
}

export async function getRefreshStatus(
  page: Page,
): Promise<{ incompleteAccounts: string[]; remainingCount: number }> {
  const body = await getHttpBody(page.request, mfUrls.accounts, "text/html");
  const $ = load(body.toString("utf8"));
  const table = $("#account-table");
  if (table.length !== 1) throw new Error("Account status table missing or ambiguous");
  const rows = table
    .find("tr:has(td.account-status)")
    .toArray()
    .map((row) => {
      const link = $(row).find("td.service a").first();
      return {
        name: link.length ? link.text() : $(row).find("td").first().text(),
        statuses: $(row)
          .find("td.account-status")
          .toArray()
          .map((cell) => $(cell).text()),
      };
    });
  return summarizeRefreshRows(rows);
}

export interface RefreshStatusRow {
  name: string | null;
  statuses: string[];
}

export function summarizeRefreshRows(rows: readonly RefreshStatusRow[]): {
  incompleteAccounts: string[];
  remainingCount: number;
} {
  const incompleteAccounts: string[] = [];
  let remainingCount = 0;

  for (const row of rows) {
    if (!row.statuses.some((status) => status.trim() === "更新中")) {
      continue;
    }

    remainingCount++;
    const accountName = row.name?.trim();
    if (accountName) {
      incompleteAccounts.push(accountName);
    }
  }

  return { incompleteAccounts, remainingCount };
}

interface RefreshWaitProgress {
  elapsedSeconds: number;
  incompleteAccounts: string[];
  maxWaitMinutes: number;
  nextCheckSeconds: number;
  remainingCount: number;
}

interface RefreshOptions {
  maxWaitMinutes?: number;
  pollIntervalMs?: number;
  onWaiting?: (progress: RefreshWaitProgress) => Promise<void> | void;
}

export function getMaxWaitMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const configuredValue = Number(env.MAX_WAIT_MINUTES);
  return Number.isFinite(configuredValue) && configuredValue > 0
    ? configuredValue
    : DEFAULT_MAX_WAIT_MINUTES;
}

export async function clickRefreshButton(
  page: Page,
  options: RefreshOptions = {},
): Promise<RefreshResult> {
  const maxWaitMinutes = options.maxWaitMinutes ?? getMaxWaitMinutes();
  const maxWaitTimeMs = maxWaitMinutes * 60 * 1000;
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  debug("Looking for refresh button...");

  // Navigate to home and click refresh button
  // Advertising requests can remain pending after the page is ready.
  // Let the button's actionability checks determine when refreshing can start.
  await page.goto(mfUrls.home, { waitUntil: "domcontentloaded" });

  const refreshButton = page.locator('a:has-text("一括更新")').first();
  // trial で操作可能かだけを確認する。クリック送信後の例外は自動修正の対象外。
  try {
    await refreshButton.click({ trial: true, timeout: REFRESH_BUTTON_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new RefreshButtonTimeout(
        `一括更新ボタンの操作前にタイムアウトしました (${REFRESH_BUTTON_TIMEOUT_MS}ms)`,
        {
          cause: error,
        },
      );
    }
    throw error;
  }
  await refreshButton.click({ timeout: REFRESH_BUTTON_TIMEOUT_MS });

  info("Refreshing accounts...");

  // Wait for refresh to start
  await page.waitForTimeout(3000);

  info("Waiting for all updates to complete via /accounts HTTP requests...");

  const startTime = Date.now();

  while (Date.now() - startTime < maxWaitTimeMs) {
    const { incompleteAccounts, remainingCount } = await getRefreshStatus(page);
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    info(`[${elapsed}s] 残り: ${remainingCount}`);

    await options.onWaiting?.({
      elapsedSeconds: elapsed,
      incompleteAccounts,
      maxWaitMinutes,
      nextCheckSeconds: Math.round(pollIntervalMs / 1000),
      remainingCount,
    });

    if (remainingCount === 0) {
      info("All updates completed!");
      return { completed: true, incompleteAccounts: [] };
    }

    await setTimeout(pollIntervalMs);
  }

  // Timeout: get list of accounts still updating
  const { incompleteAccounts, remainingCount } = await getRefreshStatus(page);

  warn(`Max wait time exceeded. ${incompleteAccounts.length} accounts still updating:`);
  for (const account of incompleteAccounts) {
    warn(`  - ${account}`);
  }

  return { completed: false, incompleteAccounts, remainingCount };
}
