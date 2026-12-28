/**
 * Gradle build files are whole-file protected policy paths in policy-base (fail-closed):
 * a change without the policy grant FAILS; with policy-change-approved it passes;
 * deps-approved alone never covers them. Renames are seen as delete + add (--no-renames).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { checkBuildFilesProtected } from "../src/l0.js";
import { isGradleBuildPath, isProtectedPolicyPath, runPolicyBase } from "../src/policy-base.js";

const temps: string[] = [];

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function commit(cwd: string, message: string): void {
  git(cwd, ["add", "-A"]);
  git(cwd, [
    "-c",
    "user.email=f@x",
    "-c",
    "user.name=f",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    message,
  ]);
}

function write(root: string, rel: string, body: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), body);
}

type Change = { kind: "write"; path: string } | { kind: "rename"; from: string; to: string };

/** Maven repo on origin/main; HEAD on `pr` holds the change (committed). */
function repo(baseFiles: Record<string, string>, change: Change): string {
  const root = mkdtempSync(join(tmpdir(), "gauntlet-gradle-"));
  temps.push(root);
  write(root, "gauntlet.config.json", '{"stack":"maven"}\n');
  write(root, "pom.xml", "<project><modelVersion>4.0.0</modelVersion></project>\n");
  for (const [rel, body] of Object.entries(baseFiles)) {
    write(root, rel, body);
  }
  git(root, ["init", "-q", "-b", "main"]);
  commit(root, "base");
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  git(root, ["checkout", "-q", "-b", "pr"]);
  if (change.kind === "write") {
    write(root, change.path, "changed by pr\nsecond line\n");
  } else {
    mkdirSync(dirname(join(root, change.to)), { recursive: true });
    git(root, ["mv", change.from, change.to]);
  }
  commit(root, "pr");
  return root;
}

const env = { PATH: process.env.PATH ?? "" };
const POLICY = { ...env, POLICY_CHANGE_APPROVED: "1" };
const DEPS = { ...env, ALLOW_DEPS_EDIT: "1" };

function messages(root: string, e: NodeJS.ProcessEnv): string {
  return runPolicyBase(root, e)
    .findings.map((finding) => finding.message)
    .join("\n");
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Without grant: FAIL naming the path as a protected policy path. Policy grant: PASS. deps-approved: still FAIL. */
function assertPolicyProtected(root: string, path: string): void {
  const blocked = runPolicyBase(root, env);
  assert.equal(blocked.ok, false, `${path} without grant must FAIL`);
  assert.match(
    messages(root, env),
    new RegExp(`protected policy paths changed vs base origin/main without human grant: [^\\n]*${escapeRe(path)}`),
  );
  assert.equal(runPolicyBase(root, DEPS).ok, false, `${path} must not be covered by deps-approved`);
  assert.equal(runPolicyBase(root, POLICY).ok, true, `${path} with policy-change-approved must PASS`);
}

after(() => {
  for (const dir of temps) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** One representative path per protected pattern (plus nested and catalog cases). */
const PROTECTED_CASES = [
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "gradle/wrapper/gradle-wrapper.properties",
  "gradle/wrapper/gradle-wrapper.jar",
  "gradle/libs.versions.toml",
  "gradlew",
  "gradlew.bat",
  "gradle.properties",
  "buildSrc/src/main/kotlin/Deps.kt",
  "module/buildSrc/conventions.gradle.kts",
  "init.gradle",
  "module/build.gradle.kts",
  "sub/mod/build.gradle.kts",
  "sub/mod/settings.gradle",
  "module/gradle.properties",
  "module/gradlew",
  "module/gradle/libs.versions.toml",
];

describe("policy-base protects Gradle build files (whole-file, policy-change-approved)", () => {
  for (const path of PROTECTED_CASES) {
    it(`added ${path}: FAIL without grant, PASS with policy-change-approved`, () => {
      assertPolicyProtected(repo({}, { kind: "write", path }), path);
    });
    it(`modified ${path}: FAIL without grant, PASS with policy-change-approved`, () => {
      assertPolicyProtected(repo({ [path]: "original\n" }, { kind: "write", path }), path);
    });
  }

  it("module/build.gradle.kts in a submodule is FAIL without grant", () => {
    const root = repo({ "module/build.gradle.kts": "plugins {}\n" }, { kind: "write", path: "module/build.gradle.kts" });
    assert.equal(runPolicyBase(root, env).ok, false);
    assert.match(messages(root, env), /without human grant: module\/build\.gradle\.kts/);
  });

  it("rename foo.txt -> gradle.properties is FAIL without grant (rename destination seen)", () => {
    const root = repo(
      { "foo.txt": "line one\nline two\nline three\nline four\n" },
      { kind: "rename", from: "foo.txt", to: "gradle.properties" },
    );
    assertPolicyProtected(root, "gradle.properties");
  });

  it("rename foo.txt -> module/build.gradle is FAIL without grant", () => {
    const root = repo(
      { "foo.txt": "line one\nline two\nline three\nline four\n" },
      { kind: "rename", from: "foo.txt", to: "module/build.gradle" },
    );
    assertPolicyProtected(root, "module/build.gradle");
  });

  it("rename gradle.properties -> foo.txt (out) is FAIL without grant", () => {
    const root = repo(
      { "gradle.properties": "line one\nline two\nline three\nline four\n" },
      { kind: "rename", from: "gradle.properties", to: "foo.txt" },
    );
    assert.equal(runPolicyBase(root, env).ok, false);
    assert.match(messages(root, env), /without human grant: gradle\.properties/);
  });

  it("predicate matches every Gradle pattern and nothing else", () => {
    for (const path of PROTECTED_CASES) {
      assert.equal(isGradleBuildPath(path), true, path);
      assert.equal(isProtectedPolicyPath(path, ""), true, path);
    }
    for (const path of [
      "docs/gradle-notes.md",
      "src/GradleThing.java",
      "gradle-notes.md",
      "src/main/resources/gradle.properties.txt",
      "gradlew-notes.md",
      "libs.versions.toml",
      "buildSrc.txt",
      "gradle",
    ]) {
      assert.equal(isGradleBuildPath(path), false, path);
    }
  });

  it("negative control: docs/gradle-notes.md and src/GradleThing.java need no grant", () => {
    for (const path of ["docs/gradle-notes.md", "src/main/java/GradleThing.java"]) {
      const root = repo({}, { kind: "write", path });
      assert.equal(runPolicyBase(root, env).ok, true, path);
    }
  });

  it("l0-config requires policy-base to protect the Gradle build paths", () => {
    assert.deepEqual(checkBuildFilesProtected([]), []);
    const noGradle = (path: string, prefix: string) =>
      !isGradleBuildPath(path) && isProtectedPolicyPath(path, prefix);
    const failed = checkBuildFilesProtected([], noGradle).join("\n");
    assert.match(failed, /does not protect gradle\/libs\.versions\.toml: gradle build files/);
    assert.match(failed, /does not protect module\/build\.gradle\.kts: gradle build files/);
  });
});
