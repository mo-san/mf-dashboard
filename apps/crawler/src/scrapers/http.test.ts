import type { APIRequestContext, APIResponse } from "playwright";
import { describe, expect, test, vi } from "vitest";
import { getHttpBody } from "./http.js";

const url = "https://moneyforward.com/accounts";
function mockRequest(
  options: { status?: number; url?: string; contentType?: string; bodyError?: boolean } = {},
) {
  const dispose = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const body = vi.fn<() => Promise<Buffer>>().mockImplementation(async () => {
    if (options.bodyError) throw new Error("body failed");
    return Buffer.from("anonymous response");
  });
  const get = vi.fn<() => Promise<Partial<APIResponse>>>().mockResolvedValue({
    status: () => options.status ?? 200,
    url: () => options.url ?? url,
    headers: () => ({ "content-type": options.contentType ?? "text/html; charset=utf-8" }),
    body,
    dispose,
  });
  return { get, dispose, request: { get } as unknown as APIRequestContext };
}

describe("getHttpBody", () => {
  test("タイムアウトとリダイレクト禁止を明示して読み取り、応答を破棄する", async () => {
    const { request, get, dispose } = mockRequest();
    await expect(getHttpBody(request, url, "text/html")).resolves.toEqual(
      Buffer.from("anonymous response"),
    );
    expect(get).toHaveBeenCalledWith(url, { timeout: 60000, maxRedirects: 0 });
    expect(dispose).toHaveBeenCalledOnce();
  });
  test.each([
    { status: 302 },
    { status: 401 },
    { status: 403 },
    { status: 500 },
    { url: "https://moneyforward.com/sign_in" },
    { url: "https://id.moneyforward.com/" },
    { contentType: "text/html" },
  ])("異常応答をCSVとして受け入れない", async (options) => {
    const { request, dispose } = mockRequest({ contentType: "text/csv", ...options });
    await expect(getHttpBody(request, url, "text/csv")).rejects.toThrow("Money Forward HTTP");
    expect(dispose).toHaveBeenCalledOnce();
  });
  test("本文読み取りに失敗しても応答を破棄する", async () => {
    const { request, dispose } = mockRequest({ bodyError: true });
    await expect(getHttpBody(request, url, "text/html")).rejects.toThrow("body failed");
    expect(dispose).toHaveBeenCalledOnce();
  });
  test("通信例外のヘッダーやcookieを外へ出さない", async () => {
    const get = vi
      .fn<() => Promise<never>>()
      .mockRejectedValue(new Error("cookie: PRIVATE_COOKIE"));
    await expect(
      getHttpBody({ get } as unknown as APIRequestContext, url, "text/html"),
    ).rejects.toThrow(/^Money Forward HTTP request failed$/);
  });
});
