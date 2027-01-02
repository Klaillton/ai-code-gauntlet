import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkJacocoCoverage,
  computeDiffCoverage,
  findVersionedJacocoXml,
  isExcludedClass,
  loadCoverageBaseline,
  parseCoverageBaseline,
  parseDiffAddedLines,
  parseJacocoXml,
  type CoverageBaseline,
} from "../../scripts/maven-jacoco.js";
import {
  checkNoCheatJava,
  checkTestBaseline,
  scanJavaDiffLinesForCheats,
} from "../../scripts/maven-no-cheat.js";
import { runAdapter } from "../../scripts/adapter.js";
import {
  checkModuleTests,
  reactorArgs,
  testAdapter,
  type ModuleTests,
} from "../../scripts/maven.js";
import { isMavenBuildPath, isProtectedPolicyPath } from "../../scripts/policy-base.js";

const temps: string[] = [];

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "add-poly-s2-"));
  temps.push(root);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "user.email=t@x",
    "-c",
    "user.name=t",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "base",
  ]);
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  return root;
}

const BASELINE: CoverageBaseline = {
  missedLines: 2,
  missedBranches: 1,
  exclusions: ["demo/Generated", "demo/dto/**"],
  skippedTests: 0,
  executedTests: 3,
  testClasses: ["demo.AlphaTest", "demo.BetaTest"],
};

const SAMPLE_JACOCO_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<report name="app">',
  '  <package name="demo">',
  '    <class name="demo/Alpha" sourcefilename="Alpha.java">',
  '      <counter type="LINE" missed="1" covered="4"/>',
  "    </class>",
  '    <sourcefile name="Alpha.java">',
  '      <line nr="10" mi="0" ci="3" mb="0" cb="0"/>',
  '      <line nr="11" mi="0" ci="2" mb="0" cb="0"/>',
  '      <line nr="12" mi="0" ci="2" mb="0" cb="0"/>',
  '      <line nr="13" mi="0" ci="2" mb="0" cb="0"/>',
  '      <line nr="14" mi="4" ci="0" mb="0" cb="0"/>',
  "    </sourcefile>",
  "  </package>",
  '  <counter type="LINE" missed="1" covered="4"/>',
  '  <counter type="BRANCH" missed="1" covered="3"/>',
  "</report>",
].join("\n");

