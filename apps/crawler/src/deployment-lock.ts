import { spawn } from "node:child_process";

/** デプロイ完了まで待ち、更新処理の間はコンテナの再作成を防ぐ。 */
export async function acquireDeploymentLock(): Promise<() => Promise<void>> {
  const lockPath = process.env.MF_DEPLOY_LOCK;
  if (!lockPath) return async () => {};

  const child = spawn("flock", ["--shared", lockPath, "sh", "-c", "printf ready; cat >/dev/null"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`Deployment lock exited: ${code}`)));
    child.stdout.once("data", () => resolve());
  });
  return async () => {
    child.stdin.end();
    await exited;
  };
}
