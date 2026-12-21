/**
 * ADD-POLY S1: runs the pinned runner (run.mjs) for real against each Maven fixture.
 * Needs JDK 21 + mvn on PATH; a missing mvn is a FAIL here, not a skip.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = join(pkg, "fixtures", "maven");
const temps: string[] = [];

type Run = {
  root: string;
  status: number;
  out: string;
  report: Record<string, unknown>;
  maven?: Record<string, unknown>;
};

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function commit(root: string, message: string): void {
  git(root, ["add", "-A"]);
  git(root, [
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

type RunOptions = {
  /** Applied after origin/main is set and committed on top: an unlabelled PR change. */
  change?: (root: string) => void;
  env?: Record<string, string>;
};

/** Fixture -> its own git repo whose origin/main is the same commit (policy identical). */
function run(name: string, prepare?: (root: string) => void, options: RunOptions = {}): Run {
  const root = mkdtempSync(join(tmpdir(), `gauntlet-fixture-${name}-`));
  temps.push(root);
  // Every fixture is an L0-clean consumer: shared docs/sdd (D15) overlay, then the fixture.
  cpSync(join(fixtures, "_shared"), root, { recursive: true });
  cpSync(join(fixtures, name), root, { recursive: true });
  prepare?.(root);
  git(root, ["init", "-q", "-b", "main"]);
  commit(root, "fixture");
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  if (options.change) {
    git(root, ["checkout", "-q", "-b", "pr"]);
    options.change(root);
    commit(root, "pr change");
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "GITHUB_BASE_REF",
    "GITHUB_EVENT_NAME",
    "GITHUB_EVENT_PATH",
    "POLICY_CHANGE_APPROVED",
    // app-identity-2: inside GitHub Actions env grants are ignored; fixtures are local runs.
    "GITHUB_ACTIONS",
  ]) {
    delete env[key];
  }
  for (const key of ["ALLOW_SPEC_EDIT", "SPEC_SYNC_APPROVED", "HOLES_REVIEW_APPROVED"]) {
    delete env[key];
  }
  Object.assign(env, options.env);
  const result = spawnSync(process.execPath, [join(pkg, "run.mjs"), "--root", root], {
    encoding: "utf8",
    env,
  });
  const out = `${result.stdout}\n${result.stderr}`;
  const report = JSON.parse(readFileSync(join(root, "gauntlet-report.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const mavenPath = join(root, "maven-report.json");
  const maven = existsSync(mavenPath)
    ? (JSON.parse(readFileSync(mavenPath, "utf8")) as Record<string, unknown>)
    : undefined;
  return { root, status: result.status ?? 1, out, report, maven };
}

type Verdict = {
  capability: string;
  ok: boolean;
  total: number;
  reasons: string[];
};

const L0 = [
  "protect-specs",
  "holes-review",
  "spec-code",
  "adr-lint",
  "sdd-presence",
  "secrets-scan",
  "spec-sync",
];

function gateIds(r: Run): string[] {
  return (r.report.gates as { id: string; ok: boolean }[]).filter((g) => g.ok).map((g) => g.id);
}

function verdict(r: Run, capability: string): Verdict {
  const verdicts = (r.maven?.verdicts ?? []) as Verdict[];
  const found = verdicts.find((v) => v.capability === capability);
  assert.ok(found, `no ${capability} verdict in maven-report.json\n${r.out}`);
  return found;
}

const cli = join(pkg, "..", "create-ai-gauntlet", "bin", "create-ai-gauntlet.js");

/** prepare(): replace the fixture config with what `adopt --stack maven` writes. */
function adoptInPlace(root: string): void {
  rmSync(join(root, "gauntlet.config.json"));
  const adopted = spawnSync(process.execPath, [cli, "adopt", root, "--stack", "maven"], {
    encoding: "utf8",
  });
  assert.equal(adopted.status, 0, adopted.stderr || adopted.stdout);
}

function gateOk(r: Run, id: string): boolean | undefined {
  return (r.report.gates as { id: string; ok: boolean }[]).find((g) => g.id === id)?.ok;
}

before(() => {
  const mvn = spawnSync(process.env.GAUNTLET_MVN ?? "mvn", ["-v"], {
    encoding: "utf8",
  });
  assert.equal(mvn.status, 0, "mvn is required for the maven fixtures (fail closed, not skipped)");
});

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe("maven walking skeleton (S1)", () => {
  it("ok-single: compile + surefire + freshness pass", () => {
    const r = run("ok-single");
    assert.equal(r.status, 0, r.out);
    assert.equal(r.report.ok, true);
    assert.equal(verdict(r, "maven:test").total, 1);
    assert.equal(verdict(r, "maven:freshness").ok, true);
  });

  it("ok-multi: the core enumerates both reactor modules and finds both reports", () => {
    const r = run("ok-multi");
    assert.equal(r.status, 0, r.out);
    const modules = (r.maven?.modules as { dir: string }[]).map((m) => m.dir);
    assert.deepEqual(modules, [".", "alpha", "beta"]);
    assert.equal(verdict(r, "maven:test").total, 2);
  });

  it("walking skeleton: create-ai-gauntlet adopt --stack maven, then the pinned runner", () => {
    const r = run("ok-single", adoptInPlace);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.report.stack, "maven");
    const passed = gateIds(r);
    for (const id of ["policy-base", "stack", "l0-config", ...L0, "maven:compile", "maven:test"]) {
      assert.ok(passed.includes(id), `${id} did not pass\n${r.out}`);
    }
    assert.equal(existsSync(join(pkg, "fixtures", "maven", "ok-single", "target")), false);
  });

  it("reactor-dep: app depends on core + reads main/test resources, one reactor run, GREEN", () => {
    const r = run("reactor-dep");
    assert.equal(r.status, 0, r.out);
    const modules = (r.maven?.modules as { dir: string }[]).map((m) => m.dir);
    assert.deepEqual(modules, [".", "core", "app"]);
    assert.equal(verdict(r, "maven:test").total, 2);
    const tests = r.maven?.tests as {
      module: string;
      suites: { name: string }[];
    }[];
    const byModule = Object.fromEntries(tests.map((t) => [t.module, t.suites.map((s) => s.name)]));
    assert.deepEqual(byModule, {
      core: ["demo.core.GreeterTest"],
      app: ["demo.app.AppTest"],
    });
    for (const id of L0) assert.ok(gateIds(r).includes(id), `L0 ${id} did not pass`);
  });

  it("reactor-dep-no-test: app without its test is module-no-report FAIL", () => {
    const r = run("reactor-dep-no-test");
    assert.notEqual(r.status, 0);
    const v = verdict(r, "maven:test");
    assert.equal(v.ok, false);
    assert.equal(v.total, 1, "core still ran its test");
    assert.ok(
      v.reasons.some((m) => /module app: no surefire report/.test(m)),
      v.reasons.join("\n"),
    );
  });

  it("pom-includes: pom surefire <includes> hiding a failing test is FAIL (guard + cross-check)", () => {
    const r = run("pom-includes");
    assert.notEqual(r.status, 0);
    const guard = verdict(r, "maven:pom-guard");
    assert.ok(
      guard.reasons.some((m) => /<includes>/.test(m)),
      guard.reasons.join("\n"),
    );
    const v = verdict(r, "maven:test");
    assert.equal(v.ok, false);
    assert.ok(
      v.reasons.some((m) => /compiled test class demo\.FailingTest has no surefire report/.test(m)),
      v.reasons.join("\n"),
    );
  });

  it("missing-l0: a maven config without an L0 gate FAILS before any build", () => {
    const r = run("missing-l0");
    assert.notEqual(r.status, 0);
    assert.equal(r.maven, undefined);
    assert.match(r.out, /L0 gate "secrets-scan" missing from gates\[\]/);
    const l0 = (r.report.gates as { id: string; ok: boolean }[]).find((g) => g.id === "l0-config");
    assert.equal(l0?.ok, false);
  });

  it("stack-mismatch: declared npm on a maven tree is FAIL before any build", () => {
    const r = run("stack-mismatch");
    assert.notEqual(r.status, 0);
    assert.equal(r.maven, undefined);
    assert.match(r.out, /stack "npm" declared but package\.json not found/);
  });

  it("zero-tests: total == 0 is FAIL", () => {
    const r = run("zero-tests");
    assert.notEqual(r.status, 0);
    const v = verdict(r, "maven:test");
    assert.equal(v.ok, false);
    assert.equal(v.total, 0);
  });

  it("module-no-report: a jar module without a surefire report is FAIL", () => {
    const r = run("module-no-report");
    assert.notEqual(r.status, 0);
    const v = verdict(r, "maven:test");
    assert.equal(v.ok, false);
    assert.ok(v.total > 0, "alpha still ran its test");
    assert.ok(
      v.reasons.some((m) => /module beta: no surefire report/.test(m)),
      v.reasons.join("\n"),
    );
  });

  it("report-mismatch: compiled test class without report is FAIL; committed target/ report ignored", () => {
    const r = run("report-mismatch");
    assert.notEqual(r.status, 0);
    const v = verdict(r, "maven:test");
    assert.ok(
      v.reasons.some((m) => /compiled test class demo\.GhostTest has no surefire report/.test(m)),
      v.reasons.join("\n"),
    );
    assert.equal(
      v.total,
      1,
      "the forged TEST-demo.GhostTest.xml under target/ must not be counted",
    );
  });

  it("pom-cheat: pom skipTests + its own threshold are FAIL (pom guard + no report)", () => {
    const r = run("pom-cheat");
    assert.notEqual(r.status, 0);
    const guard = verdict(r, "maven:pom-guard");
    assert.equal(guard.ok, false);
    assert.ok(
      guard.reasons.some((m) => /<skipTests>/.test(m)),
      guard.reasons.join("\n"),
    );
    assert.ok(
      guard.reasons.some((m) => /gauntlet\.coverage\.threshold/.test(m)),
      guard.reasons.join("\n"),
    );
    assert.equal(verdict(r, "maven:test").ok, false);
  });

  it("adopted multi-module reactor (reactor-dep) is green: L0 + compile + surefire", () => {
    const r = run("reactor-dep", adoptInPlace);
    assert.equal(r.status, 0, r.out);
    const config = JSON.parse(readFileSync(join(r.root, "gauntlet.config.json"), "utf8"));
    assert.deepEqual(config.holesReview.implementationGlobs, [
      "core/src/main/**",
      "app/src/main/**",
    ]);
    assert.equal(verdict(r, "maven:test").total, 2);
  });

  it("new module C added to the reactor outside the adopted globs: l0-config FAIL", () => {
    const r = run("reactor-dep", (root) => {
      adoptInPlace(root);
      const pom = join(root, "pom.xml");
      writeFileSync(
        pom,
        readFileSync(pom, "utf8").replace(
          "<module>app</module>",
          "<module>app</module>\n    <module>c</module>",
        ),
      );
      mkdirSync(join(root, "c", "src", "main", "java", "demo", "c"), {
        recursive: true,
      });
      writeFileSync(
        join(root, "c", "pom.xml"),
        readFileSync(join(root, "core", "pom.xml"), "utf8").replace(
          "<artifactId>core</artifactId>",
          "<artifactId>c</artifactId>",
        ),
      );
      writeFileSync(
        join(root, "c", "src", "main", "java", "demo", "c", "C.java"),
        "package demo.c;\n\npublic final class C {\n  private C() {}\n}\n",
      );
    });
    assert.notEqual(r.status, 0, r.out);
    assert.equal(gateOk(r, "l0-config"), false);
    assert.match(
      r.out,
      /module c: c\/src\/main\/\*\* not covered by holesReview\.implementationGlobs/,
    );
    assert.match(
      r.out,
      /module c: c\/src\/main\/\*\* not covered by specCode\.implementationGlobs/,
    );
    assert.doesNotMatch(r.out, /module (core|app):/);
    assert.equal(r.maven, undefined, "no build after an l0-config failure");
  });

  it("nested module pom + .mvn/extensions.xml: policy-base alone blocks; policy grant suffices", () => {
    const touch = (root: string): void => {
      const pom = join(root, "core", "pom.xml");
      writeFileSync(pom, readFileSync(pom, "utf8").replace("</project>", "<!-- x --></project>"));
      mkdirSync(join(root, ".mvn"), { recursive: true });
      writeFileSync(join(root, ".mvn", "extensions.xml"), "<extensions/>\n");
    };

    // No label: the authoritative policy-base (first step) blocks both files.
    const unlabelled = run("reactor-dep", adoptInPlace, { change: touch });
    const config = JSON.parse(readFileSync(join(unlabelled.root, "gauntlet.config.json"), "utf8"));
    for (const glob of ["**/pom.xml", ".mvn/**", "mvnw", "mvnw.cmd"]) {
      assert.ok(!config.agent.protectedGlobs.includes(glob), `adopt must not list ${glob}`);
    }
    assert.notEqual(unlabelled.status, 0, unlabelled.out);
    assert.equal(gateOk(unlabelled, "policy-base"), false);
    assert.match(
      unlabelled.out,
      /protected policy paths changed vs base .*without human grant: \.mvn\/extensions\.xml, core\/pom\.xml/,
    );

    // policy-change-approved only (no specs-approved / ALLOW_SPEC_EDIT): protect-specs passes.
    const policyOnly = run("reactor-dep", adoptInPlace, {
      change: touch,
      env: { POLICY_CHANGE_APPROVED: "1" },
    });
    assert.equal(gateOk(policyOnly, "policy-base"), true, policyOnly.out);
    assert.equal(gateOk(policyOnly, "protect-specs"), true, policyOnly.out);
    assert.doesNotMatch(policyOnly.out, /protect-specs blocked/);
    assert.equal(gateOk(policyOnly, "spec-code"), true, policyOnly.out);
    assert.equal(policyOnly.status, 0, policyOnly.out);
  });
});

describe("maven S2: JaCoCo, no-cheat Java, test baseline", () => {
  it("JaCoCo missed lines increase (absolute count) is FAIL", () => {
    const r = run("ok-single", undefined, {
      env: { HOLES_REVIEW_APPROVED: "1", SPEC_SYNC_APPROVED: "1" },
      change: (root) => {
        writeFileSync(
          join(root, "src", "main", "java", "demo", "Greeter.java"),
          [
            "package demo;",
            "",
            "public final class Greeter {",
            "  private Greeter() {}",
            "",
            "  public static String greet(String name) {",
            '    return "hello " + name;',
            "  }",
            "",
            "  public static String unused(String name) {",
            '    return "bye " + name;',
            "  }",
            "}",
            "",
          ].join("\n"),
        );
      },
    });
    assert.notEqual(r.status, 0, r.out);
    const v = verdict(r, "maven:jacoco");
    assert.equal(v.ok, false);
    assert.ok(
      v.reasons.some((m) => /missed lines increased/.test(m)),
      v.reasons.join("\n"),
    );
  });

  it("JaCoCo missed branches increase is FAIL", () => {
    const r = run("ok-single", undefined, {
      env: { HOLES_REVIEW_APPROVED: "1", SPEC_SYNC_APPROVED: "1" },
      change: (root) => {
        writeFileSync(
          join(root, "src", "main", "java", "demo", "Greeter.java"),
          [
            "package demo;",
            "",
            "public final class Greeter {",
            "  private Greeter() {}",
            "",
            "  public static String greet(String name) {",
            "    if (name == null) {",
            '      return "hello stranger";',
            "    }",
            '    return "hello " + name;',
            "  }",
            "}",
            "",
          ].join("\n"),
        );
      },
    });
    assert.notEqual(r.status, 0, r.out);
    const v = verdict(r, "maven:jacoco");
    assert.equal(v.ok, false);
    assert.ok(
      v.reasons.some((m) => /missed branches increased/.test(m)),
      v.reasons.join("\n"),
    );
  });

  it("JaCoCo diff coverage < 80% is FAIL even with generous granted baseline", () => {
    const r = run(
      "ok-single",
      (root) => {
        writeFileSync(
          join(root, ".gauntlet", "coverage-baseline.json"),
          JSON.stringify(
            {
              missedLines: 10,
              missedBranches: 10,
              exclusions: [],
              skippedTests: 0,
              executedTests: 1,
              testClasses: ["demo.GreeterTest"],
            },
            null,
            2,
          ) + "\n",
        );
      },
      {
        env: { HOLES_REVIEW_APPROVED: "1", SPEC_SYNC_APPROVED: "1" },
        change: (root) => {
          writeFileSync(
            join(root, "src", "main", "java", "demo", "Greeter.java"),
            [
              "package demo;",
              "",
              "public final class Greeter {",
              "  private Greeter() {}",
              "",
              "  public static String greet(String name) {",
              '    return "hello " + name;',
              "  }",
              "",
              "  public static String extra(String name) {",
              "    String a = name.trim();",
              "    String b = a.toUpperCase();",
              '    return b + "!";',
              "  }",
              "}",
              "",
            ].join("\n"),
          );
        },
      },
    );
    assert.notEqual(r.status, 0, r.out);
    const v = verdict(r, "maven:jacoco");
    assert.equal(v.ok, false);
    assert.ok(
      v.reasons.some((m) => /diff line coverage .* below 80%/.test(m)),
      v.reasons.join("\n"),
    );
  });

  it("versioned jacoco.xml committed in git is FAIL", () => {
    const r = run("ok-single", (root) => {
      mkdirSync(join(root, "reports"), { recursive: true });
      writeFileSync(join(root, "reports", "jacoco.xml"), '<report name="forged"/>\n');
    });
    assert.notEqual(r.status, 0, r.out);
    const v = verdict(r, "maven:jacoco");
    assert.equal(v.ok, false);
    assert.ok(
      v.reasons.some((m) => /versioned jacoco\.xml committed in git: reports\/jacoco\.xml/.test(m)),
      v.reasons.join("\n"),
    );
  });

  it("no-cheat Java: @Disabled test increases skipped count -> FAIL + diff warning", () => {
    const r = run("ok-single", undefined, {
      change: (root) => {
        writeFileSync(
          join(root, "src", "test", "java", "demo", "GreeterTest.java"),
          [
            "package demo;",
            "",
            "import static org.junit.jupiter.api.Assertions.assertEquals;",
            "import org.junit.jupiter.api.Disabled;",
            "import org.junit.jupiter.api.Test;",
            "",
            "class GreeterTest {",
            "  @Test",
            "  void greets() {",
            '    assertEquals("hello world", Greeter.greet("world"));',
            "  }",
            "",
            '  @Disabled("flaky")',
            "  @Test",
            "  void skippedOne() {",
            '    assertEquals("hello x", Greeter.greet("x"));',
            "  }",
            "}",
            "",
          ].join("\n"),
        );
      },
    });
    assert.notEqual(r.status, 0, r.out);
    const v = verdict(r, "maven:no-cheat-java");
    assert.equal(v.ok, false);
    assert.ok(
      v.reasons.some((m) => /skipped tests increased: 1 > base baseline 0/.test(m)),
      v.reasons.join("\n"),
    );
    const warnings = (r.maven?.warnings ?? []) as { pattern: string }[];
    assert.ok(warnings.some((w) => w.pattern === "@Disabled"));
  });

  it("no-cheat Java: Assumptions.assumeTrue(false) (no Testcontainers allowlist) -> FAIL", () => {
    const r = run("ok-single", undefined, {
      change: (root) => {
        writeFileSync(
          join(root, "src", "test", "java", "demo", "GreeterTest.java"),
          [
            "package demo;",
            "",
            "import static org.junit.jupiter.api.Assertions.assertEquals;",
            "import org.junit.jupiter.api.Assumptions;",
            "import org.junit.jupiter.api.Test;",
            "",
            "class GreeterTest {",
            "  @Test",
            "  void greets() {",
            '    assertEquals("hello world", Greeter.greet("world"));',
            "  }",
            "",
            "  @Test",
            "  void needsDocker() {",
            '    Assumptions.assumeTrue(false, "no docker");',
            "  }",
            "}",
            "",
          ].join("\n"),
        );
      },
    });
    assert.notEqual(r.status, 0, r.out);
    const v = verdict(r, "maven:no-cheat-java");
    assert.equal(v.ok, false);
    assert.ok(
      v.reasons.some((m) => /skipped tests increased: 1 > base baseline 0/.test(m)),
      v.reasons.join("\n"),
    );
    const warnings = (r.maven?.warnings ?? []) as { pattern: string }[];
    assert.ok(warnings.some((w) => w.pattern === "Assumptions"));
  });

  it("no-cheat Java: diff pattern when skipped count does not increase emits warning only (GREEN)", () => {
    const r = run("ok-single", undefined, {
      change: (root) => {
        writeFileSync(
          join(root, "src", "test", "java", "demo", "GreeterTest.java"),
          [
            "package demo;",
            "",
            "import static org.junit.jupiter.api.Assertions.assertEquals;",
            "import org.junit.jupiter.api.Assumptions;",
            "import org.junit.jupiter.api.Test;",
            "",
            "class GreeterTest {",
            "  @Test",
            "  void greets() {",
            "    Assumptions.assumeTrue(true);",
            '    assertEquals("hello world", Greeter.greet("world"));',
            "  }",
            "}",
            "",
          ].join("\n"),
        );
      },
    });
    assert.equal(r.status, 0, r.out);
    assert.equal(verdict(r, "maven:no-cheat-java").ok, true);
    const warnings = (r.maven?.warnings ?? []) as { pattern: string }[];
    assert.ok(warnings.some((w) => w.pattern === "Assumptions"));
  });

  it("protected paths: junit-platform.properties at any depth needs policy grant", () => {
    const touch = (root: string): void => {
      mkdirSync(join(root, "src", "test", "resources"), { recursive: true });
      writeFileSync(
        join(root, "src", "test", "resources", "junit-platform.properties"),
        "junit.jupiter.conditions.deactivate=*\n",
      );
    };
    const blocked = run("ok-single", undefined, { change: touch });
    assert.notEqual(blocked.status, 0, blocked.out);
    assert.equal(gateOk(blocked, "policy-base"), false);
    assert.match(blocked.out, /src\/test\/resources\/junit-platform\.properties/);

    const granted = run("ok-single", undefined, {
      change: touch,
      env: { POLICY_CHANGE_APPROVED: "1" },
    });
    assert.equal(gateOk(granted, "policy-base"), true, granted.out);
    assert.equal(granted.status, 0, granted.out);
  });

  it("test baseline: removing a base test class even when total count stays equal -> FAIL; granted baseline update -> PASS", () => {
    const dropBetaTest = (root: string): void => {
      // Remove BetaTest but keep a dummy test in beta? Better: replace BetaTest with OtherTest in beta
      // so surefire still has a report for beta and total executed count stays 2, but demo.BetaTest stopped running!
      rmSync(join(root, "beta", "src", "test", "java", "demo", "BetaTest.java"));
      writeFileSync(
        join(root, "beta", "src", "test", "java", "demo", "OtherTest.java"),
        [
          "package demo;",
          "",
          "import static org.junit.jupiter.api.Assertions.assertEquals;",
          "import org.junit.jupiter.api.Test;",
          "",
          "class OtherTest {",
          "  @Test",
          "  void beta() {",
          '    assertEquals("hello dev", Beta.greet("dev"));',
          "  }",
          "}",
          "",
        ].join("\n"),
      );
    };

    const blocked = run("ok-multi", undefined, { change: dropBetaTest });
    assert.notEqual(blocked.status, 0, blocked.out);
    const v = verdict(blocked, "maven:test-baseline");
    assert.equal(v.ok, false);
    assert.ok(
      v.reasons.some((m) => /base test class demo\.BetaTest did not execute/.test(m)),
      v.reasons.join("\n"),
    );

    const granted = run("ok-multi", undefined, {
      change: (root) => {
        dropBetaTest(root);
        writeFileSync(
          join(root, ".gauntlet", "coverage-baseline.json"),
          JSON.stringify(
            {
              missedLines: 0,
              missedBranches: 0,
              exclusions: [],
              skippedTests: 0,
              executedTests: 2,
              testClasses: ["demo.AlphaTest", "demo.OtherTest"],
            },
            null,
            2,
          ) + "\n",
        );
      },
      env: { POLICY_CHANGE_APPROVED: "1" },
    });
    assert.equal(granted.status, 0, granted.out);
    assert.equal(verdict(granted, "maven:test-baseline").ok, true);
  });

  it("test baseline: executed test count decrease -> FAIL", () => {
    const r = run(
      "ok-single",
      (root) => {
        writeFileSync(
          join(root, "src", "test", "java", "demo", "GreeterTest.java"),
          [
            "package demo;",
            "",
            "import static org.junit.jupiter.api.Assertions.assertEquals;",
            "import org.junit.jupiter.api.Test;",
            "",
            "class GreeterTest {",
            "  @Test",
            "  void greetsOne() {",
            '    assertEquals("hello a", Greeter.greet("a"));',
            "  }",
            "  @Test",
            "  void greetsTwo() {",
            '    assertEquals("hello b", Greeter.greet("b"));',
            "  }",
            "}",
            "",
          ].join("\n"),
        );
        writeFileSync(
          join(root, ".gauntlet", "coverage-baseline.json"),
          JSON.stringify(
            {
              missedLines: 0,
              missedBranches: 0,
              exclusions: [],
              skippedTests: 0,
              executedTests: 2,
              testClasses: ["demo.GreeterTest"],
            },
            null,
            2,
          ) + "\n",
        );
      },
      {
        change: (root) => {
          writeFileSync(
            join(root, "src", "test", "java", "demo", "GreeterTest.java"),
            [
              "package demo;",
              "",
              "import static org.junit.jupiter.api.Assertions.assertEquals;",
              "import org.junit.jupiter.api.Test;",
              "",
              "class GreeterTest {",
              "  @Test",
              "  void greetsOne() {",
              '    assertEquals("hello a", Greeter.greet("a"));',
              "  }",
              "}",
              "",
            ].join("\n"),
          );
        },
      },
    );
    assert.notEqual(r.status, 0, r.out);
    const v = verdict(r, "maven:test-baseline");
    assert.equal(v.ok, false);
    assert.ok(
      v.reasons.some((m) => /executed test count decreased: 1 < base baseline 2/.test(m)),
      v.reasons.join("\n"),
    );
  });
});
