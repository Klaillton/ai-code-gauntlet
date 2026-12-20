import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import process from "node:process";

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
  /** git status letter (A, M, D, T, ...), or `W` for a local, uncommitted file. */
  status: string;
  /** Mode in the base/old side; `000000` is a new path, `100644` a regular file. */
  oldMode: string;
  /** Mode in the head side; `120000` is a symlink, `000000` a deletion. */
  newMode: string;
  newSha: string;
};

/**
 * First executable named git (git.exe on Windows) found in the PATH entries, as an absolute path.
 * execFile of a bare "git" searches PATH on every call (Sonar typescript:S4036); resolving once
 * keeps every gate on the same binary. Falls back to the bare name when PATH has none.
 */
export function resolveGitExecutable(
  pathEnv: string,
  platform: string,
  exists: (candidate: string) => boolean = existsSync,
): string {
  const name = platform === "win32" ? "git.exe" : "git";
  for (const dir of pathEnv.split(delimiter)) {
    if (dir.length === 0) {
      continue;
    }
    const candidate = join(dir, name);
    if (exists(candidate)) {
      return candidate;
    }
  }
  return name;
}

let gitBinary: string | undefined;

export function gitExecutable(): string {
  gitBinary ??= resolveGitExecutable(process.env.PATH ?? "", process.platform);
  return gitBinary;
}

export function gitOutput(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync(gitExecutable(), args, {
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
      newSha: fields[3] ?? "",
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
