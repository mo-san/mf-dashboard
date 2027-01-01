import { normalizePortfolioCategories } from "@mf-dashboard/db/repository/save-scraped-data";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { sendDiscordNotification } from "./discord.js";
import {
  buildNotificationPayload,
  selectNotificationGroup,
  sendSuccessNotifications,
  sendFailureNotifications,
} from "./notification.js";
import type { GroupData } from "./scraper.js";
import { sendErrorNotification } from "./slack.js";

vi.mock("./discord.js", () => ({
  sendDiscordNotification: vi.fn<() => Promise<void>>(),
  sendDiscordErrorNotification: vi.fn<() => Promise<void>>(),
}));
vi.mock("./ntfy.js", () => ({
  recordRunSuccess: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  sendNtfyErrorNotification: vi.fn<() => Promise<void>>(),
}));
vi.mock("./slack.js", () => ({
  sendErrorNotification: vi.fn<() => Promise<void>>(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(sendDiscordNotification).mockResolvedValue(undefined);
});

function makeGroupData(id: string, name: string): GroupData {
  return {
    group: { id, name, isCurrent: false },
    registeredAccounts: {
      accounts: [
        {
          mfId: `${id}-account-a`,
          name: "Account A",
          type: "自動連携",
          status: "ok",
          lastUpdated: "2026-07-15",
          url: "/accounts/show/account-a",
          totalAssets: 1000,
        },
        {
          mfId: `${id}-account-b`,
          name: "Account B",
          type: "自動連携",
          status: "updating",
          lastUpdated: "2026-07-15",
          url: "/accounts/show/account-b",
          totalAssets: 2000,
        },
        {
          mfId: `${id}-account-c`,
          name: "Account C",
          type: "自動連携",
          status: "error",
          lastUpdated: "2026-07-15",
          url: "/accounts/show/account-c",
          totalAssets: 3000,
          errorMessage: "Connection failed",
        },
      ],
    },
    assetHistory: { points: [] },
    spendingTargets: { categories: [] },
    summary: {
      totalAssets: "6,000",
      dailyChange: "+100",
      dailyChangePercent: "+1.7%",
      monthlyChange: "+500",
      monthlyChangePercent: "+8.3%",
    },
    items: [
      {
        name: "合計",
        balance: "6,000",
        previousBalance: "5,900",
        change: "+100",
      },
    ],
  };
}

describe("selectNotificationGroup", () => {
  test("default groupに一致するデータを選ぶ", () => {
    const groupA = makeGroupData("group-a", "Group A");
    const groupB = makeGroupData("group-b", "Group B");

    expect(selectNotificationGroup([groupA, groupB], groupB.group)).toBe(groupB);
  });

  test("default groupがない場合は先頭データを選ぶ", () => {
    const groupA = makeGroupData("group-a", "Group A");
    const groupB = makeGroupData("group-b", "Group B");

    expect(selectNotificationGroup([groupA, groupB], null)).toBe(groupA);
  });
});

describe("buildNotificationPayload", () => {
  test("通知用payloadにgroup dataとaccount issueを反映する", () => {
    const groupData = makeGroupData("group-a", "Group A");
    const payload = buildNotificationPayload(groupData, new Date("2026-07-15T09:00:00.000Z"));

    expect(payload.summary).toBe(groupData.summary);
    expect(payload.items).toBe(groupData.items);
    expect(payload.groupName).toBe("Group A");
    expect(payload.updatedAt).toContain("2026");
    expect(payload.accountIssues).toEqual([
      {
        name: "Account B",
        status: "updating",
        errorMessage: undefined,
      },
      {
        name: "Account C",
        status: "error",
        errorMessage: "Connection failed",
      },
    ]);
  });
});

describe("sendSuccessNotifications", () => {
  test("更新レポートを Slack へ送らない", async () => {
    await sendSuccessNotifications([makeGroupData("group-a", "Group A")], null);

    expect(sendDiscordNotification).toHaveBeenCalledTimes(1);
    expect(sendErrorNotification).not.toHaveBeenCalled();
  });

  test("通知 channel の失敗を caller に返す", async () => {
    const failure = new Error("notification unavailable");
    vi.mocked(sendDiscordNotification).mockRejectedValue(failure);

    await expect(
      sendSuccessNotifications([makeGroupData("group-a", "Group A")], null),
    ).rejects.toBe(failure);
    expect(sendDiscordNotification).toHaveBeenCalledTimes(1);
  });
});

test("預金の照合失敗を個人情報なしでSlackに渡す", async () => {
  const portfolio = {
    totalAssets: 123456,
    items: [
      {
        type: "預金・現金",
        name: "Asset A",
        institution: "Bank A",
        accountMfId: "account-a",
        balance: 123456,
        depositSource: { table: 1, row: 2, link: "通常" as const },
      },
    ],
  };
  const failure = expectError(() => normalizePortfolioCategories(portfolio, { accounts: [] }));
  await sendFailureNotifications(failure);
  expect(sendErrorNotification).toHaveBeenCalledWith(failure);
  expect(failure.message).toBe(
    "Cannot classify a deposit: 預金表 1 行 2 (リンク 通常) 登録一覧に口座IDなし",
  );
});

function expectError(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("Expected an error");
}
