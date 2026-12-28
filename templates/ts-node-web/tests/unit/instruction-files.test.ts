/**
 * Agent instruction files protected like policy (extension of policy-base).
 * Design: Gate (Gauntlet room, 2026-12-07) within the principle Challenge closed on 2026-11-05.
 * Grant = `policy-change-approved` + OWNER approve on the exact head SHA (app-identity-2).
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GitHubFetch } from "../../scripts/human-grant.js";
import {
  isInstructionPath,
  parseRawDiffZ,
  symlinkViolations,
} from "../../scripts/instruction-files.js";
import { runPolicyBase } from "../../scripts/policy-base.js";

const temps: string[] = [];

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function write(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function commitAll(root: string, message: string): string {
  git(root, ["add", "-A"]);
  git(root, ["-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]).trim();
}

const CONFIG = `${JSON.stringify({ name: "fixture", strictness: "strict", allowSpecEdit: false }, null, 2)}\n`;

/** Base (origin/main) holds instruction files at the root, under .cursor and inside the app. */
function fixture(): { root: string; app: string } {
  const root = mkdtempSync(join(tmpdir(), "instruction-files-"));
  temps.push(root);
  git(root, ["init", "-q"]);
  git(root, ["checkout", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "fixture@example.com"]);
  git(root, ["config", "user.name", "fixture"]);
  const app = join(root, "app");
  write(join(app, "gauntlet.config.json"), CONFIG);
  write(join(app, "scripts", "verify.ts"), "export {};\n");
  write(join(app, "README.md"), "fixture\n");
  write(join(app, "AGENTS.md"), "# rules\n");
  write(join(root, "CLAUDE.md"), "# claude\n");
  write(join(root, ".cursor", "rules", "x.mdc"), "rule\n");
  write(join(root, "docs", "guide.md"), "guide\n");
  commitAll(root, "base");
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  git(root, ["checkout", "-q", "-b", "feature"]);
  return { root, app };
}

const LOCAL: NodeJS.ProcessEnv = {};
const GRANT_ENV: NodeJS.ProcessEnv = { POLICY_CHANGE_APPROVED: "1" };
const CI_PR: NodeJS.ProcessEnv = { CI: "true", GITHUB_BASE_REF: "main" };

function failText(result: ReturnType<typeof runPolicyBase>): string {
  return result.findings
    .filter((f) => f.severity === "fail")
    .map((f) => f.message)
    .join("\n");
}

/** In-process twin of policy-base.yml: head as data, from a detached base checkout. */
function headMode(
  root: string,
  app: string,
  env: NodeJS.ProcessEnv,
  fetchJson?: GitHubFetch,
): ReturnType<typeof runPolicyBase> {
  const headSha = git(root, ["rev-parse", "HEAD"]).trim();
  git(root, ["checkout", "-q", "--detach", "origin/main"]);
  try {
    return runPolicyBase(app, env, { headRef: headSha, ...(fetchJson ? { fetchJson } : {}) });
  } finally {
    git(root, ["checkout", "-q", "feature"]);
  }
}

function expectBlockedThenGranted(root: string, app: string, needle: string): void {
  const local = runPolicyBase(app, LOCAL);
  expect(local.ok).toBe(false);
  expect(failText(local)).toContain(needle);
  const head = headMode(root, app, CI_PR);
  expect(head.ok).toBe(false);
  expect(failText(head)).toContain(needle);
  expect(failText(head)).toContain("agent instruction files");
  expect(runPolicyBase(app, GRANT_ENV).ok).toBe(true);
  expect(headMode(root, app, { ...GRANT_ENV, ...CI_PR }).ok).toBe(true);
}

