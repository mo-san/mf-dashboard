import { getDb, isDatabaseAvailable, schema } from "@mf-dashboard/db";
import { mfUrls } from "@mf-dashboard/meta/urls";
import { max } from "drizzle-orm";
import { chromium } from "playwright";
import { hasAuthState } from "./auth/state.js";
import { createBrowserContext } from "./browser/context.js";
import { removeInAppMessagesBeforeActions } from "./browser/in-app-message.js";
import type { CrawlerRunState } from "./crawler-run-lock.js";

export async function repairStatus(state: CrawlerRunState, revision: string | null) {
  const snapshot = "timeline" in state ? state : null;
  const latest = isDatabaseAvailable()
    ? await getDb()
        .select({ time: max(schema.dailySnapshots.updatedAt) })
        .from(schema.dailySnapshots)
        .get()
    : null;
  return {
    revision,
    running: state.running,
    runId: snapshot?.runId,
    runStatus: snapshot?.runStatus,
    startedAt: state.startedAt,
    latest: latest?.time,
    timeline: snapshot?.timeline?.map(({ step, status }) => ({ step, status })) ?? [],
  };
}

export async function probeRefreshButton(): Promise<boolean> {
  if (!hasAuthState()) return false;
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await createBrowserContext(browser, { useAuthState: true });
    await context.route("**/*", (route) => {
      const request = route.request();
      const allowed =
        request.method() === "GET" &&
        (request.isNavigationRequest()
          ? request.url() === mfUrls.home
          : ["script", "stylesheet"].includes(request.resourceType()));
      return allowed ? route.continue() : route.abort();
    });
    const page = await context.newPage();
    await removeInAppMessagesBeforeActions(page);
    await page.goto(mfUrls.home, { waitUntil: "domcontentloaded" });
    const button = page.locator('a:has-text("一括更新")').first();
    const start = performance.now();
    try {
      await button.click({ trial: true, timeout: 5000 });
      return false;
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "TimeoutError" || page.url() !== mfUrls.home)
        return false;
      const remaining = 30000 - (performance.now() - start);
      if (remaining <= 0) return false;
      await button.click({ trial: true, timeout: remaining });
      return performance.now() - start <= 30000;
    }
  } finally {
    await browser.close();
  }
}
