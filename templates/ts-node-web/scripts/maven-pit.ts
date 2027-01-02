/**
 * ADD-POLY S3 — PIT mutation gate (kill score ≥ 80%).
 *
 * The core runs pinned pitest-maven on the staged tree. The consumer pom cannot
 * configure PIT (`org.pitest` fails the pom guard). Timeouts and run errors are
 * not kills. Zero mutants on a changed class fails closed. No changed main class
 * is a differential skip.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import type { Adapter, AdapterResult } from "./adapter.js";
import { changedMainFiles, classNameOf, maskJava } from "./maven-crap.js";
import { buildModules, type MavenModule } from "./maven.js";

export const PIT_MAVEN_VERSION = "1.19.4";
export const PIT_JUNIT5_VERSION = "1.2.2";
export const PIT_MIN_PERCENT = 80;

const HARD_FAIL = new Set(["TIMED_OUT", "MEMORY_ERROR", "RUN_ERROR", "NOT_STARTED", "STARTED"]);
const IGNORED = new Set(["NON_VIABLE"]);

export type PitClassScore = {
  total: number;
  killed: number;
  hardFail: number;
};

export type PitScore = {
  total: number;
  killed: number;
  hardFail: number;
  score: number;
  byClass: ReadonlyMap<string, PitClassScore>;
};

const PLUGIN_XML = `
<plugin>
  <groupId>org.pitest</groupId>
  <artifactId>pitest-maven</artifactId>
  <version>${PIT_MAVEN_VERSION}</version>
  <dependencies>
    <dependency>
      <groupId>org.pitest</groupId>
      <artifactId>pitest-junit5-plugin</artifactId>
      <version>${PIT_JUNIT5_VERSION}</version>
    </dependency>
  </dependencies>
  <configuration>
    <parseSurefireConfig>false</parseSurefireConfig>
    <parseSurefireArgLine>false</parseSurefireArgLine>
    <failWhenNoMutations>false</failWhenNoMutations>
  </configuration>
</plugin>`.trim();

function attr(tag: string, name: string): string {
  const match = new RegExp(String.raw`\s${name}=(["'])(.*?)\1`).exec(tag);
  return match?.[2] ?? "";
}

/** Parses PIT `mutations.xml`. Unreadable XML is undefined. NON_VIABLE mutants are ignored. */
export function scoreMutations(xml: string): PitScore | undefined {
  if (!xml.includes("<mutations")) {
    return undefined;
  }
  let total = 0;
  let killed = 0;
  let hardFail = 0;
  const byClass = new Map<string, PitClassScore>();
  for (const match of xml.matchAll(/<mutation\b([^>]*)(?:\/>|>([\s\S]*?)<\/mutation>)/g)) {
    const status = attr(match[1] ?? "", "status").toUpperCase();
    if (status.length === 0 || IGNORED.has(status)) {
      continue;
    }
    const isKilled = status === "KILLED";
    const isHardFail = HARD_FAIL.has(status);
    total += 1;
    if (isKilled) {
      killed += 1;
    } else if (isHardFail) {
      hardFail += 1;
    }
    const body = match[2] ?? "";
    const clsMatch = /<mutatedClass>([^<]+)<\/mutatedClass>/.exec(body);
    if (clsMatch) {
      const owner = clsMatch[1]!.trim().split("$", 1)[0]!;
      const prev = byClass.get(owner) ?? { total: 0, killed: 0, hardFail: 0 };
      byClass.set(owner, {
        total: prev.total + 1,
        killed: prev.killed + (isKilled ? 1 : 0),
        hardFail: prev.hardFail + (isHardFail ? 1 : 0),
      });
    }
  }
  return {
    total,
    killed,
    hardFail,
    score: total === 0 ? 0 : (killed / total) * 100,
    byClass,
  };
}

/** Returns expected changed classes that generated 0 mutants in PIT's report. */
export function zeroMutantClasses(score: PitScore, expectedClasses: readonly string[]): string[] {
  return expectedClasses.filter((cls) => (score.byClass.get(cls)?.total ?? 0) === 0);
}

