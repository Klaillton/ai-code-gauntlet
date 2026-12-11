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

describe("adr-lint rename", () => {
  it("shouldFailWhenAnAdrIsMovedOutOfTheAdrDirectory", () => {
    const dir = mkdtempSync(join(tmpdir(), "adr-rename-"));
    temps.push(dir);
    git(dir, "init", "-q");
    const adr = [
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
    const files: Record<string, string> = {
      "gauntlet.config.json": "{}\n",
      "docs/adr/0001-keep.md": adr,
    };
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), body);
    }
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "init");
    mkdirSync(join(dir, "notes"), { recursive: true });
    git(dir, "mv", "docs/adr/0001-keep.md", "notes/0001-keep.md");

    const result = runAdrLint(dir);
    expect(result.ok).toBe(false);
    expect(
      result.findings.some((f) => f.severity === "fail" && f.message.includes("deleted")),
    ).toBe(true);
  });
});
