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
import { checkD10FromChanged, collectChangedFiles } from "../../scripts/spec-sync.js";

/**
 * Rename bypass: default rename detection made git diff --name-only list only the new path, so
 * moving a protected file to an unprotected path hid it from every diff-based gate.
 *
 * Each gate is checked for three cases:
 *   (1) OUT    a protected/relevant file moved to an unprotected path
 *   (2) IN     an unprotected file moved to a protected/relevant path
 *   (3) DELETE a protected/relevant file deleted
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

type Op = { kind: "mv"; from: string; to: string } | { kind: "rm"; path: string };

/** Repo with the given committed files; then the (staged, uncommitted) operation. */
function repoWith(files: Record<string, string>, op: Op): string {
  const dir = mkdtempSync(join(tmpdir(), "rename-bypass-"));
  temps.push(dir);
  git(dir, "init", "-q");
  for (const [rel, body] of Object.entries({ "gauntlet.config.json": "{}\n", ...files })) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  if (op.kind === "mv") {
    mkdirSync(dirname(join(dir, op.to)), { recursive: true });
    git(dir, "mv", op.from, op.to);
  } else {
    git(dir, "rm", "-q", op.path);
  }
  return dir;
}

const repoWithRename = (files: Record<string, string>, from: string, to: string): string =>
  repoWith(files, { kind: "mv", from, to });

const BODY = "line one\nline two\nline three\nline four\nline five\n";
const FEATURE = "Feature: health\n  Scenario: ok\n";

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

const messages = (findings: { message: string }[]): string =>
  findings.map((f) => f.message).join("\n");

describe("protect-specs", () => {
  it("(1) OUT fails when a spec is moved out of the protected globs", () => {
    const dir = repoWithRename(
      { "features/health.feature": FEATURE },
      "features/health.feature",
      "docs/x.txt",
    );
    const result = runProtectSpecs(dir);
    expect(result.ok).toBe(false);
    expect(messages(result.findings)).toContain("features/health.feature");
  });

  it("(2) IN fails when a file is moved into the protected globs", () => {
    const dir = repoWithRename(
      { "docs/draft.txt": FEATURE },
      "docs/draft.txt",
      "features/health.feature",
    );
    const result = runProtectSpecs(dir);
    expect(result.ok).toBe(false);
    expect(messages(result.findings)).toContain("features/health.feature");
  });

  it("(3) DELETE fails when a spec is deleted", () => {
    const dir = repoWith(
      { "features/health.feature": FEATURE },
      { kind: "rm", path: "features/health.feature" },
    );
    const result = runProtectSpecs(dir);
    expect(result.ok).toBe(false);
    expect(messages(result.findings)).toContain("features/health.feature");
  });
});

describe("deps-lock", () => {
  it("(1) OUT fails when a manifest is moved out of the protected paths", () => {
    const dir = repoWithRename({ "package.json": "{}\n" }, "package.json", "docs/pkg.txt");
    const result = runDepsLock(dir);
    expect(result.ok).toBe(false);
    expect(messages(result.findings)).toContain("package.json");
  });

  it("(2) IN fails when a file is moved into a protected manifest path", () => {
    const dir = repoWithRename({ "docs/pkg.txt": "{}\n" }, "docs/pkg.txt", "package.json");
    const result = runDepsLock(dir);
    expect(result.ok).toBe(false);
    expect(messages(result.findings)).toContain("package.json");
  });

  it("(3) DELETE fails when a manifest is deleted", () => {
    const dir = repoWith({ "package.json": "{}\n" }, { kind: "rm", path: "package.json" });
    const result = runDepsLock(dir);
    expect(result.ok).toBe(false);
    expect(messages(result.findings)).toContain("package.json");
  });
});

describe("holes-review", () => {
  const impl = { "src/a.ts": "export const a = 1;\n" };
  const d12Fails = (dir: string): boolean => {
    const result = runHolesReview(dir);
    return !result.ok && result.findings.some((f) => f.id === "D12" && f.severity === "fail");
  };

  it("(1) OUT fails when an implementation file is moved out of src/**", () => {
    expect(d12Fails(repoWithRename(impl, "src/a.ts", "lib/a.ts"))).toBe(true);
  });

  it("(2) IN fails when a file is moved into src/**", () => {
    expect(d12Fails(repoWithRename({ "lib/a.ts": impl["src/a.ts"] }, "lib/a.ts", "src/a.ts"))).toBe(
      true,
    );
  });

  it("(3) DELETE fails when an implementation file is deleted", () => {
    expect(d12Fails(repoWith(impl, { kind: "rm", path: "src/a.ts" }))).toBe(true);
  });
});

