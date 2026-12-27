import path from "node:path";
import { writeAtomicJson, type CrawlerRunStateSnapshot } from "./crawler-run-state.js";

export interface IncidentFacts {
  registered?: number;
  portfolio?: number;
  allAccounts?: number;
  categories?: number;
  buttonWaitMs?: number;
  deposit?: { table: number; row: number; link: string; reason: string };
}

export async function writeIncident(
  statePath: string,
  state: Extract<CrawlerRunStateSnapshot, { runStatus: "failed" }>,
  facts: IncidentFacts,
): Promise<void> {
  const revision = process.env.MF_DASHBOARD_REVISION;
  if (!/^[a-zA-Z0-9-]+$/.test(state.runId)) throw new Error("Invalid run ID");
  const firstFailure = state.timeline.find((item) => item.status === "failed");
  // 進捗のmetadataや例外の原文には口座名が含まれるため、必要な値だけを取り出す。
  await writeAtomicJson(path.join(path.dirname(statePath), "incidents", state.runId + ".json"), {
    version: 1,
    runId: state.runId,
    source: ["manual", "scheduled", "cli"].includes(state.source) ? state.source : "other",
    revision: revision && /^[0-9a-f]{40}$/.test(revision) ? revision : null,
    finishedAt: state.finishedAt,
    step: firstFailure?.step ?? "setup",
    reason: firstFailure?.reason?.code ?? state.reason.code,
    facts,
  });
}
