import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { recordRunSuccess, sendNtfyErrorNotification } from "./ntfy.js";

describe("ntfy への失敗の通知", () => {
  let dataDir: string;
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "ntfy-"));
    fetchMock.mockReset().mockResolvedValue(new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("MF_NTFY_URL", "http://ntfy.test/mf-dashboard");
    vi.stubEnv("DRY_RUN", "");
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(dataDir, { recursive: true, force: true });
  });

  const body = (call: number) => String(fetchMock.mock.calls[call][1]?.body);

  test("段階と連続回数を送り、成功すると回数を戻す", async () => {
    await writeFile(
      path.join(dataDir, "crawler-run-state.json"),
      JSON.stringify({
        timeline: [{ step: "cash_flow_history", status: "failed", metadata: { month: "2027-01" } }],
      }),
    );

    await sendNtfyErrorNotification(new Error("Broke 123456\nsecond line"), dataDir);
    await sendNtfyErrorNotification(new Error("Broke"), dataDir);
    await recordRunSuccess(dataDir);
    await sendNtfyErrorNotification(new Error("Broke"), dataDir);

    expect(body(0)).toContain("更新に失敗: Broke (数字)\n段階: cash_flow_history 2027-01");
    expect(body(0)).not.toContain("second line");
    expect(body(0)).toContain("最後に成功した時刻: 記録なし");
    expect(body(1)).toContain("続けて失敗した回数: 2");
    expect(body(2)).toContain("続けて失敗した回数: 1");
    expect(body(2)).not.toContain("記録なし");
  });

  test("送り先が無ければ何もしない", async () => {
    vi.stubEnv("MF_NTFY_URL", "");
    await sendNtfyErrorNotification(new Error("Broke"), dataDir);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
