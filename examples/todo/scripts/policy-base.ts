/**
 * CHANGE-4 — policy is read from the BASE, not the working tree.
 *
 * - `gauntlet.config.json` policy (protectedGlobs, allow* flags, gates, strictness,
 *   thresholds, allowlists, skipReason/expires, ...) comes from `git show <base>:<path>`.
 * - Base: `origin/$GITHUB_BASE_REF` on pull_request, `github.event.before` on push,
 *   otherwise `origin/main`. CI that cannot resolve the base fails.
 * - Semantic JSON diff base→head, deny by default: any added/removed/changed key needs
 *   the human grant. Only exception: adding or altering `contract.cases` entries
 *   (D13 requires it). Removing a `contract.cases` entry needs the grant.
 * - `scripts/**`, Maven build files (`.mvn/**`, `mvnw*`, `lombok.config`, `junit-platform.properties`),
 *   test/mutation runner configs, `tsconfig*.json`, `eslint.config.*`, `.eslintrc*` (tree-relative)
 *   and repo-root `.github/**` changed base→head need the same grant. A `pom.xml` diff is
 *   classified (ADD-POLY S2): dependency coordinates only need `deps-approved`; anything else
 *   needs this grant; both changes need both grants. Gradle build files (`build.gradle(.kts)`,
 *   `settings.gradle(.kts)`, `gradle/**` incl. the whole `libs.versions.toml`, `gradlew`,
 *   `gradlew.bat`, `gradle.properties`, `buildSrc/**`, and `*.gradle(.kts)` at any depth) are
 *   whole-file policy and need this grant, never `deps-approved`. `.prettierrc` is intentionally excluded
 *   (formatting only).
 * - Grant (app-identity-2, `human-grant.ts`): in CI, PR label `policy-change-approved` plus an
 *   APPROVED review by the repo OWNER on the exact head SHA; locally, `POLICY_CHANGE_APPROVED=1`.
 *   A committed `allow*` / `approved` flag counts only when it is already true in base.
 *
 * - Agent instruction files (`AGENTS.md`, `CLAUDE.md`, `.cursor/**`, ... see `instruction-files.ts`)
 *   at any depth need the same grant. Rename = delete + add, delete needs the grant. A symlink at
 *   or resolving to such a path is a hard FAIL that no grant lifts. The list is code, loaded from
 *   the base checkout by the base-run job; a PR cannot change it.
 *
 * Authoritative enforcement is the BASE-run CI job (`.github/workflows/policy-base.yml`,
 * `pull_request_target` + push): base checkout, base deps, `--head <sha>` read as data.
 * The in-head run inside `npm run verify` is only a local fast check (head code can be edited).
 */
