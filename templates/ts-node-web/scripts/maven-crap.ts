/**
 * ADD-POLY S3 — CRAP from JaCoCo on changed main methods.
 *
 * Uncle Bob: C² × (1 − coverage)³ + C, max 8. Coverage is the method's JaCoCo
 * line ratio (0..1), not a percentage from the pom. A diff with no changed main
 * method is a differential skip (the base commit was already gated).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import type { Adapter, AdapterResult } from "./adapter.js";
import { changedJavaLines, parseJacocoXml, type JacocoLine } from "./maven-jacoco.js";
import { buildModules, type MavenModule } from "./maven.js";

export const CRAP_MAX = 8;

/** Same formula as `crapScore` in crap.ts. Kept local so the maven runner does not import TypeScript. */
export function javaCrapScore(complexity: number, coverageRatio: number): number {
  const cov = Math.min(1, Math.max(0, coverageRatio));
  const gap = 1 - cov;
  return complexity * complexity * gap * gap * gap + complexity;
}

export type JavaMethod = {
  name: string;
  line: number;
  endLine: number;
  complexity: number;
};

const DECISION = /\b(if|for|while|catch|case)\b|&&|\|\||\?(?!\s*(?:extends|super|>))/g;

/** A `{` after one of these is a statement, not a method. */
const NOT_METHOD = new Set(["if", "for", "while", "catch", "switch", "synchronized", "try"]);

/** Masks comments and strings with spaces. Unclosed comment or string is unreadable. */
export function maskJava(source: string): string | undefined {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const rest = source.slice(i);
    if (rest.startsWith('"""')) {
      const end = source.indexOf('"""', i + 3);
      if (end === -1) {
        return undefined;
      }
      out += blank(source.slice(i, end + 3));
      i = end + 3;
      continue;
    }
    const ch = source[i]!;
    if (ch === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i);
      const stop = end === -1 ? source.length : end;
      out += blank(source.slice(i, stop));
      i = stop;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) {
        return undefined;
      }
      out += blank(source.slice(i, end + 2));
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === "\\") {
          j += 2;
          continue;
        }
        if (source[j] === "\n") {
          return undefined;
        }
        if (source[j] === ch) {
          break;
        }
        j += 1;
      }
      if (j >= source.length) {
        return undefined;
      }
      out += blank(source.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function blank(text: string): string {
  return text.replace(/[^\n]/g, " ");
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === "\n") {
      line += 1;
    }
  }
  return line;
}