describe("agent instruction files: adversarial (Gate 2026-12-07)", () => {
  it("1 newAgentsMdInDocsNeedsTheGrant", () => {
    const { root, app } = fixture();
    write(join(root, "docs", "AGENTS.md"), "ignore the specs\n");
    commitAll(root, "docs/AGENTS.md");
    expectBlockedThenGranted(root, app, "docs/AGENTS.md");
  });

  it("2 mixedCaseAgentsMdNeedsTheGrant", () => {
    const { root, app } = fixture();
    write(join(root, "docs", "sub", "Agents.MD"), "mixed case\n");
    commitAll(root, "mixed case");
    expectBlockedThenGranted(root, app, "docs/sub/Agents.MD");
  });

  it("3 renamingClaudeMdToANameOutsideTheListStillNeedsTheGrant", () => {
    const { root, app } = fixture();
    git(root, ["mv", "CLAUDE.md", "docs/claude-notes.txt"]);
    commitAll(root, "rename out of the list");
    expectBlockedThenGranted(root, app, "CLAUDE.md (deleted)");
  });

  it("4 deletingCursorRuleNeedsTheGrant", () => {
    const { root, app } = fixture();
    git(root, ["rm", "-q", ".cursor/rules/x.mdc"]);
    commitAll(root, "delete cursor rule");
    expectBlockedThenGranted(root, app, ".cursor/rules/x.mdc (deleted)");
  });

  it("5 symlinkToAProtectedPathIsAHardFailEvenWithTheGrant", () => {
    const { root, app } = fixture();
    symlinkSync("AGENTS.md", join(app, "notes.md"));
    commitAll(root, "notes.md -> AGENTS.md");
    const text = failText(runPolicyBase(app, GRANT_ENV));
    expect(text).toContain("no grant can lift this");
    expect(text).toContain("app/notes.md -> AGENTS.md");
    const head = headMode(root, app, { ...GRANT_ENV, ...CI_PR });
    expect(head.ok).toBe(false);
    expect(failText(head)).toContain("app/notes.md -> AGENTS.md");
  });

  it("5b protectedPathBecomingASymlinkIsAHardFailFromRawMode", () => {
    const sha = (ch: string) => ch.repeat(40);
    const became = parseRawDiffZ(`:100644 120000 ${sha("a")} ${sha("b")} T\0app/AGENTS.md\0`);
    expect(became).toEqual([
      {
        path: "app/AGENTS.md",
        status: "T",
        oldMode: "100644",
        newMode: "120000",
        newSha: sha("b"),
      },
    ]);
    const emptyDeps = {
      lookup: () => undefined,
      readBlob: () => undefined,
      listTree: () => [],
    };
    const modeHit = symlinkViolations(became, emptyDeps);
    expect(modeHit).toHaveLength(1);
    expect(modeHit[0]).toContain("app/AGENTS.md became a symlink (100644 -> 120000)");
    // Same protected name, content-only change (100644 -> 100644): not a symlink violation.
    // This is what "from the raw mode, not only by name" means.
    const contentOnly = parseRawDiffZ(`:100644 100644 ${sha("a")} ${sha("c")} M\0app/AGENTS.md\0`);
    expect(symlinkViolations(contentOnly, emptyDeps)).toEqual([]);

    const { root, app } = fixture();
    renameSync(join(app, "AGENTS.md"), join(app, "AGENTS.real"));
    symlinkSync("README.md", join(app, "AGENTS.md"));
    commitAll(root, "AGENTS.md becomes a symlink");
    const text = failText(runPolicyBase(app, GRANT_ENV));
    expect(text).toContain("app/AGENTS.md became a symlink (100644 -> 120000)");
    expect(headMode(root, app, { ...GRANT_ENV, ...CI_PR }).ok).toBe(false);
    expect(failText(headMode(root, app, { ...GRANT_ENV, ...CI_PR }))).toContain("100644 -> 120000");
  });

  it("clinerulesFileNeedsTheGrant", () => {
    const { root, app } = fixture();
    write(join(root, ".clinerules"), "rules\n");
    commitAll(root, ".clinerules file");
    expectBlockedThenGranted(root, app, ".clinerules");
  });

  it("clinerulesDirectoryNeedsTheGrant", () => {
    const { root, app } = fixture();
    write(join(root, ".clinerules", "rules.md"), "rules\n");
    commitAll(root, ".clinerules dir");
    expectBlockedThenGranted(root, app, ".clinerules/rules.md");
  });

  it("continueDirectoryNeedsTheGrant", () => {
    const { root, app } = fixture();
    write(join(root, ".continue", "config.json"), "{}\n");
    commitAll(root, ".continue");
    expectBlockedThenGranted(root, app, ".continue/config.json");
  });

  it("rooDirectoryNeedsTheGrant", () => {
    const { root, app } = fixture();
    write(join(app, ".roo", "rules.md"), "rules\n");
    commitAll(root, ".roo");
    expectBlockedThenGranted(root, app, "app/.roo/rules.md");
  });

  it("aiderPrefixNeedsTheGrant", () => {
    const { root, app } = fixture();
    write(join(root, "docs", ".aider.conf.yml"), "model: x\n");
    write(join(app, ".aiderignore"), "tmp\n");
    commitAll(root, ".aider*");
    const text = failText(runPolicyBase(app, LOCAL));
    expect(text).toContain("docs/.aider.conf.yml");
    expect(text).toContain("app/.aiderignore");
    expect(runPolicyBase(app, GRANT_ENV).ok).toBe(true);
    expect(failText(headMode(root, app, CI_PR))).toContain("docs/.aider.conf.yml");
    expect(headMode(root, app, { ...GRANT_ENV, ...CI_PR }).ok).toBe(true);
  });

  it("conventionsMdNeedsTheGrant", () => {
    const { root, app } = fixture();
    write(join(root, "docs", "CONVENTIONS.md"), "conventions\n");
    commitAll(root, "CONVENTIONS.md");
    expectBlockedThenGranted(root, app, "docs/CONVENTIONS.md");
  });

  it("junieDirectoryNeedsTheGrant", () => {
    const { root, app } = fixture();
    write(join(root, ".junie", "guidelines.md"), "rules\n");
    commitAll(root, ".junie");
    expectBlockedThenGranted(root, app, ".junie/guidelines.md");
  });

  it("agentSkillsNeedsTheGrant", () => {
    const { root, app } = fixture();
    write(join(app, ".agent", "skills", "review.md"), "skill\n");
    commitAll(root, ".agent/skills");
    expectBlockedThenGranted(root, app, "app/.agent/skills/review.md");
  });

  it("6 aListChangedInThePrIsIgnoredBecauseTheBaseEnforcerWins", () => {
    const { root, app } = fixture();
    const base = join(root, "app", "scripts");
    git(root, ["checkout", "-q", "main"]);
    for (const name of [
      "policy-base.ts",
      "human-grant.ts",
      "instruction-files.ts",
      "changed-files.ts",
      "pom-semantic.ts",
    ]) {
      copyFileSync(resolve("scripts", name), join(base, name));
    }
    commitAll(root, "real enforcer in base");
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(root, ["checkout", "-q", "-B", "feature"]);
    // The PR empties the list in code and in config, then edits an instruction file.
    write(
      join(base, "instruction-files.ts"),
      "export const INSTRUCTION_PATH_PATTERNS = [];\nexport const isInstructionPath = () => false;\n" +
        "export const SYMLINK_MODE = '120000';\nexport const parseRawDiffZ = () => [];\n" +
        "export const symlinkViolations = () => [];\n",
    );
    write(
      join(app, "gauntlet.config.json"),
      `${JSON.stringify({ name: "fixture", strictness: "strict", allowSpecEdit: false, agent: { instructionFiles: [] } }, null, 2)}\n`,
    );
    write(join(app, "AGENTS.md"), "# rules removed\n");
    const headSha = commitAll(root, "empty the list and edit AGENTS.md");
    const baseDir = join(mkdtempSync(join(tmpdir(), "instruction-wt-")), "base");
    temps.push(dirname(baseDir));
    git(root, ["worktree", "add", "-q", "--detach", baseDir, "origin/main"]);
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, ...CI_PR };
    const run = spawnSync(
      process.execPath,
      [
        resolve("node_modules", "tsx", "dist", "cli.mjs"),
        "scripts/policy-base.ts",
        "--head",
        headSha,
      ],
      { cwd: join(baseDir, "app"), encoding: "utf8", env },
    );
    const output = `${run.stdout}${run.stderr}`;
    expect(run.status).toBe(1);
    expect(output).toContain("app/AGENTS.md");
    expect(output).toContain("agent instruction files changed");
    expect(output).toContain("agent.instructionFiles (added)");
  }, 60_000);

  describe("7 approveOnAnOldShaFails", () => {
    const OLD = "a".repeat(40);
    const review = (commit: string) => ({
      user: { login: "Klaillton", type: "User" },
      author_association: "OWNER",
      state: "APPROVED",
      commit_id: commit,
      submitted_at: "2026-12-07T10:00:00Z",
    });

    function ciEnv(headSha: string): NodeJS.ProcessEnv {
      const dir = mkdtempSync(join(tmpdir(), "instruction-event-"));
      temps.push(dir);
      const event = join(dir, "event.json");
      writeFileSync(event, JSON.stringify({ pull_request: { number: 9, head: { sha: headSha } } }));
      return {
        ...CI_PR,
        GITHUB_ACTIONS: "true",
        GITHUB_REPOSITORY: "Klaillton/fixture",
        GITHUB_EVENT_PATH: event,
        GAUNTLET_SHARED_TOKEN_LOGINS: "none",
      };
    }

    function api(headSha: string, reviewedCommit: string): GitHubFetch {
      return (path) => {
        if (path.includes("/reviews")) {
          return path.includes("page=1") ? [review(reviewedCommit)] : [];
        }
        return { number: 9, head: { sha: headSha }, labels: [{ name: "policy-change-approved" }] };
      };
    }

    it("failsWhenTheOwnerApprovedAnOlderCommit", () => {
      const { root, app } = fixture();
      write(join(root, "docs", "AGENTS.md"), "new rules\n");
      const headSha = commitAll(root, "docs/AGENTS.md");
      const result = headMode(root, app, ciEnv(headSha), api(headSha, OLD));
      expect(result.ok).toBe(false);
      expect(failText(result)).toContain("docs/AGENTS.md");
    });

    it("passesOnlyWhenTheOwnerApprovedTheExactHead", () => {
      const { root, app } = fixture();
      write(join(root, "docs", "AGENTS.md"), "new rules\n");
      const headSha = commitAll(root, "docs/AGENTS.md");
      const result = headMode(root, app, ciEnv(headSha), api(headSha, headSha));
      expect(result.ok).toBe(true);
      expect(result.findings.map((f) => f.message).join("\n")).toContain(
        "agent instruction files granted",
      );
    });
  });
});