import { existsSync, lstatSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { gitOutput, parseRawDiffZ } from "./changed-files.js";
import { type GitHubFetch, resolveHumanGrant } from "./human-grant.js";
import { classifyPomXml, type PomClass } from "./pom-semantic.js";
import {
  type ChangedEntry,
  INSTRUCTION_PATH_PATTERNS,
  type SymlinkDeps,
  type TreeEntry,
  SYMLINK_MODE,
  isInstructionPath,
  symlinkViolations,
} from "./instruction-files.js";

export const POLICY_GRANT_ENV = "POLICY_CHANGE_APPROVED";
export const POLICY_GRANT_LABEL = "policy-change-approved";
const CONFIG_FILE = "gauntlet.config.json";
const CASES_PATH = "contract.cases";

export type PolicyFinding = {
  id: "policy-base";
  severity: "fail" | "warn" | "info";
  message: string;
};

export type PolicyBase =
  | { ok: true; ref: string; sep: "..." | ".."; range: string; via: string }
  | { ok: false; reason: string };

export type BaseConfig =
  | { status: "present"; config: Record<string, unknown> }
  | { status: "absent" }
  | { status: "invalid"; reason: string };

export type ConfigChange = {
  path: string;
  kind: "added" | "removed" | "changed";
  /** true only for contract.cases adds/alters (D13 exception). */
  exempt: boolean;
};

const git = gitOutput;

function gitLines(cwd: string, args: string[]): string[] | undefined {
  const out = git(cwd, args);
  if (out === undefined) {
    return undefined;
  }
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function isCi(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CI === "true" || env.CI === "1" || env.GITHUB_ACTIONS === "true";
}

function readEvent(env: NodeJS.ProcessEnv): Record<string, unknown> | undefined {
  const eventPath = env.GITHUB_EVENT_PATH;
  if (!eventPath || !existsSync(eventPath)) {
    return undefined;
  }
  try {
    return JSON.parse(readFileSync(eventPath, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Human grant only (app-identity-2): in CI, label policy-change-approved + an APPROVED human
 * review on the exact head SHA; locally, POLICY_CHANGE_APPROVED=1. Never a committed config value.
 */
export function policyChangeAllowed(
  env: NodeJS.ProcessEnv = process.env,
  headRef?: string,
  fetchJson?: GitHubFetch,
): {
  allowed: boolean;
  reason: string;
} {
  return resolveHumanGrant({
    label: POLICY_GRANT_LABEL,
    envFlag: POLICY_GRANT_ENV,
    env,
    ...(headRef === undefined ? {} : { headRef }),
    ...(fetchJson === undefined ? {} : { fetchJson }),
  });
}

function commitOf(cwd: string, ref: string): string | undefined {
  return gitLines(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])?.[0];
}

/** Base: origin/$GITHUB_BASE_REF (PR), github.event.before (push), else origin/main. */
export function resolvePolicyBase(cwd: string, env: NodeJS.ProcessEnv = process.env): PolicyBase {
  const baseRef = env.GITHUB_BASE_REF?.trim();
  if (baseRef) {
    const ref = `origin/${baseRef}`;
    return commitOf(cwd, ref)
      ? {
          ok: true,
          ref,
          sep: "...",
          range: `${ref}...HEAD`,
          via: "GITHUB_BASE_REF",
        }
      : {
          ok: false,
          reason: `GITHUB_BASE_REF=${baseRef} but ${ref} is not available (fetch it)`,
        };
  }
  if (env.GITHUB_EVENT_NAME === "push") {
    const before = readEvent(env)?.before;
    if (typeof before !== "string" || before.length === 0 || /^0+$/.test(before)) {
      return {
        ok: false,
        reason: "push event without a usable github.event.before",
      };
    }
    return commitOf(cwd, before)
      ? {
          ok: true,
          ref: before,
          sep: "..",
          range: `${before}..HEAD`,
          via: "github.event.before",
        }
      : {
          ok: false,
          reason: `github.event.before ${before} is not in the checkout`,
        };
  }
  return commitOf(cwd, "origin/main")
    ? {
        ok: true,
        ref: "origin/main",
        sep: "...",
        range: "origin/main...HEAD",
        via: "origin/main",
      }
    : {
        ok: false,
        reason: "origin/main is not available (git fetch origin main)",
      };
}

export function repoPrefix(cwd: string): string | undefined {
  const out = git(cwd, ["rev-parse", "--show-prefix"]);
  return out === undefined ? undefined : out.trim();
}

export function readBaseConfig(cwd: string, ref: string): BaseConfig {
  const prefix = repoPrefix(cwd) ?? "";
  const spec = `${ref}:${prefix}${CONFIG_FILE}`;
  if (git(cwd, ["cat-file", "-e", spec]) === undefined) {
    return { status: "absent" };
  }
  const raw = git(cwd, ["show", spec]);
  if (raw === undefined) {
    return { status: "invalid", reason: `git show ${spec} failed` };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isObj(parsed)) {
      return { status: "invalid", reason: `${spec} is not a JSON object` };
    }
    return { status: "present", config: parsed };
  } catch {
    return { status: "invalid", reason: `${spec} is not valid JSON` };
  }
}

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isObj(a) && isObj(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every((key) => key in a && key in b && deepEqual(a[key], b[key]));
  }
  return false;
}

function joinPath(path: string, key: string): string {
  return path.length === 0 ? key : `${path}.${key}`;
}

function diffCases(base: unknown, head: unknown): ConfigChange[] {
  const before = base === undefined ? [] : base;
  const after = head === undefined ? [] : head;
  if (!Array.isArray(before) || !Array.isArray(after)) {
    return deepEqual(base, head)
      ? []
      : [{ path: CASES_PATH, kind: kindOf(base, head), exempt: false }];
  }
  const changes: ConfigChange[] = [];
  after.forEach((entry, index) => {
    const path = `${CASES_PATH}[${index}]`;
    if (!isObj(entry)) {
      // A non-object entry is a removal in disguise.
      changes.push({
        path,
        kind: index < before.length ? "changed" : "added",
        exempt: false,
      });
    } else if (index >= before.length) {
      changes.push({ path, kind: "added", exempt: true });
    } else if (!deepEqual(before[index], entry)) {
      changes.push({ path, kind: "changed", exempt: true });
    }
  });
  for (let index = after.length; index < before.length; index += 1) {
    changes.push({
      path: `${CASES_PATH}[${index}]`,
      kind: "removed",
      exempt: false,
    });
  }
  return changes;
}

function kindOf(base: unknown, head: unknown): ConfigChange["kind"] {
  if (base === undefined) {
    return "added";
  }
  return head === undefined ? "removed" : "changed";
}

/** Semantic JSON diff, deny by default. Arrays are ordered (gate order matters). */
export function diffPolicy(base: unknown, head: unknown, path = ""): ConfigChange[] {
  if (path === CASES_PATH) {
    return diffCases(base, head);
  }
  const baseObj = isObj(base) || (base === undefined && isObj(head));
  const headObj = isObj(head) || (head === undefined && isObj(base));
  if (baseObj && headObj) {
    const a = (base ?? {}) as Record<string, unknown>;
    const b = (head ?? {}) as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort((x, y) =>
      x.localeCompare(y),
    );
    return keys.flatMap((key) => diffPolicy(a[key], b[key], joinPath(path, key)));
  }
  if (Array.isArray(base) && Array.isArray(head)) {
    const length = Math.max(base.length, head.length);
    const changes: ConfigChange[] = [];
    for (let index = 0; index < length; index += 1) {
      changes.push(...diffPolicy(base[index], head[index], `${path}[${index}]`));
    }
    return changes;
  }
  if (deepEqual(base, head)) {
    return [];
  }
  return [
    {
      path: path.length === 0 ? "(root)" : path,
      kind: kindOf(base, head),
      exempt: false,
    },
  ];
}

function isGrantKey(key: string): boolean {
  return /^allow[A-Z]/.test(key) || key === "approved";
}

/** A committed allow* / approved flag is true only when it is already true in base. */
export function clampGrants(head: unknown, base: unknown): unknown {
  if (Array.isArray(head)) {
    return head.map((item, index) =>
      clampGrants(item, Array.isArray(base) ? base[index] : undefined),
    );
  }
  if (!isObj(head)) {
    return head;
  }
  const baseObj = isObj(base) ? base : {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(head)) {
    if (isGrantKey(key) && value === true) {
      out[key] = baseObj[key] === true;
    } else {
      out[key] = clampGrants(value, baseObj[key]);
    }
  }
  return out;
}

/**
 * Effective policy: base config with head `contract.cases`; with a human policy
 * grant, head config. Committed grants (allow* / approved) are always clamped to base.
 * No base (first adoption / unresolvable): head, with every committed grant false.
 */
export function effectivePolicy(
  head: Record<string, unknown>,
  base: Record<string, unknown> | undefined,
  granted: boolean,
): Record<string, unknown> {
  if (!base || granted) {
    return clampGrants(head, base) as Record<string, unknown>;
  }
  const merged = structuredClone(base);
  const headContract = head.contract;
  if (isObj(headContract) && "cases" in headContract) {
    const contract = isObj(merged.contract) ? merged.contract : {};
    contract.cases = structuredClone(headContract.cases);
    merged.contract = contract;
  }
  return clampGrants(merged, base) as Record<string, unknown>;
}

/** Head config: working tree, or `git show <headRef>:<prefix>gauntlet.config.json` (data only). */
function readHeadConfig(cwd: string, headRef?: string): Record<string, unknown> {
  let raw: string;
  if (headRef === undefined) {
    raw = readFileSync(resolve(cwd, CONFIG_FILE), "utf8");
  } else {
    const spec = `${headRef}:${repoPrefix(cwd) ?? ""}${CONFIG_FILE}`;
    const shown = git(cwd, ["show", spec]);
    if (shown === undefined) {
      throw new Error(`${spec} not found in head`);
    }
    raw = shown;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!isObj(parsed)) {
    throw new Error(`${CONFIG_FILE} must be a JSON object`);
  }
  return parsed;
}

/** What every gate should read instead of the raw working-tree config. */
export function loadPolicyConfig(
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const head = readHeadConfig(cwd);
  const base = resolvePolicyBase(cwd, env);
  const baseConfig = base.ok ? readBaseConfig(cwd, base.ref) : undefined;
  const present = baseConfig?.status === "present" ? baseConfig.config : undefined;
  return effectivePolicy(head, present, policyChangeAllowed(env).allowed);
}

const TEST_CONFIG_RES = [
  /^(?:vitest|vite|jest|playwright|stryker)\.(?:config|workspace|conf)(?:\.[\w-]+)*\.(?:[cm]?[jt]s|json)$/,
  /^vitest\.workspace\.(?:[cm]?[jt]s|json)$/,
  /^cucumber\.(?:[cm]?js|json|ya?ml)$/,
  /^\.(?:c8|nyc|stryker|mocha)rc(?:\.[\w-]+)?$/,
];

/** Typecheck/lint configs: `strict: false` or a disabled rule weakens a gate. */
const TOOL_CONFIG_RES = [
  /^tsconfig[\w.-]*\.json$/,
  /^eslint\.config\.[\w.]+$/,
  /^\.eslintrc(?:\.[\w.]+)?$/,
];

/** skills:check + its lint and self-test: weakening any of them weakens the skills gate. */
const KIT_SKILLS_GATE_RE = /^packages\/gauntlet-skills\/[^/]+\.mjs$/;

/** Kit gate + CLI sources: the enforcers adopting projects pin. Only plain docs are exempt. */
const KIT_SOURCES_RE = /^packages\/(?:gauntlet-gates|create-ai-gauntlet)\//;

/**
 * Everything under the kit packages is protected; the only exception is a `*.md` with no
 * `fixtures/` or `test*` directory anywhere in its path (fixtures/tests feed the gates).
 */
function isKitPolicySource(repoRel: string): boolean {
  if (KIT_SKILLS_GATE_RE.test(repoRel)) {
    return true;
  }
  if (!KIT_SOURCES_RE.test(repoRel)) {
    return false;
  }
  if (!repoRel.endsWith(".md")) {
    return true;
  }
  const dirs = repoRel.split("/").slice(2, -1);
  return dirs.some((dir) => dir === "fixtures" || dir.startsWith("test"));
}

/**
 * ADD-POLY: Maven build files (`pom.xml`, `.mvn/**`, `mvnw`, `mvnw.cmd`,
 * `junit-platform.properties`, `lombok.config`). `pom.xml` is still a protected path;
 * `classifyPomXml` decides which grant a pom diff needs. The other files are policy
 * as a whole file. `lombok.config` changes what the compiler generates.
 */
export function isMavenBuildPath(treeRel: string): boolean {
  const name = basename(treeRel);
  return (
    name === "pom.xml" ||
    name === "junit-platform.properties" ||
    name === "lombok.config" ||
    treeRel.startsWith(".mvn/") ||
    treeRel.includes("/.mvn/") ||
    treeRel === "mvnw" ||
    treeRel === "mvnw.cmd"
  );
}

/**
 * Gradle build files, whole-file policy (fail-closed), always `policy-change-approved`, never
 * `deps-approved`: `build.gradle(.kts)`, `settings.gradle(.kts)`, any `*.gradle` / `*.gradle.kts`
 * at any depth, `gradle.properties`, `gradlew`, `gradlew.bat`, everything under a `gradle/`
 * directory (wrapper, the whole `libs.versions.toml`) and everything under `buildSrc/`.
 * Matched at any depth so a consumer cannot add Gradle files to a Maven repo without a grant.
 */
export function isGradleBuildPath(treeRel: string): boolean {
  const segments = treeRel.split("/");
  const name = segments[segments.length - 1] ?? "";
  return (
    name.endsWith(".gradle") ||
    name.endsWith(".gradle.kts") ||
    name === "gradle.properties" ||
    name === "gradlew" ||
    name === "gradlew.bat" ||
    segments.slice(0, -1).some((segment) => segment === "gradle" || segment === "buildSrc")
  );
}

/**
 * scripts/**, Maven and Gradle build files, test + mutation runner configs, tsconfig/eslint configs
 * (tree-relative), .github/** (repo root: workflows, composite actions, CODEOWNERS,
 * dependabot.yml) and kit sources at the repo root (mirrors CODEOWNERS):
 * packages/gauntlet-skills/*.mjs (top level: check/lint/lint.test/sync) and
 * packages/gauntlet-gates/** + packages/create-ai-gauntlet/** except *.md outside
 * fixtures/ and test* dirs.
 */
export function isProtectedPolicyPath(repoRel: string, prefix: string): boolean {
  const normalized = repoRel.replaceAll("\\", "/");
  if (normalized.startsWith(".github/") || isKitPolicySource(normalized)) {
    return true;
  }
  const scope = prefix.replace(/\/$/, "");
  if (scope.length > 0 && !normalized.startsWith(`${scope}/`)) {
    return false;
  }
  const treeRel = scope.length > 0 ? normalized.slice(scope.length + 1) : normalized;
  if (
    treeRel.startsWith("scripts/") ||
    treeRel.startsWith(".gauntlet/") ||
    isMavenBuildPath(treeRel) ||
    isGradleBuildPath(treeRel)
  ) {
    return true;
  }
  if (treeRel.split("/").includes("node_modules")) {
    return false;
  }
  const name = basename(treeRel);
  return [...TEST_CONFIG_RES, ...TOOL_CONFIG_RES].some((re) => re.test(name));
}

function gitZ(cwd: string, args: string[]): string[] | undefined {
  const out = git(cwd, args);
  return out === undefined ? undefined : out.split("\0").filter((item) => item.length > 0);
}

/**
 * Changed files base→head. `--no-renames`: a rename is a delete plus an add, so both sides are
 * seen (default rename detection reports only the new name). `-z`: paths are never quoted.
 */
function changedEntries(cwd: string, range: string, headRef?: string): ChangedEntry[] | undefined {
  const raw = git(cwd, ["diff", "--raw", "-z", "--no-renames", "--no-abbrev", range]);
  if (raw === undefined) {
    return undefined;
  }
  const byPath = new Map<string, ChangedEntry>();
  for (const entry of parseRawDiffZ(raw)) {
    byPath.set(entry.path, entry);
  }
  if (headRef === undefined) {
    // Base-run enforcer reads only base→head. The local fast check also sees the working tree.
    const root = gitLines(cwd, ["rev-parse", "--show-toplevel"])?.[0] ?? cwd;
    const local = [
      ...(gitZ(cwd, ["diff", "--name-only", "-z", "HEAD"]) ?? []),
      ...(gitZ(cwd, ["diff", "--name-only", "-z", "--cached"]) ?? []),
      ...(gitZ(root, ["ls-files", "-z", "--others", "--exclude-standard"]) ?? []),
    ];
    for (const path of new Set(local)) {
      byPath.set(path, localEntry(root, path));
    }
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function headModeOf(root: string, path: string): string {
  const line = git(root, ["ls-tree", "--full-tree", "-z", "HEAD", "--", path])?.split("\0")[0];
  const match = line ? /^(\d+) /.exec(line) : null;
  return match?.[1] ?? "000000";
}

function localEntry(root: string, path: string): ChangedEntry {
  const oldMode = headModeOf(root, path);
  try {
    const abs = resolve(root, path);
    if (lstatSync(abs).isSymbolicLink()) {
      return {
        path,
        status: "W",
        oldMode,
        newMode: SYMLINK_MODE,
        newSha: "",
        target: readlinkSync(abs),
      };
    }
    return { path, status: "W", oldMode, newMode: "100644", newSha: "" };
  } catch {
    return { path, status: "W", oldMode, newMode: "000000", newSha: "" };
  }
}

function symlinkDeps(cwd: string, headRef: string): SymlinkDeps {
  return {
    lookup: (path): TreeEntry | undefined => {
      const line = git(cwd, ["ls-tree", "--full-tree", "-z", headRef, "--", path])?.split("\0")[0];
      const match = line ? /^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/s.exec(line) : null;
      if (!match || match[4] !== path) {
        return undefined;
      }
      return {
        mode: match[1] ?? "",
        type: match[2] ?? "",
        sha: match[3] ?? "",
      };
    },
    readBlob: (sha) =>
      /^[0-9a-f]{40,64}$/.test(sha) ? git(cwd, ["cat-file", "blob", sha]) : undefined,
    listTree: (dir) => {
      const spec = dir === "" ? headRef : `${headRef}:${dir}`;
      const files = gitZ(cwd, ["ls-tree", "--full-tree", "-r", "--name-only", "-z", spec]);
      return files?.map((file) => (dir === "" ? file : `${dir}/${file}`));
    },
  };
}

function fail(message: string): PolicyFinding {
  return { id: "policy-base", severity: "fail", message };
}

function info(message: string): PolicyFinding {
  return { id: "policy-base", severity: "info", message };
}

const GRANT_HINT =
  `Human grant (app-identity-2): PR label ${POLICY_GRANT_LABEL} + an APPROVED review by the repo ` +
  `OWNER (author_association OWNER) on the exact head SHA (local runs: ${POLICY_GRANT_ENV}=1).`;

const DEPS_GRANT_HINT =
  "Human grant (app-identity-2): PR label deps-approved + an APPROVED review by the repo " +
  "OWNER (author_association OWNER) on the exact head SHA (local runs: ALLOW_DEPS_EDIT=1), " +
  "or allowDepsEdit: true already on the base branch.";

function checkBase(
  cwd: string,
  env: NodeJS.ProcessEnv,
  granted: { allowed: boolean; reason: string },
): {
  base?: Extract<PolicyBase, { ok: true }>;
  baseConfig?: Record<string, unknown>;
  findings: PolicyFinding[];
} {
  const base = resolvePolicyBase(cwd, env);
  if (!base.ok) {
    if (isCi(env)) {
      return {
        findings: [fail(`policy-base: CI cannot resolve the base (${base.reason}).`)],
      };
    }
    if (granted.allowed) {
      return {
        findings: [
          info(
            `policy-base: no base (${base.reason}); local head policy accepted via ${granted.reason}.`,
          ),
        ],
      };
    }
    return {
      findings: [fail(`policy-base: cannot resolve the base (${base.reason}). ${GRANT_HINT}`)],
    };
  }
  const baseConfig = readBaseConfig(cwd, base.ref);
  if (baseConfig.status === "invalid") {
    return {
      base,
      findings: [fail(`policy-base: base config unreadable (${baseConfig.reason}).`)],
    };
  }
  if (baseConfig.status === "absent") {
    const message = `policy-base: ${CONFIG_FILE} absent in base ${base.ref} (first adoption)`;
    return {
      base,
      findings: [
        granted.allowed
          ? info(
              `${message}; head policy accepted via ${granted.reason}; committed allow*/approved stay false.`,
            )
          : fail(`${message}. ${GRANT_HINT}`),
      ],
    };
  }
  return { base, baseConfig: baseConfig.config, findings: [] };
}

export type PolicyRunOptions = {
  /**
   * Base-run enforcer mode (CHANGE-4 CI job): compare against this head commit as data
   * (`git show` / `git diff <base>...<head>`), never the working tree. Without it the
   * gate checks the working tree (local fast check inside `npm run verify`).
   */
  headRef?: string;
  /** Injected for tests; defaults to the live GitHub API (CI) or the local env flag. */
  fetchJson?: GitHubFetch;
};

type PomBlob = { status: "absent" } | { status: "error" } | { status: "text"; text: string };

function treeRelOf(prefix: string, repoPath: string): string {
  const normalized = repoPath.replaceAll("\\", "/");
  const scope = prefix.replace(/\/$/, "");
  if (scope.length > 0 && normalized.startsWith(`${scope}/`)) {
    return normalized.slice(scope.length + 1);
  }
  return normalized;
}

function blobFromGit(cwd: string, rev: string, repoPath: string): PomBlob {
  const spec = `${rev}:${repoPath}`;
  if (git(cwd, ["cat-file", "-e", spec]) === undefined) {
    return { status: "absent" };
  }
  const shown = git(cwd, ["show", spec]);
  return shown === undefined ? { status: "error" } : { status: "text", text: shown };
}

function blobFromDisk(cwd: string, treeRel: string): PomBlob {
  try {
    const abs = resolve(cwd, treeRel);
    if (lstatSync(abs).isSymbolicLink()) {
      return { status: "error" };
    }
    return { status: "text", text: readFileSync(abs, "utf8") };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { status: "absent" } : { status: "error" };
  }
}

function xmlOf(blob: PomBlob): string | null | undefined {
  if (blob.status === "error") {
    return undefined;
  }
  return blob.status === "absent" ? null : blob.text;
}

function classifyPomPath(
  cwd: string,
  prefix: string,
  repoRel: string,
  baseRef: string,
  headRef: string | undefined,
): PomClass {
  const repoPath = repoRel.replaceAll("\\", "/");
  const treeRel = treeRelOf(prefix, repoPath);
  const baseBlob = blobFromGit(cwd, baseRef, repoPath);
  const headBlob =
    headRef === undefined ? blobFromDisk(cwd, treeRel) : blobFromGit(cwd, headRef, repoPath);
  const baseXml = xmlOf(baseBlob);
  const headXml = xmlOf(headBlob);
  if (baseXml === undefined || headXml === undefined) {
    return "policy";
  }
  return classifyPomXml(baseXml, headXml);
}

function splitProtectedPaths(
  cwd: string,
  prefix: string,
  entries: readonly ChangedEntry[],
  baseRef: string,
  headRef: string | undefined,
): { policy: string[]; deps: string[] } {
  const policy: string[] = [];
  const deps: string[] = [];
  for (const path of entries
    .map((entry) => entry.path)
    .filter((file) => isProtectedPolicyPath(file, prefix))
    .sort((a, b) => a.localeCompare(b))) {
    if (basename(path) !== "pom.xml") {
      policy.push(path);
      continue;
    }
    const kind = classifyPomPath(cwd, prefix, path, baseRef, headRef);
    if (kind === "policy" || kind === "both") {
      policy.push(path);
    }
    if (kind === "deps" || kind === "both") {
      deps.push(path);
    }
  }
  return { policy, deps };
}

function depsChangeAllowed(
  allowDepsEdit: boolean,
  env: NodeJS.ProcessEnv,
  headRef: string | undefined,
  fetchJson: GitHubFetch | undefined,
): { allowed: boolean; reason: string } {
  if (allowDepsEdit) {
    return {
      allowed: true,
      reason: "base-branch gauntlet.config.json allowDepsEdit=true",
    };
  }
  return resolveHumanGrant({
    label: "deps-approved",
    envFlag: "ALLOW_DEPS_EDIT",
    env,
    ...(headRef === undefined ? {} : { headRef }),
    ...(fetchJson === undefined ? {} : { fetchJson }),
  });
}

export function runPolicyBase(
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
  options: PolicyRunOptions = {},
): { ok: boolean; findings: PolicyFinding[] } {
  const { headRef, fetchJson } = options;
  const done = (findings: PolicyFinding[]) => {
    const ok = findings.every((finding) => finding.severity !== "fail");
    writeReport(cwd, ok, findings);
    return { ok, findings };
  };
  const prefix = repoPrefix(cwd);
  if (prefix === undefined) {
    return done([
      fail("policy-base: git required for this gate (rev-parse failed or not a git checkout)."),
    ]);
  }
  if (headRef !== undefined && !commitOf(cwd, headRef)) {
    return done([fail(`policy-base: head ${headRef} is not a commit in this checkout.`)]);
  }
  let head: Record<string, unknown>;
  try {
    head = readHeadConfig(cwd, headRef);
  } catch (error) {
    return done([fail(`policy-base: cannot read ${CONFIG_FILE}: ${(error as Error).message}`)]);
  }
  const granted = policyChangeAllowed(env, headRef, fetchJson);
  const { base, baseConfig, findings } = checkBase(cwd, env, granted);
  if (!base || !baseConfig) {
    return done(findings);
  }

  const changes = diffPolicy(baseConfig, head);
  const denied = changes.filter((change) => !change.exempt);
  const exempt = changes.filter((change) => change.exempt);
  if (exempt.length > 0) {
    findings.push(
      info(
        `policy-base: contract.cases add/alter allowed (D13): ${exempt.map((c) => c.path).join(", ")}`,
      ),
    );
  }
  if (denied.length > 0) {
    const list = denied.map((change) => `${change.path} (${change.kind})`).join(", ");
    findings.push(
      granted.allowed
        ? info(`policy-base: ${CONFIG_FILE} policy changes granted via ${granted.reason}: ${list}`)
        : fail(
            `policy-base: ${CONFIG_FILE} changed vs base ${base.ref} without human grant: ${list}. ${GRANT_HINT} Grant check: ${granted.reason}.`,
          ),
    );
  }

  const range = `${base.ref}${base.sep}${headRef ?? "HEAD"}`;
  const entries = changedEntries(cwd, range, headRef);
  if (entries === undefined) {
    findings.push(fail(`policy-base: git diff ${range} failed; cannot prove protected paths.`));
    return done(findings);
  }
  const split = splitProtectedPaths(cwd, prefix, entries, base.ref, headRef);
  if (split.policy.length > 0) {
    findings.push(
      granted.allowed
        ? info(
            `policy-base: protected policy paths granted via ${granted.reason}: ${split.policy.join(", ")}`,
          )
        : fail(
            `policy-base: protected policy paths changed vs base ${base.ref} without human grant: ${split.policy.join(", ")}. ${GRANT_HINT} Grant check: ${granted.reason}.`,
          ),
    );
  }
  if (split.deps.length > 0) {
    const depsGrant = depsChangeAllowed(baseConfig.allowDepsEdit === true, env, headRef, fetchJson);
    findings.push(
      depsGrant.allowed
        ? info(
            `policy-base: pom dependency changes granted via ${depsGrant.reason}: ${split.deps.join(", ")}`,
          )
        : fail(
            `policy-base: pom dependency changes vs base ${base.ref} need deps-approved: ${split.deps.join(", ")}. ${DEPS_GRANT_HINT} Grant check: ${depsGrant.reason}.`,
          ),
    );
  }
  findings.push(...instructionFindings(cwd, entries, headRef ?? "HEAD", base.ref, granted));
  if (findings.length === 0) {
    findings.push(info(`policy-base: policy identical to base ${base.ref} (${base.via}).`));
  }
  return done(findings);
}

function instructionFindings(
  cwd: string,
  entries: readonly ChangedEntry[],
  head: string,
  baseRef: string,
  granted: { allowed: boolean; reason: string },
): PolicyFinding[] {
  const findings: PolicyFinding[] = [];
  const hard = symlinkViolations(entries, symlinkDeps(cwd, head));
  if (hard.length > 0) {
    findings.push(
      fail(
        `policy-base: symlink to or at agent instruction files (no grant can lift this): ${hard.join("; ")}.`,
      ),
    );
  }
  const instructions = entries
    .filter((entry) => isInstructionPath(entry.path))
    .map((entry) => `${entry.path} (${entry.newMode === "000000" ? "deleted" : entry.status})`);
  if (instructions.length > 0) {
    findings.push(
      granted.allowed
        ? info(
            `policy-base: agent instruction files granted via ${granted.reason}: ${instructions.join(", ")}`,
          )
        : fail(
            `policy-base: agent instruction files changed vs base ${baseRef} without human grant: ${instructions.join(", ")} (protected: ${INSTRUCTION_PATH_PATTERNS.join(", ")}). ${GRANT_HINT} Grant check: ${granted.reason}.`,
          ),
    );
  }
  return findings;
}

function writeReport(cwd: string, ok: boolean, findings: PolicyFinding[]): void {
  try {
    writeFileSync(
      resolve(cwd, "policy-base-report.json"),
      `${JSON.stringify({ ok, generatedAt: new Date().toISOString(), findings }, null, 2)}\n`,
    );
  } catch {
    // report is best-effort; the verdict is the return value
  }
}

function findingMark(severity: PolicyFinding["severity"]): string {
  if (severity === "fail") {
    return "x";
  }
  if (severity === "warn") {
    return "!";
  }
  return "i";
}

export function printPolicyFindings(result: { ok: boolean; findings: PolicyFinding[] }): void {
  console.info(`policy-base — ${result.findings.length} finding(s)`);
  for (const finding of result.findings) {
    const mark = findingMark(finding.severity);
    const log = finding.severity === "fail" ? console.error : console.info;
    log(`  ${mark} [${finding.id}/${finding.severity}] ${finding.message}`);
  }
  if (result.ok) {
    console.info("policy-base passed.");
  } else {
    console.error("policy-base failed.");
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return fileURLToPath(import.meta.url) === resolve(entry);
}

/** `--head <ref>` selects the base-run enforcer mode. */
export function parseHeadArg(argv: string[]): string | undefined {
  const index = argv.indexOf("--head");
  if (index === -1) {
    return undefined;
  }
  const value = argv[index + 1];
  if (!value || value.startsWith("-")) {
    throw new Error("--head requires a commit-ish");
  }
  return value;
}

if (isDirectRun()) {
  const headRef = parseHeadArg(process.argv.slice(2));
  const result = runPolicyBase(process.cwd(), process.env, headRef ? { headRef } : {});
  printPolicyFindings(result);
  if (!result.ok) {
    process.exitCode = 1;
  }
}
