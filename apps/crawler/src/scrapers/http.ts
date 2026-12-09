import type { APIRequestContext } from "playwright";

/** Read with the browser context's cookie jar, without following login redirects. */
export async function getHttpBody(
  request: APIRequestContext,
  url: string,
  contentType: "text/html" | "text/csv",
): Promise<Buffer> {
  let response;
  try {
    response = await request.get(url, { timeout: 60000, maxRedirects: 0 });
  } catch {
    // Playwright's original error can contain request headers and cookie values.
    throw new Error("Money Forward HTTP request failed");
  }
  try {
    if (response.status() !== 200 || response.url() !== url) {
      throw new Error(`Money Forward HTTP response rejected (status ${response.status()})`);
    }
    const mediaType = response.headers()["content-type"]?.split(";")[0].trim().toLowerCase();
    if (mediaType !== contentType) {
      throw new Error("Money Forward HTTP content type rejected");
    }
    return await response.body();
  } finally {
    await response.dispose();
  }
}