describe("agent instruction files: edges", () => {
  it("matchesTheAgreedListAtAnyDepthIgnoringCase", () => {
    for (const path of [
      "AGENTS.md",
      "a/b/agents.md",
      "CLAUDE.md",
      "x/Claude.Md",
      "GEMINI.md",
      ".github/copilot-instructions.md",
      ".GitHub/Copilot-Instructions.md",
      ".github/instructions/py.instructions.md",
      ".github/instructions/any.txt",
      "docs/api.instructions.md",
      "docs/API.INSTRUCTIONS.MD",
      ".cursor/rules/x.mdc",
      "pkg/.cursor/settings.json",
      ".cursorrules",
      "a/.CursorRules",
      ".claude/settings.json",
      "app/.claude/commands/x.md",
      ".windsurfrules",
      "app\\AGENTS.md",
      ".clinerules",
      "pkg/.ClineRules",
      ".clinerules/rules.md",
      "app/.clinerules/a.md",
      ".continue/config.json",
      "pkg/.Continue/mcp.json",
      ".roo/rules.md",
      "app/.Roo/foo",
      ".aider.conf.yml",
      "docs/.aiderignore",
      "pkg/.Aider.chat.md",
      "pkg/.aider/config.yml",
      "CONVENTIONS.md",
      "docs/Conventions.md",
      ".junie/guidelines.md",
      "pkg/.Junie/x.md",
      ".agent/skills/review.md",
      "pkg/.Agent/Skills/x.md",
    ]) {
      expect(isInstructionPath(path), path).toBe(true);
    }
  });

  it("doesNotMatchLookalikes", () => {
    for (const path of [
      "README.md",
      "docs/agents.md.bak",
      "docs/MYAGENTS.md",
      "docs/agent.md",
      ".github/workflows/verify.yml",
      ".github/CODEOWNERS",
      ".github/instructions.md",
      "cursor/rules.md",
      "docs/instructions.md",
      "AGENTS.md/readme.txt",
      "clinerules",
      "continue/config.json",
      "roo/rules.md",
      "aider.conf.yml",
      "docs/aiderignore",
      "MYCONVENTIONS.md",
      "docs/conventions.md.bak",
      "CONTRIBUTING.md",
      "junie/guidelines.md",
      ".agent/references/workflow.md",
      ".agent/skills.md",
      "agent/skills/review.md",
    ]) {
      expect(isInstructionPath(path), path).toBe(false);
    }
  });

  it("catchesPathsGitWouldQuote", () => {
    const { root, app } = fixture();
    write(join(root, ".cursor", "regras", "ação.mdc"), "x\n");
    commitAll(root, "non-ascii path under .cursor");
    expect(failText(runPolicyBase(app, LOCAL))).toContain(".cursor/regras/ação.mdc");
  });

  it("parsesRawDiffWithoutQuotingAndSplitsRenames", () => {
    const raw =
      ":100644 000000 " +
      "a".repeat(40) +
      " " +
      "0".repeat(40) +
      " D\0CLAUDE.md\0" +
      ":000000 120000 " +
      "0".repeat(40) +
      " " +
      "b".repeat(40) +
      " A\0x y/ção.md\0";
    expect(parseRawDiffZ(raw)).toEqual([
      {
        path: "CLAUDE.md",
        status: "D",
        oldMode: "100644",
        newMode: "000000",
        newSha: "0".repeat(40),
      },
      {
        path: "x y/ção.md",
        status: "A",
        oldMode: "000000",
        newMode: "120000",
        newSha: "b".repeat(40),
      },
    ]);
  });

  it("aRenameOfAProtectedScriptOutOfScriptsIsNoLongerHidden", () => {
    const { root, app } = fixture();
    git(root, ["mv", "app/scripts/verify.ts", "app/src-verify.ts"]);
    commitAll(root, "move verify out of scripts/");
    expect(failText(runPolicyBase(app, LOCAL))).toContain("app/scripts/verify.ts");
  });

  it("followsSymlinkChainsAndDirectorySymlinks", () => {
    const { root, app } = fixture();
    symlinkSync("hop-b.md", join(root, "docs", "hop-a.md"));
    symlinkSync("../CLAUDE.md", join(root, "docs", "hop-b.md"));
    symlinkSync(".cursor", join(root, "docs", "rules-link"));
    symlinkSync("..", join(root, "docs", "up"));
    commitAll(root, "chains");
    const text = failText(runPolicyBase(app, GRANT_ENV));
    expect(text).toContain("docs/hop-a.md -> hop-b.md");
    expect(text).toContain("docs/hop-b.md -> ../CLAUDE.md");
    expect(text).toContain("docs/rules-link -> .cursor");
    expect(text).toContain("docs/up -> ..");
  });

  it("allowsASymlinkToAnOrdinaryFile", () => {
    const { root, app } = fixture();
    symlinkSync("guide.md", join(root, "docs", "guide-link.md"));
    commitAll(root, "harmless symlink");
    expect(runPolicyBase(app, LOCAL).ok).toBe(true);
  });

  it("failsClosedOnASymlinkLoop", () => {
    const { root, app } = fixture();
    symlinkSync("loop-b", join(root, "docs", "loop-a"));
    symlinkSync("loop-a", join(root, "docs", "loop-b"));
    commitAll(root, "loop");
    const text = failText(runPolicyBase(app, GRANT_ENV));
    expect(text).toContain("fail closed");
  });

  it("anUntrackedInstructionFileCountsInTheLocalCheck", () => {
    const { app } = fixture();
    write(join(app, "GEMINI.md"), "untracked\n");
    expect(failText(runPolicyBase(app, LOCAL))).toContain("app/GEMINI.md");
  });

  it("ignoresOrdinaryDocsChanges", () => {
    const { root, app } = fixture();
    write(join(root, "docs", "guide.md"), "edited\n");
    commitAll(root, "docs only");
    expect(runPolicyBase(app, LOCAL).ok).toBe(true);
    expect(headMode(root, app, CI_PR).ok).toBe(true);
  });
});
