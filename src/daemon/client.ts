// Used by the CLI and the terminal UI to start, stop and talk to the daemon.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDirs, paths } from "../paths.ts";
import { redactSecrets } from "../redact.ts";
import type { DaemonSignal } from "../types.ts";

interface DaemonInfo {
  pid: number;
  port: number;
  token: string;
  startedAt: string;
}

export function daemonInfo(): DaemonInfo | null {
  try {
    return JSON.parse(fs.readFileSync(paths.daemonInfo(), "utf8")) as DaemonInfo;
  } catch {
    return null;
  }
}

export async function api<T = any>(method: "GET" | "POST" | "DELETE", route: string, body?: unknown, timeoutMs = 300_000): Promise<T> {
  const info = daemonInfo();
  if (!info) throw new Error("The daemon is not running. Start it with: marlow daemon start");
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${info.port}${route}`, {
      method,
      headers: { Authorization: `Bearer ${info.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error("Could not reach the daemon. Check it with: marlow daemon status");
  }
  const data = (await response.json().catch(() => null)) as any;
  if (!response.ok) throw new Error(data?.error ?? `Daemon error ${response.status}`);
  return data as T;
}

/** Streams daemon signals until the connection ends or the signal is aborted. */
export async function stream(onSignal: (signal: DaemonSignal) => void, abort: AbortSignal): Promise<void> {
  const info = daemonInfo();
  if (!info) throw new Error("The daemon is not running.");
  const response = await fetch(`http://127.0.0.1:${info.port}/events`, { headers: { Authorization: `Bearer ${info.token}` }, signal: abort });
  if (!response.ok || !response.body) throw new Error("Could not subscribe to the daemon.");
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let end: number;
    while ((end = buffer.indexOf("\n\n")) !== -1) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (line.startsWith("data: ")) onSignal(JSON.parse(line.slice(6)) as DaemonSignal);
    }
  }
}

export async function runningStatus(): Promise<any | null> {
  if (!daemonInfo()) return null;
  try {
    return await api("GET", "/status", undefined, 3000);
  } catch {
    return null;
  }
}

export async function startDaemonProcess(): Promise<string> {
  const existing = await runningStatus();
  if (existing) return `Daemon already running (pid ${existing.pid}).`;
  ensureDirs();
  fs.rmSync(paths.daemonInfo(), { force: true });
  const output = path.join(paths.logs(), "daemon.out");
  const out = fs.openSync(output, "w");
  const child = spawn(process.execPath, [fileURLToPath(new URL("./main.ts", import.meta.url))], {
    detached: true,
    stdio: ["ignore", out, out],
    windowsHide: true,
    env: process.env,
  });
  let exited = false;
  child.on("exit", () => (exited = true));
  child.unref();
  fs.closeSync(out);
  for (let i = 0; i < 100 && !exited; i++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const status = await runningStatus();
    if (status) return `Daemon started (pid ${status.pid}, ${status.simulation ? "simulation" : "LIVE"} mode).`;
  }
  const detail = redactSecrets(fs.readFileSync(output, "utf8")).trim().split("\n").slice(-8).join("\n");
  throw new Error(`The daemon did not start.\n${detail || "See the logs folder."}`);
}

export async function stopDaemonProcess(): Promise<string> {
  const status = await runningStatus();
  if (!status) {
    // Never kill a process by a remembered id: it may belong to something else by now.
    fs.rmSync(paths.daemonInfo(), { force: true });
    return "Daemon is not running.";
  }
  await api("POST", "/shutdown", {});
  for (let i = 0; i < 50; i++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (!daemonInfo()) return "Daemon stopped.";
  }
  throw new Error(`The daemon did not stop in time (pid ${status.pid}).`);
}
