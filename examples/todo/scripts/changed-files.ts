import { execFileSync } from "node:child_process";

/**
 * Changed-file listing shared by the diff-based gates.
 *
 * `--no-renames`: with default rename detection `git diff --name-only` lists only the new
 * name, so moving a protected file (e.g. `features/a.feature` -> `docs/a.txt`) hid the
 * protected path from every gate. With `--no-renames` a rename is a delete plus an add and both
 * paths are listed. `-z` keeps paths unquoted (no octal escapes for non-ASCII names).
 */
export type RawDiffEntry = {
  path: string;
  /** git status letter: A, M, D, T, ... */
  status: string;
  oldMode: string;
  newMode: string;
};

export function gitOutput(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
}

/** Parse `git diff --raw -z --no-renames --no-abbrev` output. */
export function parseRawDiffZ(out: string): RawDiffEntry[] {
  const tokens = out.split("\0");
  const entries: RawDiffEntry[] = [];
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
    });
  }
  return entries;
}

/**
 * Repo-root-relative paths changed by `git diff <diffArgs>`, renames split into old + new.
 * `undefined` when git fails (not a repo, unknown ref); callers decide how to fail closed.
 */
export function changedPaths(cwd: string, diffArgs: string[]): string[] | undefined {
  const out = gitOutput(cwd, ["diff", "--raw", "-z", "--no-renames", "--no-abbrev", ...diffArgs]);
  if (out === undefined) {
    return undefined;
  }
  return parseRawDiffZ(out).map((entry) => entry.path);
}