describe("ADD-POLY S2: JaCoCo baseline, parser, diff coverage, uninstrumented classes, versioned jacoco.xml", () => {
  it("parseCoverageBaseline validates schema strictly", () => {
    const ok = parseCoverageBaseline(JSON.stringify(BASELINE));
    expect("error" in ok).toBe(false);
    expect("error" in parseCoverageBaseline("not-json")).toBe(true);
    expect("error" in parseCoverageBaseline(JSON.stringify({ ...BASELINE, missedLines: -1 }))).toBe(
      true,
    );
    expect(
      "error" in parseCoverageBaseline(JSON.stringify({ ...BASELINE, testClasses: "bad" })),
    ).toBe(true);
  });

  it("loadCoverageBaseline reads from base ref and fails closed on ungranted head tampering", () => {
    const root = makeRepo({
      ".gauntlet/coverage-baseline.json": JSON.stringify(BASELINE),
    });
    const clean = loadCoverageBaseline(root, {});
    expect(clean.ok).toBe(true);
    if (clean.ok) {
      expect(clean.source).toBe("base");
      expect(clean.baseline.missedLines).toBe(2);
    }

    // Tamper in head without grant -> FAIL
    writeFileSync(
      join(root, ".gauntlet/coverage-baseline.json"),
      JSON.stringify({ ...BASELINE, missedLines: 999 }),
    );
    const tampered = loadCoverageBaseline(root, {});
    expect(tampered.ok).toBe(false);

    // Same edit WITH POLICY_CHANGE_APPROVED=1 -> accepted
    const granted = loadCoverageBaseline(root, { POLICY_CHANGE_APPROVED: "1" });
    expect(granted.ok).toBe(true);
    if (granted.ok) {
      expect(granted.source).toBe("head-granted");
      expect(granted.baseline.missedLines).toBe(999);
    }
  });

  it("parseJacocoXml extracts counters, classes, and per-line stats", () => {
    const parsed = parseJacocoXml(SAMPLE_JACOCO_XML);
    expect(parsed).toBeDefined();
    expect(parsed?.missedLines).toBe(1);
    expect(parsed?.coveredLines).toBe(4);
    expect(parsed?.missedBranches).toBe(1);
    expect(parsed?.coveredBranches).toBe(3);
    expect(parsed?.classes.has("demo/Alpha")).toBe(true);
    expect(parsed?.sourceFiles.get("demo/Alpha.java")?.get(10)?.ci).toBe(3);
    expect(parsed?.sourceFiles.get("demo/Alpha.java")?.get(14)?.mi).toBe(4);
    expect(parseJacocoXml("<not-a-report/>")).toBeUndefined();
  });

  it("isExcludedClass matches exact internal, dotted, and glob exclusions", () => {
    expect(isExcludedClass("demo/Generated", BASELINE.exclusions)).toBe(true);
    expect(isExcludedClass("demo/dto/UserDto", BASELINE.exclusions)).toBe(true);
    expect(isExcludedClass("demo/Service", BASELINE.exclusions)).toBe(false);
  });

  it("parseDiffAddedLines + computeDiffCoverage enforce >= 80% on new/modified executable lines", () => {
    const diff = ["+++ b/src/main/java/demo/Alpha.java", "@@ -9,0 +10,5 @@"].join("\n");
    const added = parseDiffAddedLines(diff);
    const report = parseJacocoXml(SAMPLE_JACOCO_XML)!;
    const cov80 = computeDiffCoverage(
      "",
      [{ dir: ".", packaging: "jar", pom: "pom.xml" }],
      new Map([[".", report]]),
      added,
    );
    expect(cov80.covered).toBe(4);
    expect(cov80.missed).toBe(1);
    expect(cov80.percent).toBe(80);

    // 3 covered + 1 missed = 75% < 80%
    const diff75 = ["+++ b/src/main/java/demo/Alpha.java", "@@ -10,0 +11,4 @@"].join("\n");
    const cov75 = computeDiffCoverage(
      "",
      [{ dir: ".", packaging: "jar", pom: "pom.xml" }],
      new Map([[".", report]]),
      parseDiffAddedLines(diff75),
    );
    expect(cov75.covered).toBe(3);
    expect(cov75.missed).toBe(1);
    expect(cov75.percent).toBe(75);
  });

  it("checkJacocoCoverage fails on uninstrumented class in target/classes not in base exclusions", () => {
    const root = makeRepo({
      "pom.xml": "<project><artifactId>x</artifactId></project>",
      ".gauntlet/coverage-baseline.json": JSON.stringify(BASELINE),
    });
    const stage = mkdtempSync(join(tmpdir(), "jacoco-stage-"));
    temps.push(stage);
    mkdirSync(join(stage, "target/site/jacoco"), { recursive: true });
    mkdirSync(join(stage, "target/classes/demo"), { recursive: true });
    mkdirSync(join(stage, "target/classes/demo/dto"), { recursive: true });
    writeFileSync(join(stage, "target/site/jacoco/jacoco.xml"), SAMPLE_JACOCO_XML);
    writeFileSync(join(stage, "target/classes/demo/Alpha.class"), "x");
    writeFileSync(join(stage, "target/classes/demo/Generated.class"), "x");
    writeFileSync(join(stage, "target/classes/demo/dto/UserDto.class"), "x");

    const okRes = checkJacocoCoverage(
      root,
      stage,
      [{ dir: ".", packaging: "jar", pom: "pom.xml" }],
      BASELINE,
      {},
    );
    expect(okRes.ok).toBe(true);

    // Add an uninstrumented non-excluded class -> FAIL
    writeFileSync(join(stage, "target/classes/demo/Hidden.class"), "x");
    const failRes = checkJacocoCoverage(
      root,
      stage,
      [{ dir: ".", packaging: "jar", pom: "pom.xml" }],
      BASELINE,
      {},
    );
    expect(failRes.ok).toBe(false);
    expect(failRes.missingClasses).toContain(".:demo/Hidden");
    expect(failRes.problems.some((p) => /demo\/Hidden missing from jacoco\.xml/.test(p))).toBe(
      true,
    );
  });

  it("findVersionedJacocoXml detects committed jacoco.xml anywhere in the repo", () => {
    const clean = makeRepo({ "pom.xml": "<project/>" });
    expect(findVersionedJacocoXml(clean).files).toEqual([]);

    const dirty = makeRepo({
      "pom.xml": "<project/>",
      "sub/jacoco.xml": "<report/>",
    });
    expect(findVersionedJacocoXml(dirty).files).toEqual(["sub/jacoco.xml"]);
  });
});