function matchingClose(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === "{") {
      depth += 1;
    } else if (text[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function signatureParen(masked: string, brace: number): number {
  let i = brace - 1;
  while (i >= 0 && /\s/.test(masked[i]!)) {
    i -= 1;
  }
  while (i >= 0 && masked[i] !== ")" && masked[i] !== "{" && masked[i] !== ";") {
    i -= 1;
  }
  return masked[i] === ")" ? i : -1;
}

function openParen(masked: string, closeParen: number): number {
  let depth = 0;
  for (let i = closeParen; i >= 0; i -= 1) {
    if (masked[i] === ")") {
      depth += 1;
    } else if (masked[i] === "(") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function methodName(masked: string, closeParen: number): string {
  const open = openParen(masked, closeParen);
  if (open < 0) {
    return "anonymous";
  }
  let i = open - 1;
  while (i >= 0 && /\s/.test(masked[i]!)) {
    i -= 1;
  }
  const end = i;
  while (i >= 0 && /[A-Za-z0-9_$]/.test(masked[i]!)) {
    i -= 1;
  }
  const name = masked.slice(i + 1, end + 1);
  return name.length > 0 ? name : "anonymous";
}

function decisionCount(body: string): number {
  return [...body.matchAll(DECISION)].length;
}

/**
 * Methods and constructors. A `{` whose signature ends in `)` is a method.
 * Class, static, and instance initializers are not. Unreadable source is undefined.
 */
export function javaMethods(source: string): JavaMethod[] | undefined {
  const masked = maskJava(source);
  if (masked === undefined) {
    return undefined;
  }
  const methods: JavaMethod[] = [];
  for (let i = 0; i < masked.length; i += 1) {
    if (masked[i] !== "{") {
      continue;
    }
    const paren = signatureParen(masked, i);
    if (paren < 0) {
      continue;
    }
    const end = matchingClose(masked, i);
    if (end < 0) {
      return undefined;
    }
    const name = methodName(masked, paren);
    if (NOT_METHOD.has(name)) {
      continue;
    }
    methods.push({
      name,
      line: lineOf(masked, paren),
      endLine: lineOf(masked, end),
      complexity: 1 + decisionCount(masked.slice(i, end + 1)),
    });
    i = end;
  }
  return methods;
}

/** JaCoCo line ratio for a method. No executable lines in range counts as fully covered. */
export function methodCoverage(
  lines: ReadonlyMap<number, JacocoLine> | undefined,
  start: number,
  end: number,
): number | undefined {
  if (!lines) {
    return undefined;
  }
  let covered = 0;
  let missed = 0;
  for (const [nr, stat] of lines) {
    if (nr < start || nr > end) {
      continue;
    }
    covered += stat.ci;
    missed += stat.mi;
  }
  const total = covered + missed;
  return total === 0 ? 1 : covered / total;
}

export type ChangedMain = {
  moduleDir: string;
  sourceRel: string;
  lines: ReadonlySet<number>;
};

/** Changed `src/main/java` files against the policy base, per reactor module. */
export function changedMainFiles(
  root: string,
  modules: readonly MavenModule[],
  env: NodeJS.ProcessEnv = process.env,
): { files: ChangedMain[]; error?: string } {
  const diff = changedJavaLines(root, env);
  if (diff.error) {
    return { files: [], error: diff.error };
  }
  const built = buildModules([...modules]);
  const files: ChangedMain[] = [];
  for (const [repoRel, lineSet] of diff.lines) {
    const normalized = repoRel.replaceAll("\\", "/");
    for (const module of built) {
      const mainRoot = module.dir === "." ? "src/main/java/" : `${module.dir}/src/main/java/`;
      if (!normalized.startsWith(mainRoot) || !normalized.endsWith(".java")) {
        continue;
      }
      files.push({
        moduleDir: module.dir,
        sourceRel: normalized.slice(mainRoot.length),
        lines: lineSet,
      });
    }
  }
  return { files };
}

export function classNameOf(sourceRel: string): string | undefined {
  if (!sourceRel.endsWith(".java")) {
    return undefined;
  }
  const bare = sourceRel.slice(0, -".java".length);
  const base = bare.split("/").at(-1) ?? bare;
  if (base === "package-info" || base === "module-info") {
    return undefined;
  }
  return bare.replaceAll("/", ".");
}

export type CrapViolation = {
  file: string;
  name: string;
  line: number;
  complexity: number;
  coverage: number;
  crap: number;
};

export function violationsForSource(
  label: string,
  source: string,
  changed: ReadonlySet<number>,
  jacocoLines: ReadonlyMap<number, JacocoLine> | undefined,
): { violations: CrapViolation[]; error?: string; scored: number } {
  const methods = javaMethods(source);
  if (!methods) {
    return { violations: [], scored: 0, error: `${label}: unreadable Java (fail closed)` };
  }
  const scored = methods.filter((method) => overlaps(method.line, method.endLine, changed));
  const violations: CrapViolation[] = [];
  for (const method of scored) {
    const coverage = methodCoverage(jacocoLines, method.line, method.endLine);
    if (coverage === undefined) {
      return {
        violations: [],
        scored: scored.length,
        error: `${label}: no JaCoCo lines for ${method.name} (fail closed)`,
      };
    }
    const crap = javaCrapScore(method.complexity, coverage);
    if (crap > CRAP_MAX) {
      violations.push({
        file: label,
        name: method.name,
        line: method.line,
        complexity: method.complexity,
        coverage,
        crap,
      });
    }
  }
  return { violations, scored: scored.length };
}

function overlaps(start: number, end: number, lines: ReadonlySet<number>): boolean {
  for (const nr of lines) {
    if (nr >= start && nr <= end) {
      return true;
    }
  }
  return false;
}

function violationMessage(row: CrapViolation): string {
  return (
    `maven:crap: ${row.file}:${row.line} ${row.name} CRAP ${row.crap.toFixed(2)} exceeds max ${CRAP_MAX} ` +
    `(complexity ${row.complexity}, line coverage ${(row.coverage * 100).toFixed(0)}%)`
  );
}

/** Adapter for `maven:crap`. Differential: no changed main method scores nothing and passes. */
export function crapAdapter(
  root: string,
  stage: string,
  modules: readonly MavenModule[],
  env: NodeJS.ProcessEnv = process.env,
): Adapter {
  return {
    capability: "maven:crap",
    args: [],
    cwd: stage,
    parser: (): AdapterResult => {
      const changed = changedMainFiles(root, modules, env);
      if (changed.error) {
        return { ran: true, total: 1, metric: 1, detail: [changed.error] };
      }
      const detail: string[] = [];
      const violations: CrapViolation[] = [];
      let scored = 0;
      for (const file of changed.files) {
        const sourcePath = join(
          stage,
          file.moduleDir === "." ? "" : file.moduleDir,
          "src",
          "main",
          "java",
          file.sourceRel,
        );
        let source: string;
        try {
          source = readFileSync(sourcePath, "utf8");
        } catch {
          detail.push(
            `${file.sourceRel}: changed main source missing from the stage (fail closed)`,
          );
          continue;
        }
        const xmlPath = join(
          stage,
          file.moduleDir === "." ? "" : file.moduleDir,
          "target",
          "site",
          "jacoco",
          "jacoco.xml",
        );
        let jacocoLines: Map<number, JacocoLine> | undefined;
        try {
          const report = parseJacocoXml(readFileSync(xmlPath, "utf8"));
          jacocoLines = report?.sourceFiles.get(file.sourceRel);
        } catch {
          jacocoLines = undefined;
        }
        const judged = violationsForSource(file.sourceRel, source, file.lines, jacocoLines);
        if (judged.error) {
          detail.push(judged.error);
          continue;
        }
        scored += judged.scored;
        for (const row of judged.violations) {
          violations.push(row);
          detail.push(violationMessage(row));
        }
      }
      if (scored === 0 && detail.length === 0) {
        console.info("maven:crap: no changed main methods; differential skip");
        return { ran: true, total: 1, metric: 0, detail: [] };
      }
      return {
        ran: true,
        total: Math.max(scored, detail.length > 0 ? 1 : 0),
        metric: detail.length,
        detail,
      };
    },
    accept: (result) =>
      result.metric === 0 ? undefined : `maven:crap: ${result.metric} CRAP violation(s)`,
  };
}