const TOP_LEVEL_MUTABLE_RE = /(?:^|[^\w$.@])(?:class|record|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/;

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === "\n") {
      line += 1;
    }
  }
  return line;
}

/**
 * Extracts all top-level mutable target classes (class, record, enum — including
 * package-private classes in the same .java file). When `changedLines` is given,
 * returns declarations overlapping the diff (or all top-level declarations if only
 * imports/package changed). Unreadable source or unbalanced braces returns undefined.
 */
export function targetClassesForSource(
  sourceRel: string,
  source: string,
  changedLines?: ReadonlySet<number>,
): string[] | undefined {
  if (!classNameOf(sourceRel)) {
    return [];
  }
  const masked = maskJava(source);
  if (masked === undefined) {
    return undefined;
  }
  const parts = sourceRel.replaceAll("\\", "/").split("/");
  const pkgPrefix = parts.length > 1 ? `${parts.slice(0, -1).join(".")}.` : "";

  const decls: { fqcn: string; startLine: number; endLine: number }[] = [];
  let depth = 0;
  let stmtStart = 0;
  let active: { fqcn: string; startLine: number } | undefined;

  for (let i = 0; i < masked.length; i += 1) {
    const ch = masked[i]!;
    if (ch === ";" && depth === 0) {
      stmtStart = i + 1;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) {
        const header = masked.slice(stmtStart, i);
        const match = TOP_LEVEL_MUTABLE_RE.exec(header);
        if (match) {
          active = {
            fqcn: `${pkgPrefix}${match[1]!}`,
            startLine: lineNumberAt(masked, stmtStart + match.index),
          };
        }
      }
      depth += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      if (depth < 0) {
        return undefined;
      }
      if (depth === 0) {
        if (active) {
          decls.push({ ...active, endLine: lineNumberAt(masked, i) });
          active = undefined;
        }
        stmtStart = i + 1;
      }
    }
  }
  if (depth !== 0) {
    return undefined;
  }
  const all = [...new Set(decls.map((decl) => decl.fqcn))];
  if (!changedLines || changedLines.size === 0 || decls.length <= 1) {
    return all;
  }
  const touched = decls
    .filter((decl) => {
      for (const nr of changedLines) {
        if (nr >= decl.startLine && nr <= decl.endLine) {
          return true;
        }
      }
      return false;
    })
    .map((decl) => decl.fqcn);
  return touched.length > 0 ? [...new Set(touched)] : all;
}

type BuildSite = { buildOpenEnd: number; pluginsOpenEnd?: number };

function skipNoise(xml: string, index: number): number {
  if (xml.startsWith("<!--", index)) {
    const end = xml.indexOf("-->", index + 4);
    return end === -1 ? xml.length : end + 3;
  }
  if (xml.startsWith("<?", index)) {
    const end = xml.indexOf("?>", index + 2);
    return end === -1 ? xml.length : end + 2;
  }
  return index;
}

/** Inserts the core PIT plugin into the project-level `<build>` (not a profile). */
export function insertPitestPlugin(xml: string): string | undefined {
  const site = findProjectBuild(xml);
  if (!site) {
    const close = xml.lastIndexOf("</project>");
    if (close < 0) {
      return undefined;
    }
    return `${xml.slice(0, close)}<build><plugins>${PLUGIN_XML}</plugins></build>${xml.slice(close)}`;
  }
  if (site.pluginsOpenEnd !== undefined) {
    return xml.slice(0, site.pluginsOpenEnd) + PLUGIN_XML + xml.slice(site.pluginsOpenEnd);
  }
  return `${xml.slice(0, site.buildOpenEnd)}<plugins>${PLUGIN_XML}</plugins>${xml.slice(site.buildOpenEnd)}`;
}

