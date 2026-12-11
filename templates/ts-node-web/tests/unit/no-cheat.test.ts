import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CHEAT_RE, runNoCheat } from "../../scripts/no-cheat.js";

const temps: string[] = [];

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** Marker built at runtime so this file does not trip no-cheat on itself. */
const marker = (...parts: string[]): string => parts.join(".");

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "no-cheat-"));
  temps.push(dir);
  writeFileSync(join(dir, "gauntlet.config.json"), JSON.stringify({ gates: [] }));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}

function cheatMessages(dir: string): string[] {
  return runNoCheat(dir)
    .findings.filter((finding) => finding.severity === "fail")
    .map((finding) => finding.message)
    .filter((message) => message.includes("cheat marker"));
}

describe("CHEAT_RE", () => {
  it.each([
    marker("it", "skip") + "(",
    marker("test", "only") + "(",
    marker("describe", "skip") + "(",
    marker("it", "skipIf") + "(CI)(",
    marker("test", "todo") + "(",
    marker("it", "todo") + "(",
    marker("test", "fails") + "(",
    marker("it", "fails") + "(",
    marker("test", "concurrent", "skip") + "(",
    marker("it", "skip", "each") + "([1])(",
    marker("suite", "only") + "(",
    "x" + "it(",
    "pend" + "ing(",
    "foo." + marker("test", "skip") + "(",
    "const t = " + marker("test", "only") + ";",
    marker("it", "fails"),
  ])("shouldMatch %s", (snippet) => {
    expect(CHEAT_RE.test(snippet)).toBe(true);
  });

  it.each([
    'it("skips the cache", () => {})',
    'test("todo list renders", () => {})',
    "it.each([1])(" + '"n=%s", () => {})',
    "const onlyOne = 1;",
    "$" + "{maven." + marker("test", "skip") + "}",
    "<maven." + marker("test", "skip") + ">true</maven." + marker("test", "skip") + ">",
    "expect(x).toBe(failsafe);",
  ])("shouldNotMatch %s", (snippet) => {
    expect(CHEAT_RE.test(snippet)).toBe(false);
  });
});

describe("no-cheat scan", () => {
  it("shouldFailOnSkipIfTodoAndFailsMarkers", () => {
    const body = [
      marker("it", "skipIf") + '(process.env.CI)("a", () => {});',
      marker("it", "todo") + '("b");',
      marker("test", "fails") + '("c", () => {});',
    ].join("\n");
    const messages = cheatMessages(fixture({ "tests/a.test.ts": body }));
    expect(messages).toHaveLength(3);
  });

  it("shouldNotFollowSymlinkedDirectoriesOrFiles", () => {
    const dir = fixture({
      "tests/ok.test.ts": 'it("fine", () => {});\n',
      "outside/b.test.ts": marker("it", "skip") + '("hidden", () => {});\n',
    });
    symlinkSync(join(dir, "outside"), join(dir, "tests", "linked-dir"));
    symlinkSync(join(dir, "outside", "b.test.ts"), join(dir, "tests", "linked.test.ts"));
    const result = runNoCheat(dir);
    expect(cheatMessages(dir)).toEqual([]);
    const warns = result.findings.filter((f) => f.severity === "warn").map((f) => f.message);
    expect(warns.some((m) => m.includes("tests/linked-dir"))).toBe(true);
    expect(warns.some((m) => m.includes("tests/linked.test.ts"))).toBe(true);
  });

  it("shouldSurviveASymlinkLoop", () => {
    const dir = fixture({ "tests/ok.test.ts": 'it("fine", () => {});\n' });
    symlinkSync(dir, join(dir, "tests", "loop"));
    expect(() => runNoCheat(dir)).not.toThrow();
  });

  it("shouldWarnWhenARootDirectoryIsASymlink", () => {
    const dir = fixture({ "real/a.test.ts": marker("it", "skip") + '("x", () => {});\n' });
    symlinkSync(join(dir, "real"), join(dir, "tests"));
    const result = runNoCheat(dir);
    expect(cheatMessages(dir)).toEqual([]);
    expect(result.findings.some((f) => f.severity === "warn" && f.message.includes("tests"))).toBe(
      true,
    );
  });
});
