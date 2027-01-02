/**
 * ADD-POLY S3 — ArchUnit on compiled main classes.
 *
 * The core compiles and runs its own rule (pinned ArchUnit 1.5.1). Main classes
 * must not depend on test libraries. Extra packages come only from the BASE
 * `javaArch.forbiddenPackages` (a policy change); they are added to the defaults,
 * never a replacement. The consumer pom does not choose the rules or the version.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { Adapter, AdapterResult } from "./adapter.js";
import { buildModules, type MavenModule } from "./maven.js";
import { readBaseConfig, resolvePolicyBase } from "./policy-base.js";

export const ARCHUNIT_VERSION = "1.5.1";

export const DEFAULT_FORBIDDEN_PACKAGES = [
  "org.junit..",
  "org.mockito..",
  "org.testcontainers..",
  "org.hamcrest..",
] as const;

const PACKAGE_RE = /^[A-Za-z_*][\w*]*(?:\.\.?[A-Za-z_*][\w*]*)*\.\.$/;

const RULES_JAVA = `package dev.gauntlet.arch;

import com.tngtech.archunit.core.domain.JavaClass;
import com.tngtech.archunit.core.domain.JavaClasses;
import com.tngtech.archunit.core.importer.ClassFileImporter;
import com.tngtech.archunit.lang.ArchRule;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

import static com.tngtech.archunit.lang.syntax.ArchRuleDefinition.noClasses;

public final class ArchitectureRules {
  private ArchitectureRules() {}

  public static void main(String[] args) {
    int sep = -1;
    for (int i = 0; i < args.length; i++) {
      if ("--".equals(args[i])) {
        sep = i;
        break;
      }
    }
    if (sep < 1 || sep == args.length - 1) {
      System.err.println("usage: ArchitectureRules <classes-dir> ... -- <package> ...");
      System.exit(2);
    }
    List<Path> paths = new ArrayList<>();
    for (int i = 0; i < sep; i++) {
      paths.add(Path.of(args[i]));
    }
    String[] packages = new String[args.length - sep - 1];
    System.arraycopy(args, sep + 1, packages, 0, packages.length);
    JavaClasses classes = new ClassFileImporter().importPaths(paths);
    int count = 0;
    for (JavaClass ignored : classes) {
      count++;
    }
    if (count == 0) {
      System.err.println("no main classes imported");
      System.exit(2);
    }
    ArchRule rule = noClasses().should().dependOnClassesThat().resideInAnyPackage(packages);
    try {
      rule.check(classes);
      System.out.println("ARCH_OK classes=" + count);
    } catch (AssertionError ex) {
      System.err.println(ex.getMessage() == null ? "architecture violation" : ex.getMessage());
      System.exit(1);
    }
  }
}
`;

/** Merges kit defaults with extra ArchUnit package patterns. Invalid patterns fail closed. */
export function forbiddenPackages(extra: readonly string[]): string[] | { error: string } {
  const out: string[] = [...DEFAULT_FORBIDDEN_PACKAGES];
  for (const pattern of extra) {
    if (!PACKAGE_RE.test(pattern) || pattern.includes("...")) {
      return {
        error: `javaArch.forbiddenPackages has invalid ArchUnit pattern ${JSON.stringify(pattern)}`,
      };
    }
    if (!out.includes(pattern)) {
      out.push(pattern);
    }
  }
  return out;
}

export function extraForbiddenFromBase(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] | { error: string } {
  const base = resolvePolicyBase(root, env);
  if (!base.ok) {
    return { error: `maven:arch: cannot resolve base config: ${base.reason}` };
  }
  const read = readBaseConfig(root, base.ref);
  if (read.status === "invalid") {
    return { error: `maven:arch: base config unreadable (${read.reason})` };
  }
  if (read.status === "absent") {
    return { error: "maven:arch: base gauntlet.config.json is absent (fail closed)" };
  }
  const block = read.config.javaArch;
  if (block === undefined) {
    return [];
  }
  if (typeof block !== "object" || block === null || Array.isArray(block)) {
    return { error: "maven:arch: base javaArch must be an object" };
  }
  const raw = (block as { forbiddenPackages?: unknown }).forbiddenPackages;
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
    return { error: "maven:arch: base javaArch.forbiddenPackages must be an array of strings" };
  }
  return raw;
}

function toolsPom(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "tools", "s3-classpath", "pom.xml");
}

export function rulesCacheDir(rulesSource: string = RULES_JAVA): string {
  const hash = createHash("sha256").update(rulesSource).digest("hex").slice(0, 16);
  return join(tmpdir(), "gauntlet-s3", `archunit-${ARCHUNIT_VERSION}-${hash}`);
}

