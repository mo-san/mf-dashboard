import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { formatJstDateTimeForDisplay } from "@mf-dashboard/date-utils";
import { log } from "./logger.js";

const DATA_DIR = path.resolve(import.meta.dirname, "../../../data");
const REQUEST_TIMEOUT = 10_000;
const MESSAGE_LIMIT = 200;

interface FailureHistory {
  consecutive: number;
  lastSuccessAt: string | null;
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function readHistory(dataDir: string): Promise<FailureHistory> {
  const value = (await readJson(
    path.join(dataDir, "failure-history.json"),
  )) as Partial<FailureHistory> | null;
  return { consecutive: value?.consecutive ?? 0, lastSuccessAt: value?.lastSuccessAt ?? null };
}

async function writeHistory(dataDir: string, history: FailureHistory): Promise<void> {
  const file = path.join(dataDir, "failure-history.json");
  await mkdir(dataDir, { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(history));
  await rename(`${file}.tmp`, file);
}

/** 実行状態の記録から、失敗した段階 (家計簿の履歴なら月も) を読む。 */
async function failedStep(dataDir: string): Promise<string> {
  const state = (await readJson(path.join(dataDir, "crawler-run-state.json"))) as {
    timeline?: { status?: string; step?: string; metadata?: { month?: string } | null }[];
  } | null;
  const item = state?.timeline?.find(({ status }) => status === "failed");
  return [item?.step ?? "不明", item?.metadata?.month].filter(Boolean).join(" ");
}

export async function recordRunSuccess(dataDir = DATA_DIR): Promise<void> {
  await writeHistory(dataDir, { consecutive: 0, lastSuccessAt: formatJstDateTimeForDisplay() });
}

/**
 * 更新の失敗を ntfy に送る。受け手は外部の AI に見立てを書かせるので、
 * エラーの 1 行目、段階、成功した時刻、連続回数だけを送る。長い数字は伏せる。
 */
export async function sendNtfyErrorNotification(err: Error, dataDir = DATA_DIR): Promise<void> {
  const url = process.env.MF_NTFY_URL;
  if (!url) return;
  if (process.env.DRY_RUN === "true") {
    log("DRY_RUN mode: skipping ntfy notification");
    return;
  }

  const history = await readHistory(dataDir);
  const consecutive = history.consecutive + 1;
  await writeHistory(dataDir, { ...history, consecutive });

  const message = err.message
    .split("\n")[0]
    .replace(/\d{4,}/g, "(数字)")
    .slice(0, MESSAGE_LIMIT);
  const response = await fetch(url, {
    method: "POST",
    body: [
      `mf-dashboard の更新に失敗: ${message}`,
      `段階: ${await failedStep(dataDir)}`,
      `続けて失敗した回数: ${consecutive}`,
      `最後に成功した時刻: ${history.lastSuccessAt ?? "記録なし"}`,
    ].join("\n"),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  });
  if (!response.ok) throw new Error(`ntfy returned ${response.status}`);
}
