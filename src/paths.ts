import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Everything the assistant stores lives under one directory so it is easy to inspect, export or delete. */
export function homeDir(): string {
  return path.resolve(process.env.MARLOW_HOME || path.join(os.homedir(), ".marlow"));
}

export const paths = {
  home: homeDir,
  config: () => path.join(homeDir(), "config.json"),
  env: () => path.join(homeDir(), ".env"),
  database: () => path.join(homeDir(), "marlow.sqlite"),
  daemonInfo: () => path.join(homeDir(), "daemon.json"),
  logs: () => path.join(homeDir(), "logs"),
  workspaces: () => path.join(homeDir(), "workspaces"),
  workerHome: () => path.join(homeDir(), "worker-home"),
  tmp: () => path.join(homeDir(), "tmp"),
};

export function ensureDirs(): void {
  for (const dir of [paths.home(), paths.logs(), paths.workspaces(), paths.tmp()]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}
