// Route the live browser to anonymous fixtures without changing the source or tests in Git.
import { listenCrawlerTriggerServer } from "../../../apps/crawler/src/server.ts";
import { mfUrls } from "../../../packages/meta/src/urls.ts";

const local = (url) => new URL(url, "http://127.0.0.1:8080").href;
const route = (url) => local(new URL(url).pathname);
for (const [key, value] of Object.entries(mfUrls)) {
  if (typeof value === "string") mfUrls[key] = route(value);
}
for (const [key, value] of Object.entries(mfUrls.auth)) mfUrls.auth[key] = route(value);
const accountDetail = mfUrls.accountDetail.bind(mfUrls);
mfUrls.accountDetail = (...args) => route(accountDetail(...args));

listenCrawlerTriggerServer(8767, "127.0.0.1");
