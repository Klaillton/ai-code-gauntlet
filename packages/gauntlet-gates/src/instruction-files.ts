/**
 * Agent instruction files — protected like policy (phase 3, extension of `policy-base`).
 *
 * Design: Gate (Gauntlet room, 2026-12-07), within the principle Challenge closed on 2026-11-05.
 * 1. Protected paths, any depth, case-insensitive: `**\/AGENTS.md`, `**\/CLAUDE.md`,
 *    `**\/GEMINI.md`, `.github/copilot-instructions.md`, `.github/instructions/**`,
 *    `**\/*.instructions.md`, `.cursor/**`, `.cursorrules`, `.claude/**`, `.windsurfrules`,
 *    `.clinerules` (file) and `.clinerules/**`, `.continue/**`, `.roo/**`, `.aider*`
 *    (e.g. `.aider.conf.yml`, `.aiderignore`), `**\/CONVENTIONS.md`, `.junie/**`,
 *    `.agent/skills/**`.
 * 2. Grant: the same `policy-change-approved` label + OWNER approve on the exact head SHA
 *    (app-identity-2). No new label.
 * 3. Same enforcer as `policy-base`; the list lives in this file, which the base-run job loads from
 *    the BASE checkout. A PR cannot change it (head is read as data) and has no config key for it.
 * 4. Rename = delete + add (either side listed needs the grant). Delete needs the grant. A new or
 *    changed symlink that resolves to a protected path, or a protected path that becomes a symlink,
 *    is a hard FAIL that no grant lifts.
 * 5. No exception for the kit's own or the templates' AGENTS.md.
 */
import { posix } from "node:path";

/** Human-readable list, shown in findings and docs. Keep in sync with `isInstructionPath`. */
export const INSTRUCTION_PATH_PATTERNS: readonly string[] = [
  "**/AGENTS.md",
  "**/CLAUDE.md",
  "**/GEMINI.md",
  ".github/copilot-instructions.md",
  ".github/instructions/**",
  "**/*.instructions.md",
  ".cursor/**",
  ".cursorrules",
  ".claude/**",
  ".windsurfrules",
  ".clinerules",
  ".clinerules/**",
  ".continue/**",
  ".roo/**",
  ".aider*",
  "**/CONVENTIONS.md",
  ".junie/**",
  ".agent/skills/**",
];

const INSTRUCTION_NAMES = new Set([
  "agents.md",
  "claude.md",
  "gemini.md",
  ".cursorrules",
  ".windsurfrules",
  ".clinerules",
  "conventions.md",
]);
const INSTRUCTION_DIRS = new Set([
  ".cursor",
  ".claude",
  ".clinerules",
  ".continue",
  ".roo",
  ".junie",
]);

function segmentsOf(path: string): string[] {
  return path
    .replaceAll("\\", "/")
    .toLowerCase()
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
}

/** Repo-relative path on the protected list (any depth, case-insensitive). */
export function isInstructionPath(repoRel: string): boolean {
  const segments = segmentsOf(repoRel);
  const name = segments.at(-1);
  if (name === undefined) {
    return false;
  }
  if (
    INSTRUCTION_NAMES.has(name) ||
    name.endsWith(".instructions.md") ||
    segments.some((segment) => segment.startsWith(".aider"))
  ) {
    return true;
  }
  const dirs = segments.slice(0, -1);
  if (dirs.some((dir) => INSTRUCTION_DIRS.has(dir))) {
    return true;
  }
  // `.agent/skills/**` only (not the rest of `.agent/**`).
  if (dirs.some((dir, index) => dir === ".agent" && dirs[index + 1] === "skills")) {
    return true;
  }
  return dirs.some(
    (dir, index) =>
      dir === ".github" &&
      (dirs[index + 1] === "instructions" ||
        (index === dirs.length - 1 && name === "copilot-instructions.md")),
  );
}

/** A directory whose contents are (all) protected: `.cursor`, `.claude`, `.clinerules`, `.continue`, `.roo`, `.junie`, `.agent/skills`, `.github/instructions`. */
export function isInstructionDir(dirRel: string): boolean {
  return isInstructionPath(`${dirRel}/x`);
}

export type ChangedEntry = {
  path: string;
  /** git status letter (A, M, D, T, ...), or `W` for a local, uncommitted file. */
  status: string;
  /** Mode in the base/old side; `000000` is a new path, `100644` a regular file. */
  oldMode: string;
  /** Mode in the head side; `120000` is a symlink, `000000` a deletion. */
  newMode: string;
  newSha: string;
  /** Symlink target already known (local uncommitted files); otherwise read from `newSha`. */
  target?: string;
};

