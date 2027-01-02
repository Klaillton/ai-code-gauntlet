/**
 * ADD-POLY S2 — Java no-cheat + test-count / test-class baseline gates.
 *
 * Anti-false-green rules this file owns:
 * - Primary guarantee for Java no-cheat comes from surefire/failsafe XML reports produced by
 *   the gate's own Maven command: skipped tests must NOT increase compared to base.
 * - No Assumptions allowlist for Testcontainers (without Docker, it stays red).
 * - Cheat patterns in the Java git diff (@Disabled, @Ignore, Assumptions.*, etc.) emit
 *   warnings only (not the primary gate guarantee).
 * - Test count & test-class baseline: executed test count must NOT decrease vs base, 0
 *   executed tests is FAIL, and every test class in base's baseline must execute unless
 *   updated under a human policy grant.
 */
import process from "node:process";
import type { Adapter, AdapterResult } from "./adapter.js";
import { gitOutput } from "./changed-files.js";
import type { ModuleTests } from "./maven.js";
import type { BaselineLoadResult, CoverageBaseline } from "./maven-jacoco.js";
import { resolvePolicyBase } from "./policy-base.js";

export type JavaCheatWarning = {
  file: string;
  line: number;
  pattern: string;
  snippet: string;
};

export type NoCheatJavaResult = {
  ok: boolean;
  skippedTests: number;
  baselineSkippedTests: number;
  warnings: JavaCheatWarning[];
  problems: string[];
};

export type TestBaselineResult = {
  ok: boolean;
  executedTests: number;
  baselineExecutedTests: number;
  executedClasses: string[];
  missingBaseClasses: string[];
  problems: string[];
};

export const JAVA_CHEAT_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: "@Disabled", re: /@Disabled\b/ },
  { name: "@Ignore", re: /@Ignore\b/ },
  {
    name: "Assumptions",
    re: /\bAssumptions\s*\.\s*(?:assumeTrue|assumeFalse|assumingThat|abort)\b/,
  },
  {
    name: "Assume",
    re: /\bAssume\s*\.\s*(?:assumeTrue|assumeFalse|assumeNotNull|assumeNoException|assumeThat)\b/,
  },
  {
    name: "conditional-test-annotation",
    re: /@(?:EnabledIf|DisabledIf|EnabledOnOs|DisabledOnOs|EnabledOnJre|DisabledOnJre|EnabledForJreRange|DisabledForJreRange|EnabledIfSystemProperty|DisabledIfSystemProperty|EnabledIfEnvironmentVariable|DisabledIfEnvironmentVariable)\b/,
  },
];

/** Scans added lines in a unified diff (`git diff -U0`) of Java files for cheat patterns (warnings only). */
export function scanJavaDiffLinesForCheats(diffText: string): JavaCheatWarning[] {
  const warnings: JavaCheatWarning[] = [];
  let currentFile: string | undefined;
  let currentLine = 0;

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      currentFile =
        target === "/dev/null" ? undefined : target.startsWith("b/") ? target.slice(2) : target;
      continue;
    }
    if (line.startsWith("@@ ")) {
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      currentLine = match ? Number(match[1]) : 0;
      continue;
    }
    if (!currentFile || !currentFile.endsWith(".java")) {
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      const text = line.slice(1);
      for (const { name, re } of JAVA_CHEAT_PATTERNS) {
        if (re.test(text)) {
          warnings.push({
            file: currentFile,
            line: currentLine,
            pattern: name,
            snippet: text.trim().slice(0, 120),
          });
        }
      }
      currentLine += 1;
    } else if (!line.startsWith("-") && !line.startsWith("\\")) {
      currentLine += 1;
    }
  }
  return warnings;
}

/** Scans the Java git diff against base for cheat patterns (emits warnings only). */
export function scanJavaDiffCheatWarnings(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): JavaCheatWarning[] {
  const base = resolvePolicyBase(root, env);
  if (!base.ok) {
    return [];
  }
  let diffText: string | undefined;
  if (base.sep === "...") {
    const mb = gitOutput(root, ["merge-base", base.ref, "HEAD"])?.trim();
    if (mb && mb.length > 0) {
      diffText = gitOutput(root, ["diff", "-U0", "--no-color", mb, "--", "*.java"]);
    }
  }
  if (diffText === undefined) {
    diffText = gitOutput(root, ["diff", "-U0", "--no-color", base.range, "--", "*.java"]);
  }
  return diffText ? scanJavaDiffLinesForCheats(diffText) : [];
}

/**
 * Checks Java no-cheat:
 * - Primary guarantee: skipped test count in surefire/failsafe reports must NOT increase vs base.
 * - Diff patterns emit warnings only.
 */
