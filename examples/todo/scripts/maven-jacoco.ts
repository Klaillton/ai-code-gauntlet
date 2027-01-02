/**
 * ADD-POLY S2 — JaCoCo coverage gate (absolute counts, diff >= 80%, uninstrumented classes,
 * no committed jacoco.xml, base-ref baseline).
 *
 * Anti-false-green rules this file owns:
 * - Pinned JaCoCo coordinate (0.8.13) runs via the runner's own Maven invocation; the PR's
 *   pom.xml JaCoCo config is never trusted.
 * - Missed lines and missed branches are absolute counts compared against
 *   `.gauntlet/coverage-baseline.json` read from the BASE ref (never percentage; diluting
 *   with trivial covered lines cannot mask new uncovered lines).
 * - New or modified executable Java lines in the git diff must have >= 80% line coverage.
 * - Every compiled class in target/classes (except package-info/module-info) must appear in
 *   jacoco.xml or match the BASE baseline's exclusions list.
 * - Any jacoco.xml versioned/committed in git is a hard FAIL.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import type { Adapter, AdapterResult } from "./adapter.js";
import { gitOutput } from "./changed-files.js";
import { matchGlob } from "./glob-match.js";
import { buildModules, type MavenModule } from "./maven.js";
import { policyChangeAllowed, repoPrefix, resolvePolicyBase } from "./policy-base.js";

export const JACOCO_VERSION = "0.8.13";
export const JACOCO_PREPARE_AGENT_GOAL = `org.jacoco:jacoco-maven-plugin:${JACOCO_VERSION}:prepare-agent`;
export const JACOCO_REPORT_GOAL = `org.jacoco:jacoco-maven-plugin:${JACOCO_VERSION}:report`;
export const COVERAGE_BASELINE_PATH = ".gauntlet/coverage-baseline.json";
export const DIFF_COVERAGE_MIN_PERCENT = 80;

export type CoverageBaseline = {
  missedLines: number;
  missedBranches: number;
  exclusions: string[];
  skippedTests: number;
  executedTests: number;
  testClasses: string[];
};

export type BaselineLoadResult =
  | { ok: true; baseline: CoverageBaseline; source: "base" | "head-granted" }
  | { ok: false; reason: string };

export type JacocoLine = {
  nr: number;
  mi: number;
  ci: number;
  mb: number;
  cb: number;
};

export type JacocoReport = {
  missedLines: number;
  coveredLines: number;
  missedBranches: number;
  coveredBranches: number;
  classes: Set<string>;
  /** Key: package-relative source path e.g. "demo/Greeter.java" -> line number -> line stats. */
  sourceFiles: Map<string, Map<number, JacocoLine>>;
};

export type DiffCoverageResult = {
  covered: number;
  missed: number;
  total: number;
  percent: number;
  uncoveredLines: string[];
};

export type JacocoCheckResult = {
  ok: boolean;
  missedLines: number;
  coveredLines: number;
  missedBranches: number;
  coveredBranches: number;
  diffCoverage: DiffCoverageResult;
  missingClasses: string[];
  versionedJacocoXml: string[];
  problems: string[];
};

function posix(path: string): string {
  return path.split(sep).join("/");
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.trim().length > 0)
  );
}

/** Validates and parses `.gauntlet/coverage-baseline.json`. */
export function parseCoverageBaseline(raw: string): CoverageBaseline | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { error: `invalid JSON in ${COVERAGE_BASELINE_PATH}: ${msg}` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { error: `${COVERAGE_BASELINE_PATH} must be a JSON object` };
  }
  const obj = parsed as Record<string, unknown>;
  if (!isNonNegInt(obj.missedLines)) {
    return {
      error: `${COVERAGE_BASELINE_PATH}: missedLines must be a non-negative integer`,
    };
  }
  if (!isNonNegInt(obj.missedBranches)) {
    return {
      error: `${COVERAGE_BASELINE_PATH}: missedBranches must be a non-negative integer`,
    };
  }
  if (obj.exclusions !== undefined && !isStringArray(obj.exclusions)) {
    return {
      error: `${COVERAGE_BASELINE_PATH}: exclusions must be an array of non-empty strings`,
    };
  }
  if (obj.skippedTests !== undefined && !isNonNegInt(obj.skippedTests)) {
    return {
      error: `${COVERAGE_BASELINE_PATH}: skippedTests must be a non-negative integer`,
    };
  }
  if (!isNonNegInt(obj.executedTests)) {
    return {
      error: `${COVERAGE_BASELINE_PATH}: executedTests must be a non-negative integer`,
    };
  }
  if (!isStringArray(obj.testClasses)) {
    return {
      error: `${COVERAGE_BASELINE_PATH}: testClasses must be an array of non-empty strings`,
    };
  }
  return {
    missedLines: obj.missedLines,
    missedBranches: obj.missedBranches,
    exclusions: obj.exclusions ?? [],
    skippedTests: obj.skippedTests ?? 0,
    executedTests: obj.executedTests,
    testClasses: obj.testClasses,
  };
}