function findProjectBuild(xml: string): BuildSite | undefined {
  const stack: string[] = [];
  let site: BuildSite | undefined;
  let i = 0;
  while (i < xml.length) {
    const next = xml.indexOf("<", i);
    if (next === -1) {
      break;
    }
    const skipped = skipNoise(xml, next);
    if (skipped !== next) {
      i = skipped;
      continue;
    }
    if (xml.startsWith("</", next)) {
      const end = xml.indexOf(">", next + 2);
      if (end === -1) {
        return undefined;
      }
      stack.pop();
      i = end + 1;
      continue;
    }
    const end = xml.indexOf(">", next + 1);
    if (end === -1) {
      return undefined;
    }
    const raw = xml.slice(next + 1, end).replace(/\/\s*$/, "");
    const name = raw.split(/\s/, 1)[0] ?? "";
    const selfClosing = xml[end - 1] === "/" || raw !== xml.slice(next + 1, end);
    if (!selfClosing) {
      stack.push(name);
      if (!site && stack.length === 2 && stack[0] === "project" && stack[1] === "build") {
        site = { buildOpenEnd: end + 1 };
      }
      if (
        site &&
        site.pluginsOpenEnd === undefined &&
        stack.length === 3 &&
        stack[0] === "project" &&
        stack[1] === "build" &&
        stack[2] === "plugins"
      ) {
        site.pluginsOpenEnd = end + 1;
      }
    }
    i = end + 1;
  }
  return site;
}

function runMvn(args: string[], cwd: string): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(process.env.GAUNTLET_MVN ?? "mvn", args, {
    cwd,
    encoding: "utf8",
    shell: process.platform === "win32",
    maxBuffer: 20 * 1024 * 1024,
    env: process.env,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: `${result.stderr ?? ""}${result.error ? `\n${String(result.error.message)}` : ""}`,
  };
}

export function pitArgs(
  stage: string,
  repo: string,
  moduleDirs: readonly string[],
  classes: readonly string[],
): string[] {
  const args = [
    "-B",
    "-ntp",
    "-f",
    join(stage, "pom.xml"),
    `-Dmaven.repo.local=${repo}`,
    "-DskipTests=false",
    "-DskipPitest=false",
    "-DfailWhenNoMutations=false",
    "-DmutationThreshold=0",
    "-DtimestampedReports=false",
    "-DtimeoutConstant=4000",
    "-Dthreads=1",
    "-Dverbose=false",
    "-DoutputFormats=XML",
    `-DtargetClasses=${classes.join(",")}`,
    "-DtargetTests=*",
  ];
  const selected = moduleDirs.filter((dir) => dir !== ".");
  if (selected.length > 0) {
    args.push("-pl", selected.join(","), "-am");
  }
  args.push(`org.pitest:pitest-maven:${PIT_MAVEN_VERSION}:mutationCoverage`);
  return args;
}

function tail(text: string): string {
  const lines = text
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  return lines.slice(-12).join("\n");
}

