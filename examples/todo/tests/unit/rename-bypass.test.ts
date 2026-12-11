import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { changedPaths } from "../../scripts/changed-files.js";
import { changedDomainRels } from "../../scripts/crap.js";
import { runDepsLock } from "../../scripts/deps-lock.js";
import { runHolesReview } from "../../scripts/holes-review.js";
import { listGitChangedRels } from "../../scripts/mutation.js";
import { runProtectSpecs } from "../../scripts/protect-specs.js";
import { runSpecCode } from "../../scripts/spec-code.js";
import { collectChangedFiles } from "../../scripts/spec-sync.js";

/**
 * Rename bypass: default rename detection made `git diff --name-only` list only the new path, so
 * moving a protected file to an unprotected path hid it from every diff-based gate.
 */
const temps: string[] = [];

afterEach(() => {
  delete process.env.GITHUB_EVENT_PATH;
  delete process.env.GITHUB_BASE_REF;
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    stdio: "ignore",
  });
}

/** Repo with one committed file per path; then `git mv from to` (staged rename, not committed). */
function repoWithRename(files: Record<string, string>, from: string, to: string): string {
  const dir = mkdtempSync(join(tmpdir(), "rename-bypass-"));
  temps.push(dir);
  git(dir, "init", "-q");
  for (const [rel, body] of Object.entries({ "gauntlet.config.json": "{}\n", ...files })) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  mkdirSync(dirname(join(dir, to)), { recursive: true });
  git(dir, "mv", from, to);
  return dir;
}

const BODY = "line one\nline two\nline three\nline four\nline five\n";

describe("changedPaths", () => {
  it("shouldListBothSidesOfARename", () => {
    const dir = repoWithRename({ "a/old.txt": BODY }, "a/old.txt", "b/new.txt");
    expect(changedPaths(dir, ["HEAD"])?.sort()).toEqual(["a/old.txt", "b/new.txt"]);
    expect(changedPaths(dir, ["--cached"])?.sort()).toEqual(["a/old.txt", "b/new.txt"]);
  });

  it("shouldKeepNonAsciiPathsUnquoted", () => {
    const dir = repoWithRename({ "ação.txt": BODY }, "ação.txt", "b.txt");
    expect(changedPaths(dir, ["HEAD"])?.sort()).toEqual(["ação.txt", "b.txt"]);
  });

  it("shouldReturnUndefinedOutsideGit", () => {
    const dir = mkdtempSync(join(tmpdir(), "rename-bypass-nogit-"));
    temps.push(dir);
    expect(changedPaths(dir, ["HEAD"])).toBeUndefined();
  });
});

describe("rename bypass per gate", () => {
  it("protect-specs fails when a spec is moved out of the protected globs", () => {
    const dir = repoWithRename(
      { "features/health.feature": "Feature: health\n  Scenario: ok\n" },
      "features/health.feature",
      "docs/x.txt",
    );
    const result = runProtectSpecs(dir);
    expect(result.ok).toBe(false);
    expect(result.findings.map((f) => f.message).join("\n")).toContain("features/health.feature");
  });

  it("deps-lock fails when a manifest is moved out of the protected paths", () => {
    const dir = repoWithRename({ "package.json": "{}\n" }, "package.json", "docs/pkg.txt");
    const result = runDepsLock(dir);
    expect(result.ok).toBe(false);
    expect(result.findings.map((f) => f.message).join("\n")).toContain("package.json");
  });

  it("holes-review fails when an implementation file is moved out of src/**", () => {
    const dir = repoWithRename({ "src/a.ts": "export const a = 1;\n" }, "src/a.ts", "lib/a.ts");
    const result = runHolesReview(dir);
    expect(result.ok).toBe(false);
    expect(result.findings.some((f) => f.id === "D12" && f.severity === "fail")).toBe(true);
  });

  it("spec-code fails when an implementation file is moved out of src/**", () => {
    const dir = repoWithRename({ "src/a.ts": "export const a = 1;\n" }, "src/a.ts", "lib/a.ts");
    const result = runSpecCode(dir);
    expect(result.ok).toBe(false);
    expect(result.findings.some((f) => f.id === "CHANGE-3" && f.severity === "fail")).toBe(true);
  });

  it("crap lists the old domain path of a moved file", () => {
    const dir = repoWithRename(
      { "src/domain/a.ts": "export const a = 1;\n" },
      "src/domain/a.ts",
      "lib/a.ts",
    );
    expect(changedDomainRels(dir, "src/domain").rels).toEqual(["src/domain/a.ts"]);
  });

  it("mutation lists both sides of a moved file", () => {
    const dir = repoWithRename({ "src/domain/a.ts": BODY }, "src/domain/a.ts", "lib/a.ts");
    expect(listGitChangedRels(dir).sort()).toEqual(["lib/a.ts", "src/domain/a.ts"]);
  });

  it("spec-sync lists both sides of a moved Gherkin file", () => {
    const dir = repoWithRename(
      { "features/health.feature": "Feature: health\n" },
      "features/health.feature",
      "docs/x.txt",
    );
    expect(collectChangedFiles(dir).sort()).toEqual(["docs/x.txt", "features/health.feature"]);
  });
});