function baselinesEqual(a: CoverageBaseline, b: CoverageBaseline): boolean {
  return (
    a.missedLines === b.missedLines &&
    a.missedBranches === b.missedBranches &&
    a.skippedTests === b.skippedTests &&
    a.executedTests === b.executedTests &&
    a.exclusions.length === b.exclusions.length &&
    a.exclusions.every((item, idx) => item === b.exclusions[idx]) &&
    a.testClasses.length === b.testClasses.length &&
    a.testClasses.every((item, idx) => item === b.testClasses[idx])
  );
}

/**
 * Loads `.gauntlet/coverage-baseline.json` from the BASE ref (fail closed).
 * Without a human policy grant, any modification or deletion in head is rejected and base wins.
 * With a human policy grant, a valid head baseline is accepted.
 */
export function loadCoverageBaseline(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): BaselineLoadResult {
  const base = resolvePolicyBase(root, env);
  if (!base.ok) {
    return {
      ok: false,
      reason: `cannot resolve policy base for ${COVERAGE_BASELINE_PATH}: ${base.reason} (fail closed)`,
    };
  }
  const prefix = repoPrefix(root) ?? "";
  const spec = `${base.ref}:${prefix}${COVERAGE_BASELINE_PATH}`;
  const granted = policyChangeAllowed(env).allowed;
  const baseRaw = gitOutput(root, ["show", spec]);
  const headPath = resolve(root, COVERAGE_BASELINE_PATH);
  const headRaw = existsSync(headPath) ? readFileSync(headPath, "utf8") : undefined;

  if (granted) {
    if (headRaw !== undefined) {
      const parsed = parseCoverageBaseline(headRaw);
      if ("error" in parsed) {
        return { ok: false, reason: parsed.error };
      }
      return { ok: true, baseline: parsed, source: "head-granted" };
    }
    if (baseRaw !== undefined) {
      const parsed = parseCoverageBaseline(baseRaw);
      if ("error" in parsed) {
        return { ok: false, reason: parsed.error };
      }
      return { ok: true, baseline: parsed, source: "base" };
    }
    return {
      ok: false,
      reason: `${COVERAGE_BASELINE_PATH} missing in both base (${base.ref}) and head (fail closed)`,
    };
  }

  if (baseRaw === undefined) {
    return {
      ok: false,
      reason: `${COVERAGE_BASELINE_PATH} missing in base ${base.ref} (fail closed)`,
    };
  }
  const baseParsed = parseCoverageBaseline(baseRaw);
  if ("error" in baseParsed) {
    return { ok: false, reason: `base ${base.ref}: ${baseParsed.error}` };
  }
  if (headRaw === undefined) {
    return {
      ok: false,
      reason: `${COVERAGE_BASELINE_PATH} deleted in head without policy grant (fail closed)`,
    };
  }
  const headParsed = parseCoverageBaseline(headRaw);
  if ("error" in headParsed) {
    return {
      ok: false,
      reason: `${COVERAGE_BASELINE_PATH} modified/corrupted in head without policy grant: ${headParsed.error}`,
    };
  }
  if (!baselinesEqual(baseParsed, headParsed)) {
    return {
      ok: false,
      reason: `${COVERAGE_BASELINE_PATH} modified in head without policy grant (fail closed)`,
    };
  }
  return { ok: true, baseline: baseParsed, source: "base" };
}

