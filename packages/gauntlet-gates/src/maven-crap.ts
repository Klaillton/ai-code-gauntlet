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
import { repoPrefix } from "./policy-base.js";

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

const TYPE_DECL_RE = /(?:^|[^\w$.@])(class|interface|enum|record)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/;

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

function skipTypeArgsBackward(text: string, from: number): number {
  let i = from;
  while (i >= 0 && /\s/.test(text[i]!)) {
    i -= 1;
  }
  if (i < 0 || text[i] !== ">") {
    return i;
  }
  let depth = 0;
  while (i >= 0) {
    if (text[i] === ">") {
      depth += 1;
    } else if (text[i] === "<") {
      depth -= 1;
      if (depth === 0) {
        return i - 1;
      }
    }
    i -= 1;
  }
  return -1;
}

function isAnonymousClassHeader(header: string): boolean {
  let close = header.length - 1;
  while (close >= 0 && /\s/.test(header[close]!)) {
    close -= 1;
  }
  if (close < 0 || header[close] !== ")") {
    return false;
  }
  const open = openParen(header, close);
  if (open < 0) {
    return false;
  }
  let i = skipTypeArgsBackward(header, open - 1);
  while (i >= 0 && /\s/.test(header[i]!)) {
    i -= 1;
  }
  const typeEnd = i;
  while (i >= 0 && /[A-Za-z0-9_$.\s]/.test(header[i]!)) {
    if (/\s/.test(header[i]!)) {
      const before = header.slice(0, i).trimEnd();
      if (/\bnew$/.test(before)) {
        return typeEnd > i;
      }
      if (!before.endsWith(".")) {
        break;
      }
    }
    i -= 1;
  }
  const prefix = header.slice(0, i + 1).trimEnd();
  return /\bnew$/.test(prefix) && typeEnd > i;
}

function methodSignatureInHeader(
  header: string,
): { name: string; parenOffset: number } | undefined {
  let close = header.length - 1;
  while (close >= 0 && header[close] !== ")") {
    close -= 1;
  }
  if (close < 0) {
    return undefined;
  }
  const after = header.slice(close + 1).trim();
  if (after.length > 0 && !/^throws\b/.test(after)) {
    return undefined;
  }
  const open = openParen(header, close);
  if (open < 0) {
    return undefined;
  }
  let i = open - 1;
  while (i >= 0 && /\s/.test(header[i]!)) {
    i -= 1;
  }
  const end = i;
  while (i >= 0 && /[A-Za-z0-9_$]/.test(header[i]!)) {
    i -= 1;
  }
  const name = header.slice(i + 1, end + 1);
  if (name.length === 0 || NOT_METHOD.has(name)) {
    return undefined;
  }
  let beforeName = i;
  while (beforeName >= 0 && /\s/.test(header[beforeName]!)) {
    beforeName -= 1;
  }
  if (beforeName >= 0 && header[beforeName] === "@") {
    return undefined;
  }
  return { name, parenOffset: close };
}

function compactConstructorName(header: string, recordName: string): number | undefined {
  const match = /([A-Za-z_$][A-Za-z0-9_$]*)\s*$/.exec(header);
  if (!match || match[1] !== recordName) {
    return undefined;
  }
  return match.index;
}

function decisionCount(
  body: string,
  nestedRanges: readonly [number, number][],
  base: number,
): number {
  if (nestedRanges.length === 0) {
    return [...body.matchAll(DECISION)].length;
  }
  let stripped = "";
  let cursor = base;
  for (const [start, end] of nestedRanges) {
    if (start > cursor) {
      stripped += body.slice(cursor - base, start - base);
    }
    cursor = Math.max(cursor, end + 1);
  }
  if (cursor < base + body.length) {
    stripped += body.slice(cursor - base);
  }
  return [...stripped.matchAll(DECISION)].length;
}

type BraceScope =
  | { kind: "type"; name: string; start: number; parenDepth: number }
  | { kind: "record"; name: string; start: number; parenDepth: number }
  | { kind: "anon"; start: number; parenDepth: number }
  | {
      kind: "method";
      name: string;
      line: number;
      start: number;
      parenDepth: number;
      nestedRanges: [number, number][];
    }
  | { kind: "block"; start: number; parenDepth: number };

