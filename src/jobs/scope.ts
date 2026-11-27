// What a delegated worker may touch: file tools only, inside its own folder, writing only under outputs/.
import fs from "node:fs";
import path from "node:path";

export const WORKER_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep"];

export interface ScopeDecision {
  allow: boolean;
  write: boolean;
  target: string;
  reason: string;
}

/** Resolves symlinks and junctions on the part of the path that already exists. */
function realish(target: string): string {
  let existing = target;
  const rest: string[] = [];
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  const base = fs.existsSync(existing) ? fs.realpathSync.native(existing) : existing;
  return path.join(base, ...rest);
}

export function isInside(root: string, target: string): boolean {
  const relative = path.relative(realish(root), realish(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function checkToolScope(tool: string, input: Record<string, unknown>, workspace: string): ScopeDecision {
  const write = tool === "Write" || tool === "Edit";
  const deny = (reason: string, target = ""): ScopeDecision => ({ allow: false, write, target, reason });
  if (!WORKER_TOOLS.includes(tool)) return deny(`The tool ${tool} is not available to this job.`);

  for (const key of ["pattern", "glob"]) {
    // Grep's "pattern" is a regular expression, not a path.
    if (tool === "Grep" && key === "pattern") continue;
    const value = input[key];
    if (typeof value === "string" && (path.isAbsolute(value) || value.split(/[\\/{},]/).includes(".."))) {
      return deny("Search patterns must stay inside the job folder.", value);
    }
  }
  const raw = tool === "Glob" || tool === "Grep" ? (input.path ?? ".") : input.file_path;
  if (typeof raw !== "string" || !raw) return deny("No file path was given.");
  if (/^[\\/]{2}/.test(raw) || raw.indexOf(":", 2) !== -1) return deny("Network, device and stream paths are not allowed.", raw);
  const target = path.resolve(workspace, raw);
  if (!isInside(workspace, target)) return deny("That path is outside the job folder.", target);
  if (write && !isInside(path.join(workspace, "outputs"), target)) return deny("Files may only be written under outputs/.", target);
  return { allow: true, write, target, reason: "Inside the job folder." };
}