/** Finds any `jacoco.xml` versioned in the git index or HEAD tree (hard FAIL if any). */
export function findVersionedJacocoXml(root: string): {
  files: string[];
  error?: string;
} {
  const indexOut = gitOutput(root, ["ls-files", "-z"]);
  const headOut = gitOutput(root, ["ls-tree", "-r", "--name-only", "-z", "HEAD"]);
  if (indexOut === undefined && headOut === undefined) {
    return {
      files: [],
      error: "cannot run git ls-files/ls-tree to check for versioned jacoco.xml (fail closed)",
    };
  }
  const found = new Set<string>();
  for (const raw of [indexOut ?? "", headOut ?? ""]) {
    for (const path of raw.split("\0")) {
      if (path.length > 0 && basename(path) === "jacoco.xml") {
        found.add(path);
      }
    }
  }
  return { files: [...found].sort((a, b) => a.localeCompare(b)) };
}

function numAttr(tag: string, name: string): number {
  const value = new RegExp(String.raw`\s${name}="([^"]*)"`).exec(tag)?.[1];
  return value === undefined ? Number.NaN : Number(value);
}

function strAttr(tag: string, name: string): string {
  return new RegExp(String.raw`\s${name}="([^"]*)"`).exec(tag)?.[1] ?? "";
}

/** Parses a JaCoCo XML report into counters, class set, and per-sourcefile line coverage. */
export function parseJacocoXml(xml: string): JacocoReport | undefined {
  const reportStart = xml.indexOf("<report");
  const reportEnd = xml.lastIndexOf("</report>");
  if (reportStart === -1 || reportEnd === -1 || reportEnd < reportStart) {
    return undefined;
  }
  const classes = new Set<string>();
  const sourceFiles = new Map<string, Map<number, JacocoLine>>();

  for (const pkgMatch of xml.matchAll(/<package\b([^>]*)>([\s\S]*?)<\/package>/g)) {
    const pkgName = strAttr(pkgMatch[1] ?? "", "name");
    const pkgBody = pkgMatch[2] ?? "";
    for (const clsMatch of pkgBody.matchAll(/<class\b([^>]*)>/g)) {
      const name = strAttr(clsMatch[1] ?? "", "name");
      if (name.length > 0) {
        classes.add(name);
      }
    }
    for (const sfMatch of pkgBody.matchAll(/<sourcefile\b([^>]*)>([\s\S]*?)<\/sourcefile>/g)) {
      const sfName = strAttr(sfMatch[1] ?? "", "name");
      const sfBody = sfMatch[2] ?? "";
      if (sfName.length === 0) {
        continue;
      }
      const key = pkgName.length > 0 ? `${pkgName}/${sfName}` : sfName;
      const lines = new Map<number, JacocoLine>();
      for (const lineMatch of sfBody.matchAll(/<line\b([^>]*?)\/>/g)) {
        const attrs = lineMatch[1] ?? "";
        const nr = numAttr(attrs, "nr");
        const mi = numAttr(attrs, "mi");
        const ci = numAttr(attrs, "ci");
        const mb = numAttr(attrs, "mb");
        const cb = numAttr(attrs, "cb");
        if (![nr, mi, ci, mb, cb].some(Number.isNaN)) {
          lines.set(nr, { nr, mi, ci, mb, cb });
        }
      }
      sourceFiles.set(key, lines);
    }
  }

  // Report-level counters appear after the last </package> (or <report ...>) and before </report>.
  const lastPkgEnd = xml.lastIndexOf("</package>");
  const tailStart = lastPkgEnd !== -1 ? lastPkgEnd + "</package>".length : reportStart;
  const tail = xml.slice(tailStart, reportEnd);
  let missedLines = 0;
  let coveredLines = 0;
  let missedBranches = 0;
  let coveredBranches = 0;
  for (const counterMatch of tail.matchAll(/<counter\b([^>]*?)\/>/g)) {
    const attrs = counterMatch[1] ?? "";
    const type = strAttr(attrs, "type");
    const missed = numAttr(attrs, "missed");
    const covered = numAttr(attrs, "covered");
    if (Number.isNaN(missed) || Number.isNaN(covered)) {
      return undefined;
    }
    if (type === "LINE") {
      missedLines = missed;
      coveredLines = covered;
    } else if (type === "BRANCH") {
      missedBranches = missed;
      coveredBranches = covered;
    }
  }

  return {
    missedLines,
    coveredLines,
    missedBranches,
    coveredBranches,
    classes,
    sourceFiles,
  };
}

/** Checks if an internal class name (e.g. "demo/Generated") matches any base exclusion. */
export function isExcludedClass(className: string, exclusions: readonly string[]): boolean {
  const dotted = className.replaceAll("/", ".");
  for (const pattern of exclusions) {
    const normalized = pattern.replace(/\.class$/, "");
    const asSlash = normalized.replaceAll(".", "/");
    if (
      className === normalized ||
      className === asSlash ||
      dotted === normalized ||
      matchGlob(className, normalized) ||
      matchGlob(className, asSlash)
    ) {
      return true;
    }
  }
  return false;
}

