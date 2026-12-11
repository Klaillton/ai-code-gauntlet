import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runAdrLint } from "../../scripts/adr-lint.js";

const temps: string[] = [];

afterEach(() => {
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

const VALID_ADR = [
  "# ADR-0001: Keep it",
  "",
  "## Status",
  "Accepted 2026-01-01",
  "",
  "## Context",
  "Because of the long reasons that matter here.",
  "",
  "## Decision",
  "We keep it, for the reasons above, and we say so.",
  "",
  "## Consequences",
  "Things follow from this decision in the usual way.",
  "",
].join("\n");

const INVALID_NOTE =
  "# Scratch note\n\nNot an ADR: no Status, Context, Decision or Consequences.\n";

type Op = { kind: "mv"; from: string; to: string } | { kind: "rm"; path: string };

function repoWith(files: Record<string, string>, op: Op): string {
  const dir = mkdtempSync(join(tmpdir(), "adr-rename-"));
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

const messages = (dir: string): string =>
  runAdrLint(dir)
    .findings.map((f) => f.message)
    .join("\n");

describe("adr-lint rename and delete", () => {
  it("(1) OUT fails when an ADR is moved out of the ADR directory", () => {
    const dir = repoWith(
      { "docs/adr/0001-keep.md": VALID_ADR },
      { kind: "mv", from: "docs/adr/0001-keep.md", to: "notes/0001-keep.md" },
    );
    const result = runAdrLint(dir);
    expect(result.ok).toBe(false);
    expect(messages(dir)).toContain("deleted docs/adr/0001-keep.md");
  });

  it("(2) IN lints a non-ADR file moved into the ADR directory", () => {
    const dir = repoWith(
      { "notes/scratch.md": INVALID_NOTE },
      { kind: "mv", from: "notes/scratch.md", to: "docs/adr/0002-scratch.md" },
    );
    const result = runAdrLint(dir);
    expect(result.ok).toBe(false);
    expect(messages(dir)).toContain("docs/adr/0002-scratch.md failed");
  });

  it("(3) DELETE fails when an ADR is deleted", () => {
    const dir = repoWith(
      { "docs/adr/0001-keep.md": VALID_ADR },
      { kind: "rm", path: "docs/adr/0001-keep.md" },
    );
    const result = runAdrLint(dir);
    expect(result.ok).toBe(false);
    expect(messages(dir)).toContain("deleted docs/adr/0001-keep.md");
  });
});
