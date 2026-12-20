import { isAbsolute, join } from "node:path";
import { describe, expect, it } from "vitest";
import { gitExecutable, resolveGitExecutable } from "../../scripts/changed-files.js";

describe("resolveGitExecutable", () => {
  const dirs = ["/usr/local/bin", "/usr/bin"];
  const path = dirs.join(":");

  it("shouldReturnTheFirstAbsoluteMatchOnPath", () => {
    const hits = new Set([join("/usr/local/bin", "git"), join("/usr/bin", "git")]);
    expect(resolveGitExecutable(path, "linux", (c) => hits.has(c))).toBe(
      join("/usr/local/bin", "git"),
    );
  });

  it("shouldSkipPathEntriesWithoutGitAndEmptyEntries", () => {
    expect(resolveGitExecutable(":" + path, "linux", (c) => c === join("/usr/bin", "git"))).toBe(
      join("/usr/bin", "git"),
    );
  });

  it("shouldLookForGitExeOnWindows", () => {
    const asked: string[] = [];
    resolveGitExecutable("C:\\bin", "win32", (c) => {
      asked.push(c);
      return false;
    });
    expect(asked.every((c) => c.endsWith("git.exe"))).toBe(true);
  });

  it("shouldFallBackToTheBareNameWhenPathHasNoGit", () => {
    expect(resolveGitExecutable(path, "linux", () => false)).toBe("git");
    expect(resolveGitExecutable("", "win32", () => true)).toBe("git.exe");
  });

  it("shouldResolveAnAbsoluteBinaryOnThisMachine", () => {
    expect(isAbsolute(gitExecutable())).toBe(true);
  });
});