export function checkNoCheatJava(
  root: string,
  tests: readonly ModuleTests[],
  baseline: CoverageBaseline,
  env: NodeJS.ProcessEnv = process.env,
): NoCheatJavaResult {
  const suites = tests.flatMap((mod) => mod.suites);
  const skippedTests = suites.reduce((sum, s) => sum + s.skipped, 0);
  const warnings = scanJavaDiffCheatWarnings(root, env);
  const problems: string[] = [];
  if (skippedTests > baseline.skippedTests) {
    problems.push(
      `skipped tests increased: ${skippedTests} > base baseline ${baseline.skippedTests} (surefire/failsafe; no Assumptions allowlist)`,
    );
  }
  return {
    ok: problems.length === 0,
    skippedTests,
    baselineSkippedTests: baseline.skippedTests,
    warnings,
    problems,
  };
}

/**
 * Checks test count & test-class baseline:
 * - 0 executed tests -> FAIL.
 * - Executed test count < base baseline -> FAIL.
 * - Any test class in base baseline that did not execute -> FAIL (requires policy grant).
 */
export function checkTestBaseline(
  tests: readonly ModuleTests[],
  baseline: CoverageBaseline,
): TestBaselineResult {
  const suites = tests.flatMap((mod) => mod.suites);
  const executedTests = suites.reduce((sum, s) => sum + Math.max(0, s.tests - s.skipped), 0);
  const executedClassesSet = new Set<string>();
  for (const suite of suites) {
    if (suite.tests - suite.skipped > 0) {
      executedClassesSet.add(suite.name);
    }
  }
  const executedClasses = [...executedClassesSet].sort((a, b) => a.localeCompare(b));
  const missingBaseClasses: string[] = [];
  const problems: string[] = [];

  if (executedTests <= 0) {
    problems.push("0 executed tests in surefire/failsafe reports (fail closed)");
  }
  if (executedTests < baseline.executedTests) {
    problems.push(
      `executed test count decreased: ${executedTests} < base baseline ${baseline.executedTests}`,
    );
  }
  for (const cls of baseline.testClasses) {
    if (!executedClassesSet.has(cls)) {
      missingBaseClasses.push(cls);
      problems.push(
        `base test class ${cls} did not execute (requires policy grant to update .gauntlet/coverage-baseline.json)`,
      );
    }
  }

  return {
    ok: problems.length === 0,
    executedTests,
    baselineExecutedTests: baseline.executedTests,
    executedClasses,
    missingBaseClasses,
    problems,
  };
}

/** Adapter for `maven:no-cheat-java` capability. */
export function noCheatJavaAdapter(
  root: string,
  stage: string,
  tests: readonly ModuleTests[],
  baselineResult: BaselineLoadResult,
  warningsSink: JavaCheatWarning[],
  env: NodeJS.ProcessEnv = process.env,
): Adapter {
  return {
    capability: "maven:no-cheat-java",
    args: [],
    cwd: stage,
    parser: (): AdapterResult => {
      if (!baselineResult.ok) {
        return {
          ran: true,
          total: 1,
          metric: 1,
          detail: [baselineResult.reason],
        };
      }
      const checked = checkNoCheatJava(root, tests, baselineResult.baseline, env);
      warningsSink.push(...checked.warnings);
      const totalSuites = tests.reduce((sum, m) => sum + m.suites.length, 0);
      return {
        ran: true,
        total: Math.max(1, totalSuites),
        metric: checked.problems.length,
        detail: checked.problems,
      };
    },
    accept: (result) =>
      result.metric === 0
        ? undefined
        : `maven:no-cheat-java: ${result.metric} no-cheat violation(s)`,
  };
}

/** Adapter for `maven:test-baseline` capability. */
export function testBaselineAdapter(
  stage: string,
  tests: readonly ModuleTests[],
  baselineResult: BaselineLoadResult,
): Adapter {
  return {
    capability: "maven:test-baseline",
    args: [],
    cwd: stage,
    parser: (): AdapterResult => {
      if (!baselineResult.ok) {
        return {
          ran: true,
          total: 1,
          metric: 1,
          detail: [baselineResult.reason],
        };
      }
      const checked = checkTestBaseline(tests, baselineResult.baseline);
      return {
        ran: true,
        total: checked.executedTests,
        metric: checked.problems.length,
        detail: checked.problems,
      };
    },
    accept: (result) =>
      result.metric === 0
        ? undefined
        : `maven:test-baseline: ${result.metric} test baseline violation(s)`,
  };
}