/** Parse `git diff --raw -z --no-renames --no-abbrev` (no path quoting, renames split in two). */
export function parseRawDiffZ(out: string): ChangedEntry[] {
  const tokens = out.split("\0");
  const entries: ChangedEntry[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const meta = tokens[index];
    if (!meta?.startsWith(":")) {
      continue;
    }
    const fields = meta.slice(1).split(" ");
    const path = tokens[index + 1];
    index += 1;
    if (path === undefined || path.length === 0 || fields.length < 5) {
      continue;
    }
    entries.push({
      path,
      status: (fields[4] ?? "").charAt(0),
      oldMode: fields[0] ?? "",
      newMode: fields[1] ?? "",
      newSha: fields[3] ?? "",
    });
  }
  return entries;
}

export type TreeEntry = { mode: string; type: string; sha: string };

export type SymlinkDeps = {
  /** Entry at `path` in the head tree (no symlink following). */
  lookup: (path: string) => TreeEntry | undefined;
  /** Blob content (a symlink's target). */
  readBlob: (sha: string) => string | undefined;
  /** Every file path under `dir` ("" = repo root) in the head tree, repo-relative. */
  listTree: (dir: string) => string[] | undefined;
};

export const SYMLINK_MODE = "120000";
const MAX_HOPS = 8;

type Resolved =
  { kind: "blob" | "tree" | "missing"; path: string } | { kind: "unresolvable"; reason: string };

function normalizeRest(base: string[], rest: string[]): string[] {
  const out = [...base];
  for (const part of rest) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out;
}

/** realpath over the head tree: follows symlinks (also in the middle of the path) up to MAX_HOPS. */
function resolveInTree(symlinkPath: string, target: string, deps: SymlinkDeps): Resolved {
  if (target.startsWith("/")) {
    return { kind: "missing", path: target };
  }
  let resolved = posix
    .dirname(symlinkPath)
    .split("/")
    .filter((part) => part !== "" && part !== ".");
  let pending = target.split("/");
  let hops = 0;
  while (pending.length > 0) {
    const [part = "", ...rest] = pending;
    pending = rest;
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      resolved.pop();
      continue;
    }
    const candidate = [...resolved, part];
    const entry = deps.lookup(candidate.join("/"));
    if (entry === undefined) {
      return { kind: "missing", path: normalizeRest(candidate, rest).join("/") };
    }
    if (entry.mode !== SYMLINK_MODE) {
      resolved = candidate;
      continue;
    }
    hops += 1;
    if (hops > MAX_HOPS) {
      return { kind: "unresolvable", reason: `more than ${MAX_HOPS} symlink hops` };
    }
    const next = deps.readBlob(entry.sha);
    if (next === undefined) {
      return { kind: "unresolvable", reason: `cannot read symlink ${candidate.join("/")}` };
    }
    if (next.startsWith("/")) {
      return { kind: "missing", path: normalizeRest([next], rest).join("/") };
    }
    pending = [...next.split("/"), ...pending];
  }
  const finalPath = resolved.join("/");
  if (finalPath === "") {
    return { kind: "tree", path: "" };
  }
  const entry = deps.lookup(finalPath);
  if (entry === undefined) {
    return { kind: "missing", path: finalPath };
  }
  return { kind: entry.type === "tree" ? "tree" : "blob", path: finalPath };
}

function resolvedIsProtected(resolved: Resolved, deps: SymlinkDeps): string | undefined {
  if (resolved.kind === "unresolvable") {
    return `cannot resolve the target (${resolved.reason}; fail closed)`;
  }
  if (resolved.kind !== "tree") {
    return isInstructionPath(resolved.path) || isInstructionDir(resolved.path)
      ? `resolves to ${resolved.path}`
      : undefined;
  }
  if (isInstructionDir(resolved.path)) {
    return `resolves to the protected directory ${resolved.path || "."}`;
  }
  const listed = deps.listTree(resolved.path);
  if (listed === undefined) {
    return `cannot list ${resolved.path || "."} (fail closed)`;
  }
  const hit = listed.find((file) => isInstructionPath(file));
  return hit === undefined
    ? undefined
    : `resolves to the directory ${resolved.path || "."} that contains ${hit}`;
}

/**
 * Hard failures that no grant lifts: a protected path that is (or becomes) a symlink, and a new or
 * changed symlink anywhere whose resolved target is a protected path or contains one.
 */
export function symlinkViolations(entries: readonly ChangedEntry[], deps: SymlinkDeps): string[] {
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.newMode !== SYMLINK_MODE) {
      continue;
    }
    if (isInstructionPath(entry.path)) {
      const became =
        entry.oldMode !== SYMLINK_MODE && entry.oldMode !== "000000" && entry.oldMode.length > 0;
      out.push(
        became
          ? `${entry.path} became a symlink (${entry.oldMode} -> ${SYMLINK_MODE})`
          : `${entry.path} is a symlink at a protected instruction path`,
      );
      continue;
    }
    const target = entry.target ?? deps.readBlob(entry.newSha);
    if (target === undefined) {
      out.push(`${entry.path} is a symlink whose target cannot be read (fail closed)`);
      continue;
    }
    const why = resolvedIsProtected(resolveInTree(entry.path, target, deps), deps);
    if (why !== undefined) {
      out.push(`${entry.path} -> ${target}: ${why}`);
    }
  }
  return out;
}
