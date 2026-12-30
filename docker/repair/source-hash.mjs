import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Git の管理領域をイメージに含めず、稼働するコードを照合する。
const hash = createHash("sha256");
function visit(path) {
  for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) visit(child);
    else if (entry.isFile())
      hash.update(child).update("\0").update(readFileSync(child)).update("\0");
  }
}
for (const path of [
  "apps/crawler/src",
  "packages/db/src",
  "packages/analytics/src",
  "packages/meta/src",
  "packages/date-utils/src",
]) {
  visit(path);
}
hash.update(readFileSync("pnpm-lock.yaml"));
console.log(hash.digest("hex"));