describe("spec-code", () => {
  const impl = { "src/a.ts": "export const a = 1;\n" };
  const change3Fails = (dir: string): boolean => {
    const result = runSpecCode(dir);
    return !result.ok && result.findings.some((f) => f.id === "CHANGE-3" && f.severity === "fail");
  };

  it("(1) OUT fails when an implementation file is moved out of src/**", () => {
    expect(change3Fails(repoWithRename(impl, "src/a.ts", "lib/a.ts"))).toBe(true);
  });

  it("(2) IN fails when a file is moved into src/**", () => {
    expect(
      change3Fails(repoWithRename({ "lib/a.ts": impl["src/a.ts"] }, "lib/a.ts", "src/a.ts")),
    ).toBe(true);
  });

  it("(3) DELETE fails when an implementation file is deleted", () => {
    expect(change3Fails(repoWith(impl, { kind: "rm", path: "src/a.ts" }))).toBe(true);
  });
});

describe("crap", () => {
  const domain = { "src/domain/a.ts": "export const a = 1;\n" };

  it("(1) OUT lists the old domain path of a moved file", () => {
    expect(
      changedDomainRels(repoWithRename(domain, "src/domain/a.ts", "lib/a.ts"), "src/domain").rels,
    ).toEqual(["src/domain/a.ts"]);
  });

  it("(2) IN lists the new domain path of a moved file", () => {
    expect(
      changedDomainRels(
        repoWithRename({ "lib/a.ts": domain["src/domain/a.ts"] }, "lib/a.ts", "src/domain/a.ts"),
        "src/domain",
      ).rels,
    ).toEqual(["src/domain/a.ts"]);
  });

  it("(3) DELETE lists the deleted domain path", () => {
    expect(
      changedDomainRels(repoWith(domain, { kind: "rm", path: "src/domain/a.ts" }), "src/domain")
        .rels,
    ).toEqual(["src/domain/a.ts"]);
  });
});

describe("mutation", () => {
  const domain = { "src/domain/a.ts": BODY };

  it("(1) OUT lists both sides of a moved file", () => {
    expect(
      listGitChangedRels(repoWithRename(domain, "src/domain/a.ts", "lib/a.ts")).sort(),
    ).toEqual(["lib/a.ts", "src/domain/a.ts"]);
  });

  it("(2) IN lists both sides of a moved file", () => {
    expect(
      listGitChangedRels(
        repoWithRename({ "lib/a.ts": BODY }, "lib/a.ts", "src/domain/a.ts"),
      ).sort(),
    ).toEqual(["lib/a.ts", "src/domain/a.ts"]);
  });

  it("(3) DELETE lists the deleted file", () => {
    expect(listGitChangedRels(repoWith(domain, { kind: "rm", path: "src/domain/a.ts" }))).toEqual([
      "src/domain/a.ts",
    ]);
  });
});

describe("spec-sync", () => {
  const feature = { "features/health.feature": FEATURE };
  const d10Fails = (dir: string): boolean =>
    checkD10FromChanged(collectChangedFiles(dir), "", "features", "openapi/openapi.yaml").some(
      (f) => f.id === "D10" && f.severity === "fail",
    );

  it("(1) OUT lists both sides and D10 fails when a Gherkin file is moved out of features/", () => {
    const dir = repoWithRename(feature, "features/health.feature", "docs/x.txt");
    expect(collectChangedFiles(dir).sort()).toEqual(["docs/x.txt", "features/health.feature"]);
    expect(d10Fails(dir)).toBe(true);
  });

  it("(2) IN lists both sides and D10 fails when a file is moved into features/", () => {
    const dir = repoWithRename({ "docs/x.txt": FEATURE }, "docs/x.txt", "features/health.feature");
    expect(collectChangedFiles(dir).sort()).toEqual(["docs/x.txt", "features/health.feature"]);
    expect(d10Fails(dir)).toBe(true);
  });

  it("(3) DELETE lists the deleted Gherkin file and D10 fails", () => {
    const dir = repoWith(feature, { kind: "rm", path: "features/health.feature" });
    expect(collectChangedFiles(dir)).toEqual(["features/health.feature"]);
    expect(d10Fails(dir)).toBe(true);
  });
});