describe("ADD-POLY S2: no-cheat Java, failsafe reports, protected paths, test-class baseline", () => {
  it("scanJavaDiffLinesForCheats detects @Disabled, @Ignore, Assumptions.*, Assume.*", () => {
    const diff = [
      "+++ b/src/test/java/demo/FooTest.java",
      "@@ -1,0 +5,4 @@",
      "+  @Disabled",
      "+  @Ignore",
      "+  Assumptions.assumeTrue(dockerReady());",
      "+  Assume.assumeNotNull(x);",
    ].join("\n");
    const warnings = scanJavaDiffLinesForCheats(diff);
    expect(warnings.map((w) => w.pattern)).toEqual([
      "@Disabled",
      "@Ignore",
      "Assumptions",
      "Assume",
    ]);
  });

  it("checkNoCheatJava fails when skipped increases vs base and passes when unchanged", () => {
    const root = makeRepo({ "pom.xml": "<project/>" });
    const testsSkipped: ModuleTests[] = [
      {
        module: ".",
        compiled: ["demo.AlphaTest"],
        problems: [],
        suites: [
          { name: "demo.AlphaTest", tests: 2, failures: 0, errors: 0, skipped: 1, testcases: 2 },
        ],
      },
    ];
    const fail = checkNoCheatJava(root, testsSkipped, { ...BASELINE, skippedTests: 0 }, {});
    expect(fail.ok).toBe(false);
    expect(fail.problems.some((p) => /skipped tests increased: 1 > base baseline 0/.test(p))).toBe(
      true,
    );

    const pass = checkNoCheatJava(root, testsSkipped, { ...BASELINE, skippedTests: 1 }, {});
    expect(pass.ok).toBe(true);
  });

  it("checkModuleTests reads failsafe-reports alongside surefire-reports", () => {
    const stage = mkdtempSync(join(tmpdir(), "failsafe-stage-"));
    temps.push(stage);
    mkdirSync(join(stage, "target/failsafe-reports"), { recursive: true });
    writeFileSync(
      join(stage, "target/failsafe-reports/TEST-demo.DockerIT.xml"),
      '<testsuite name="demo.DockerIT" tests="1" failures="0" errors="0" skipped="1">' +
        '<testcase name="runs"><skipped/></testcase></testsuite>',
    );
    const mod = checkModuleTests(stage, { dir: ".", packaging: "jar", pom: "pom.xml" });
    expect(mod.suites).toHaveLength(1);
    expect(mod.suites[0]?.name).toBe("demo.DockerIT");
    expect(mod.suites[0]?.skipped).toBe(1);
  });

  it("checkTestBaseline enforces 0 executed = FAIL, count decrease = FAIL, missing base class = FAIL", () => {
    const zero = checkTestBaseline([], BASELINE);
    expect(zero.ok).toBe(false);
    expect(zero.problems.some((p) => /0 executed tests/.test(p))).toBe(true);

    const decreased = checkTestBaseline(
      [
        {
          module: ".",
          compiled: ["demo.AlphaTest", "demo.BetaTest"],
          problems: [],
          suites: [
            { name: "demo.AlphaTest", tests: 1, failures: 0, errors: 0, skipped: 0, testcases: 1 },
            { name: "demo.BetaTest", tests: 1, failures: 0, errors: 0, skipped: 0, testcases: 1 },
          ],
        },
      ],
      BASELINE,
    );
    expect(decreased.ok).toBe(false);
    expect(
      decreased.problems.some((p) => /executed test count decreased: 2 < base baseline 3/.test(p)),
    ).toBe(true);

    const missingClass = checkTestBaseline(
      [
        {
          module: ".",
          compiled: ["demo.AlphaTest"],
          problems: [],
          suites: [
            { name: "demo.AlphaTest", tests: 5, failures: 0, errors: 0, skipped: 0, testcases: 5 },
          ],
        },
      ],
      BASELINE,
    );
    expect(missingClass.ok).toBe(false);
    expect(missingClass.missingBaseClasses).toEqual(["demo.BetaTest"]);

    const ok = checkTestBaseline(
      [
        {
          module: ".",
          compiled: ["demo.AlphaTest", "demo.BetaTest"],
          problems: [],
          suites: [
            { name: "demo.AlphaTest", tests: 2, failures: 0, errors: 0, skipped: 0, testcases: 2 },
            { name: "demo.BetaTest", tests: 1, failures: 0, errors: 0, skipped: 0, testcases: 1 },
          ],
        },
      ],
      BASELINE,
    );
    expect(ok.ok).toBe(true);
  });

  it("policy-base protects .mvn/**, junit-platform.properties at any depth, and .gauntlet/**", () => {
    expect(isMavenBuildPath(".mvn/maven.config")).toBe(true);
    expect(isMavenBuildPath("sub/.mvn/extensions.xml")).toBe(true);
    expect(isMavenBuildPath("junit-platform.properties")).toBe(true);
    expect(isMavenBuildPath("src/test/resources/junit-platform.properties")).toBe(true);
    expect(isMavenBuildPath("core/src/test/resources/junit-platform.properties")).toBe(true);
    expect(isMavenBuildPath("lombok.config")).toBe(true);
    expect(isMavenBuildPath("core/lombok.config")).toBe(true);
    expect(isProtectedPolicyPath("src/test/resources/junit-platform.properties", "")).toBe(true);
    expect(isProtectedPolicyPath("core/lombok.config", "")).toBe(true);
    expect(isProtectedPolicyPath(".gauntlet/coverage-baseline.json", "")).toBe(true);
  });

  it("reactorArgs forces -Dmaven.test.failure.ignore=false and testAdapter fails on XML failures/errors even with exitCode 0", async () => {
    const args = reactorArgs("/tmp/stage", "/tmp/repo");
    expect(args).toContain("-Dmaven.test.failure.ignore=false");

    const stage = mkdtempSync(join(tmpdir(), "add-poly-s2-failignore-"));
    temps.push(stage);
    mkdirSync(join(stage, "target", "test-classes", "demo"), { recursive: true });
    mkdirSync(join(stage, "target", "surefire-reports"), { recursive: true });
    mkdirSync(join(stage, "target", "failsafe-reports"), { recursive: true });
    writeFileSync(
      join(stage, "target", "test-classes", "demo", "FailTest.class"),
      Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 65, 0, 1, 0, 0x21]),
    );
    writeFileSync(
      join(stage, "target", "test-classes", "demo", "ErrIT.class"),
      Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 65, 0, 1, 0, 0x21]),
    );
    writeFileSync(
      join(stage, "target", "surefire-reports", "TEST-demo.FailTest.xml"),
      `<testsuite name="demo.FailTest" tests="1" failures="1" errors="0" skipped="0"><testcase classname="demo.FailTest" name="t1"><failure/></testcase></testsuite>`,
    );
    writeFileSync(
      join(stage, "target", "failsafe-reports", "TEST-demo.ErrIT.xml"),
      `<testsuite name="demo.ErrIT" tests="1" failures="0" errors="1" skipped="0"><testcase classname="demo.ErrIT" name="t2"><error/></testcase></testsuite>`,
    );
    const sink: ModuleTests[] = [];
    const verdict = await runAdapter(
      testAdapter(stage, [{ dir: ".", packaging: "jar", pom: "pom.xml" }], sink, { exitCode: 0 }),
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.metric).toBe(2);
    expect(verdict.reasons.some((r) => /failed\/errored test\(s\)/.test(r))).toBe(true);
  });
});
