import type { KnipConfig } from "knip";

const config: KnipConfig = {
  ignoreBinaries: ["flock", "ps"],
  ignoreDependencies: ["lefthook"],
  workspaces: {
    ".": { entry: ["docker/repair/source-hash.mjs", "docker/repair/e2e/crawler.mjs"] },
    "apps/crawler": {
      ignore: ["src/hooks/helpers.ts"],
    },
    "apps/web": {
      entry: ["e2e/mock-crawler-server.ts"],
    },
    "packages/db": {
      entry: ["src/migrate.ts"],
    },
  },
};

export default config;