function enclosingMethod(
  stack: readonly BraceScope[],
): Extract<BraceScope, { kind: "method" }> | undefined {
  for (let idx = stack.length - 1; idx >= 0; idx -= 1) {
    const frame = stack[idx]!;
    if (frame.kind === "method") {
      return frame;
    }
  }
  return undefined;
}

/**
 * Methods and constructors (including record compact constructors and methods inside
 * anonymous classes). Type bodies, static/instance initializers, and statements are not.
 * Unreadable source or unbalanced braces is undefined (fail closed).
 */
export function javaMethods(source: string): JavaMethod[] | undefined {
  const masked = maskJava(source);
  if (masked === undefined) {
    return undefined;
  }
  const methods: JavaMethod[] = [];
  const stack: BraceScope[] = [];
  let parenDepth = 0;
  let stmtStart = 0;

  for (let i = 0; i < masked.length; i += 1) {
    const ch = masked[i]!;
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth < 0) {
        return undefined;
      }
      continue;
    }
    const scopeParen = stack.at(-1)?.parenDepth ?? 0;
    if (ch === ";" && parenDepth === scopeParen) {
      stmtStart = i + 1;
      continue;
    }
    if (ch === "{") {
      const header = masked.slice(stmtStart, i);
      const top = stack.at(-1);
      const typeMatch = TYPE_DECL_RE.exec(header);
      if (typeMatch) {
        const kw = typeMatch[1]!;
        const typeName = typeMatch[2]!;
        stack.push({
          kind: kw === "record" ? "record" : "type",
          name: typeName,
          start: i,
          parenDepth,
        });
        stmtStart = i + 1;
        continue;
      }
      if (isAnonymousClassHeader(header)) {
        stack.push({ kind: "anon", start: i, parenDepth });
        stmtStart = i + 1;
        continue;
      }
      const inTypeBody =
        top !== undefined && (top.kind === "type" || top.kind === "record" || top.kind === "anon");
      if (inTypeBody && parenDepth === top.parenDepth) {
        const sig = methodSignatureInHeader(header);
        if (sig) {
          stack.push({
            kind: "method",
            name: sig.name,
            line: lineOf(masked, stmtStart + sig.parenOffset),
            start: i,
            parenDepth,
            nestedRanges: [],
          });
          stmtStart = i + 1;
          continue;
        }
        if (top.kind === "record") {
          const compactOffset = compactConstructorName(header, top.name);
          if (compactOffset !== undefined) {
            stack.push({
              kind: "method",
              name: top.name,
              line: lineOf(masked, stmtStart + compactOffset),
              start: i,
              parenDepth,
              nestedRanges: [],
            });
            stmtStart = i + 1;
            continue;
          }
        }
      }
      stack.push({ kind: "block", start: i, parenDepth });
      if (parenDepth === scopeParen) {
        stmtStart = i + 1;
      }
      continue;
    }
    if (ch === "}") {
      const popped = stack.pop();
      if (!popped) {
        return undefined;
      }
      if (popped.kind === "method") {
        methods.push({
          name: popped.name,
          line: popped.line,
          endLine: lineOf(masked, i),
          complexity:
            1 + decisionCount(masked.slice(popped.start, i + 1), popped.nestedRanges, popped.start),
        });
      } else if (popped.kind === "anon" || popped.kind === "type" || popped.kind === "record") {
        const owner = enclosingMethod(stack);
        if (owner) {
          owner.nestedRanges.push([popped.start, i]);
        }
      }
      if (parenDepth === (stack.at(-1)?.parenDepth ?? 0)) {
        stmtStart = i + 1;
      }
    }
  }
  if (stack.length !== 0 || parenDepth !== 0) {
    return undefined;
  }
  methods.sort((a, b) => a.line - b.line);
  return methods;
}

/** JaCoCo line ratio for a method. Zero executable lines in range fails closed (undefined). */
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
  return total === 0 ? undefined : covered / total;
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
  const prefix = repoPrefix(root);
  if (prefix === undefined) {
    return {
      files: [],
      error: "cannot resolve git repo prefix for changed main files (fail closed)",
    };
  }
  const diff = changedJavaLines(root, env);
  if (diff.error) {
    return { files: [], error: diff.error };
  }
  const built = buildModules([...modules]);
  const files: ChangedMain[] = [];
  for (const [repoRel, lineSet] of diff.lines) {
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
      files.push({
        moduleDir: module.dir,
        sourceRel: treeRel.slice(mainRoot.length),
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