function run(
  command: string,
  args: string[],
  cwd: string,
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    env: process.env,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: `${result.stderr ?? ""}${result.error ? `\n${result.error.message}` : ""}`,
  };
}

function ensureRules(repo: string): { cp: string; classes: string } | { error: string } {
  const pom = toolsPom();
  if (!existsSync(pom)) {
    return { error: `maven:arch: core classpath pom missing at ${pom}` };
  }
  const dir = rulesCacheDir();
  const classes = join(dir, "classes");
  const cpFile = join(dir, "cp.txt");
  const classFile = join(classes, "dev", "gauntlet", "arch", "ArchitectureRules.class");
  if (existsSync(classFile) && existsSync(cpFile)) {
    const cp = readFileSync(cpFile, "utf8").trim();
    if (cp.length > 0) {
      return { cp, classes };
    }
  }
  mkdirSync(dir, { recursive: true });
  const mvn = process.env.GAUNTLET_MVN ?? "mvn";
  const built = spawnSync(
    mvn,
    [
      "-B",
      "-ntp",
      "-f",
      pom,
      `-Dmaven.repo.local=${repo}`,
      `-Dmdep.pathSeparator=${delimiter}`,
      `-Dmdep.outputFile=${cpFile}`,
      "dependency:build-classpath",
    ],
    {
      cwd: dir,
      encoding: "utf8",
      shell: process.platform === "win32",
      maxBuffer: 20 * 1024 * 1024,
      env: process.env,
    },
  );
  if ((built.status ?? 1) !== 0 || !existsSync(cpFile)) {
    const tail = `${built.stdout ?? ""}\n${built.stderr ?? ""}`
      .trim()
      .split(/\r?\n/)
      .slice(-12)
      .join("\n");
    return { error: `maven:arch: could not resolve ArchUnit ${ARCHUNIT_VERSION}. ${tail}` };
  }
  const cp = readFileSync(cpFile, "utf8").trim();
  if (cp.length === 0) {
    return { error: "maven:arch: ArchUnit classpath is empty (fail closed)" };
  }
  mkdirSync(classes, { recursive: true });
  const source = join(dir, "ArchitectureRules.java");
  writeFileSync(source, RULES_JAVA);
  const compiled = run(
    "javac",
    ["--release", "21", "-encoding", "UTF-8", "-cp", cp, "-d", classes, source],
    dir,
  );
  if (compiled.status !== 0) {
    return {
      error: `maven:arch: failed to compile the core rule. ${compiled.stderr || compiled.stdout}`,
    };
  }
  return { cp, classes };
}

function clip(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 1500 ? trimmed.slice(0, 1500) : trimmed;
}

/** Adapter for `maven:arch`. Runs on every jar module's compiled main classes. */
export function archAdapter(
  root: string,
  stage: string,
  modules: readonly MavenModule[],
  repo: string,
  env: NodeJS.ProcessEnv = process.env,
): Adapter {
  return {
    capability: "maven:arch",
    args: [],
    cwd: stage,
    parser: (): AdapterResult => {
      const extra = extraForbiddenFromBase(root, env);
      if (!Array.isArray(extra)) {
        return { ran: true, total: 1, metric: 1, detail: [extra.error] };
      }
      const packages = forbiddenPackages(extra);
      if (!Array.isArray(packages)) {
        return { ran: true, total: 1, metric: 1, detail: [`maven:arch: ${packages.error}`] };
      }
      const dirs = buildModules([...modules])
        .map((module) => join(stage, module.dir === "." ? "" : module.dir, "target", "classes"))
        .filter((dir) => existsSync(dir));
      if (dirs.length === 0) {
        return {
          ran: true,
          total: 0,
          metric: 1,
          detail: ["maven:arch: no compiled main classes (fail closed)"],
        };
      }
      const ready = ensureRules(repo);
      if ("error" in ready) {
        return { ran: true, total: 1, metric: 1, detail: [ready.error] };
      }
      const result = run(
        "java",
        [
          "-Djava.awt.headless=true",
          "-cp",
          `${ready.classes}${delimiter}${ready.cp}`,
          "dev.gauntlet.arch.ArchitectureRules",
          ...dirs,
          "--",
          ...packages,
        ],
        stage,
      );
      const count = Number(/ARCH_OK classes=(\d+)/.exec(result.stdout)?.[1] ?? "0");
      if (result.status === 0 && count > 0) {
        return { ran: true, total: count, metric: 0, detail: [] };
      }
      const message = clip(result.stderr || result.stdout || `exit ${result.status}`);
      return {
        ran: result.status === 1 || result.status === 0,
        total: count > 0 ? count : 1,
        metric: 1,
        detail: [`maven:arch: ${message}`],
      };
    },
    accept: (result) =>
      result.metric === 0 ? undefined : `maven:arch: ${result.metric} architecture violation(s)`,
  };
}