function walkClasses(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...walkClasses(full));
    } else if (full.endsWith(".class")) {
      out.push(full);
    }
  }
  return out;
}

function isDescriptorClass(relClass: string): boolean {
  return relClass.endsWith("package-info") || relClass.endsWith("module-info");
}

/**
 * Parses unified diff output (`git diff -U0`) into a map of repo-relative file path -> set of
 * added/modified 1-based line numbers in the new file.
 */
export function parseDiffAddedLines(diffText: string): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>();
  let currentFile: string | undefined;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target === "/dev/null") {
        currentFile = undefined;
      } else {
        currentFile = target.startsWith("b/") ? target.slice(2) : target;
      }
      continue;
    }
    if (!currentFile || !line.startsWith("@@ ")) {
      continue;
    }
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match) {
      continue;
    }
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (count <= 0) {
      continue;
    }
    let set = result.get(currentFile);
    if (!set) {
      set = new Set<number>();
      result.set(currentFile, set);
    }
    for (let nr = start; nr < start + count; nr += 1) {
      set.add(nr);
    }
  }
  return result;
}

/** Computes added/modified Java lines against the policy base (including local untracked files). */
export function changedJavaLines(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): { lines: Map<string, Set<number>>; error?: string } {
  const base = resolvePolicyBase(root, env);
  if (!base.ok) {
    return {
      lines: new Map(),
      error: `cannot resolve base for diff coverage: ${base.reason}`,
    };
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
  if (diffText === undefined) {
    return {
      lines: new Map(),
      error: `git diff failed for range ${base.range}`,
    };
  }
  const lines = parseDiffAddedLines(diffText);

  // Include untracked .java files on local runs (all lines are new).
  const topLevel = gitOutput(root, ["rev-parse", "--show-toplevel"])?.trim() ?? root;
  const untrackedOut = gitOutput(topLevel, [
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
    "--",
    "*.java",
  ]);
  if (untrackedOut) {
    for (const rel of untrackedOut.split("\0").filter((p) => p.length > 0)) {
      const abs = resolve(topLevel, rel);
      if (!existsSync(abs)) {
        continue;
      }
      const lineCount = readFileSync(abs, "utf8").split(/\r?\n/).length;
      const set = lines.get(rel) ?? new Set<number>();
      for (let nr = 1; nr <= lineCount; nr += 1) {
        set.add(nr);
      }
      lines.set(rel, set);
    }
  }
  return { lines };
}

/** Computes line coverage on added/modified executable Java lines in main sources. */
export function computeDiffCoverage(
  prefix: string,
  modules: readonly MavenModule[],
  reports: ReadonlyMap<string, JacocoReport>,
  changedLines: ReadonlyMap<string, ReadonlySet<number>>,
): DiffCoverageResult {
  const built = buildModules([...modules]);
  let covered = 0;
  let missed = 0;
  const uncoveredLines: string[] = [];

  for (const [repoRel, lineSet] of changedLines.entries()) {
    const normalized = repoRel.replaceAll("\\", "/");
    if (prefix.length > 0 && !normalized.startsWith(prefix)) {
      continue;
    }
    const treeRel = prefix.length > 0 ? normalized.slice(prefix.length) : normalized;
    for (const module of built) {
      const mainRoot = module.dir === "." ? "src/main/java/" : `${module.dir}/src/main/java/`;
      if (!treeRel.startsWith(mainRoot) || !treeRel.endsWith(".java")) {
        continue;
      }
      const sourceRel = treeRel.slice(mainRoot.length);
      const report = reports.get(module.dir);
      const fileLines = report?.sourceFiles.get(sourceRel);
      if (!fileLines) {
        continue;
      }
      const sorted = [...lineSet].sort((a, b) => a - b);
      for (const nr of sorted) {
        const stat = fileLines.get(nr);
        if (!stat) {
          continue;
        }
        if (stat.ci > 0) {
          covered += 1;
        } else if (stat.mi > 0) {
          missed += 1;
          uncoveredLines.push(`${treeRel}:${nr}`);
        }
      }
    }
  }

  const total = covered + missed;
  const percent = total === 0 ? 100 : (covered / total) * 100;
  return { covered, missed, total, percent, uncoveredLines };
}

/** Runs all S2 JaCoCo checks across the staged reactor modules. */
export function checkJacocoCoverage(
  root: string,
  stage: string,
  modules: readonly MavenModule[],
  baseline: CoverageBaseline,
  env: NodeJS.ProcessEnv = process.env,
): JacocoCheckResult {
  const problems: string[] = [];
  const versioned = findVersionedJacocoXml(root);
  if (versioned.error) {
    problems.push(versioned.error);
  }
  for (const file of versioned.files) {
    problems.push(
      `versioned jacoco.xml committed in git: ${file} (fail closed; never commit coverage reports)`,
    );
  }

  const built = buildModules([...modules]);
  const reports = new Map<string, JacocoReport>();
  const missingClasses: string[] = [];
  let missedLines = 0;
  let coveredLines = 0;
  let missedBranches = 0;
  let coveredBranches = 0;

  for (const module of built) {
    const modDir = resolve(stage, module.dir);
    const jacocoPath = join(modDir, "target", "site", "jacoco", "jacoco.xml");
    if (!existsSync(jacocoPath)) {
      problems.push(`module ${module.dir}: missing jacoco.xml report (fail closed)`);
      continue;
    }
    const report = parseJacocoXml(readFileSync(jacocoPath, "utf8"));
    if (!report) {
      problems.push(`module ${module.dir}: unreadable jacoco.xml report (fail closed)`);
      continue;
    }
    reports.set(module.dir, report);
    missedLines += report.missedLines;
    coveredLines += report.coveredLines;
    missedBranches += report.missedBranches;
    coveredBranches += report.coveredBranches;

    const classesDir = join(modDir, "target", "classes");
    for (const classFile of walkClasses(classesDir)) {
      const relClass = posix(relative(classesDir, classFile)).replace(/\.class$/, "");
      if (isDescriptorClass(relClass)) {
        continue;
      }
      if (!report.classes.has(relClass) && !isExcludedClass(relClass, baseline.exclusions)) {
        missingClasses.push(`${module.dir}:${relClass}`);
        problems.push(
          `module ${module.dir}: compiled class ${relClass} missing from jacoco.xml and not in base exclusions`,
        );
      }
    }
  }

  if (missedLines > baseline.missedLines) {
    problems.push(
      `missed lines increased: ${missedLines} > base baseline ${baseline.missedLines} (absolute count must not rise)`,
    );
  }
  if (missedBranches > baseline.missedBranches) {
    problems.push(
      `missed branches increased: ${missedBranches} > base baseline ${baseline.missedBranches} (absolute count must not rise)`,
    );
  }

  const diff = changedJavaLines(root, env);
  if (diff.error) {
    problems.push(diff.error);
  }
  const prefix = repoPrefix(root) ?? "";
  const diffCoverage = computeDiffCoverage(prefix, modules, reports, diff.lines);
  if (
    diffCoverage.total > 0 &&
    diffCoverage.covered * 100 < DIFF_COVERAGE_MIN_PERCENT * diffCoverage.total
  ) {
    const sample = diffCoverage.uncoveredLines.slice(0, 10).join(", ");
    problems.push(
      `diff line coverage ${diffCoverage.percent.toFixed(1)}% (${diffCoverage.covered}/${diffCoverage.total}) is below ${DIFF_COVERAGE_MIN_PERCENT}% minimum; uncovered: ${sample}`,
    );
  }

  return {
    ok: problems.length === 0,
    missedLines,
    coveredLines,
    missedBranches,
    coveredBranches,
    diffCoverage,
    missingClasses,
    versionedJacocoXml: versioned.files,
    problems,
  };
}

/** Adapter for `maven:jacoco` capability. */
export function jacocoAdapter(
  root: string,
  stage: string,
  modules: readonly MavenModule[],
  baselineResult: BaselineLoadResult,
  sink: JacocoCheckResult[],
  env: NodeJS.ProcessEnv = process.env,
): Adapter {
  return {
    capability: "maven:jacoco",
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
      const checked = checkJacocoCoverage(root, stage, modules, baselineResult.baseline, env);
      sink.push(checked);
      const total = checked.coveredLines + checked.missedLines;
      return {
        ran: true,
        total,
        metric: checked.problems.length,
        detail: checked.problems,
      };
    },
    accept: (result) =>
      result.metric === 0 ? undefined : `maven:jacoco: ${result.metric} coverage violation(s)`,
  };
}