/** Adapter for `maven:pit`. One extra Maven invocation, only when main classes changed. */
export function pitAdapter(
  root: string,
  stage: string,
  modules: readonly MavenModule[],
  repo: string,
  env: NodeJS.ProcessEnv = process.env,
): Adapter {
  return {
    capability: "maven:pit",
    args: [],
    cwd: stage,
    parser: (): AdapterResult => {
      const changed = changedMainFiles(root, modules, env);
      if (changed.error) {
        return { ran: true, total: 1, metric: 1, detail: [changed.error] };
      }
      const expectedByModule = new Map<string, string[]>();
      const prepDetail: string[] = [];
      for (const file of changed.files) {
        if (!classNameOf(file.sourceRel)) {
          continue;
        }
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
          prepDetail.push(
            `maven:pit: ${file.sourceRel}: changed main source missing from the stage (fail closed)`,
          );
          continue;
        }
        const targets = targetClassesForSource(file.sourceRel, source, file.lines);
        if (!targets) {
          prepDetail.push(`maven:pit: ${file.sourceRel}: unreadable Java (fail closed)`);
          continue;
        }
        if (targets.length === 0) {
          prepDetail.push(
            `maven:pit: ${file.sourceRel}: no mutable top-level class found (fail closed)`,
          );
          continue;
        }
        const list = expectedByModule.get(file.moduleDir) ?? [];
        for (const cls of targets) {
          if (!list.includes(cls)) {
            list.push(cls);
          }
        }
        expectedByModule.set(file.moduleDir, list);
      }
      if (expectedByModule.size === 0) {
        if (prepDetail.length > 0) {
          return { ran: true, total: 1, metric: prepDetail.length, detail: prepDetail };
        }
        console.info("maven:pit: no changed main classes; differential skip");
        return { ran: true, total: 1, metric: 0, detail: [] };
      }
      const built = buildModules([...modules]);
      for (const module of built) {
        const pomPath = join(stage, module.dir === "." ? "" : module.dir, "pom.xml");
        let xml: string;
        try {
          xml = readFileSync(pomPath, "utf8");
        } catch {
          return {
            ran: true,
            total: 1,
            metric: 1,
            detail: [`maven:pit: staged pom missing for ${module.dir}`],
          };
        }
        const next = insertPitestPlugin(xml);
        if (!next) {
          return {
            ran: true,
            total: 1,
            metric: 1,
            detail: [`maven:pit: cannot inject the core plugin into ${module.dir}/pom.xml`],
          };
        }
        writeFileSync(pomPath, next);
      }
      const expectedAll = [...expectedByModule.values()].flat();
      const classes = expectedAll.flatMap((name) => [name, `${name}$*`]);
      const moduleDirs = [...expectedByModule.keys()];
      console.info(`maven:pit: mutating ${expectedAll.join(", ")}`);
      const run = runMvn(pitArgs(stage, repo, moduleDirs, classes), stage);
      const detail: string[] = [...prepDetail];
      let total = 0;
      let killed = 0;
      let hardFail = 0;
      for (const dir of moduleDirs) {
        const report = join(
          stage,
          dir === "." ? "" : dir,
          "target",
          "pit-reports",
          "mutations.xml",
        );
        let xml: string;
        try {
          xml = readFileSync(report, "utf8");
        } catch {
          detail.push(
            `maven:pit: ${dir} produced no mutations.xml (mvn exit ${run.status}). ${tail(run.stdout + "\n" + run.stderr)}`,
          );
          continue;
        }
        const score = scoreMutations(xml);
        if (!score) {
          detail.push(`maven:pit: ${dir} mutations.xml is unreadable`);
          continue;
        }
        if (score.total === 0) {
          detail.push(`maven:pit: ${dir} generated 0 mutants for changed classes (fail closed)`);
          continue;
        }
        for (const cls of zeroMutantClasses(score, expectedByModule.get(dir) ?? [])) {
          detail.push(`maven:pit: ${dir} class ${cls} generated 0 mutants (fail closed)`);
        }
        total += score.total;
        killed += score.killed;
        hardFail += score.hardFail;
        if (score.score < PIT_MIN_PERCENT) {
          detail.push(
            `maven:pit: ${dir} kill score ${score.score.toFixed(0)}% (${score.killed}/${score.total}) is below ${PIT_MIN_PERCENT}%`,
          );
        }
        if (score.hardFail > 0) {
          detail.push(
            `maven:pit: ${dir} has ${score.hardFail} timed-out or errored mutant(s); timeouts are not kills`,
          );
        }
      }
      if (run.status !== 0 && detail.length === 0) {
        detail.push(`maven:pit: mvn exited ${run.status}. ${tail(run.stderr || run.stdout)}`);
      }
      const score = total === 0 ? 0 : (killed / total) * 100;
      if (
        total > 0 &&
        hardFail === 0 &&
        score < PIT_MIN_PERCENT &&
        !detail.some((line) => line.includes("kill score"))
      ) {
        detail.push(
          `maven:pit: kill score ${score.toFixed(0)}% (${killed}/${total}) is below ${PIT_MIN_PERCENT}%`,
        );
      }
      return {
        ran: true,
        total: total > 0 ? total : 1,
        metric: detail.length,
        detail,
      };
    },
    accept: (result) =>
      result.metric === 0 ? undefined : `maven:pit: ${result.metric} mutation violation(s)`,
  };
}
