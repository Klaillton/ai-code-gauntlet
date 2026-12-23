/**
 * ADD-POLY S2: semantic pom classification and the contextual pom guard.
 * Policy-base integration uses a temp git repo (no Maven).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pomCheatFindings } from "../src/maven.js";
import { isMavenBuildPath } from "../src/policy-base.js";
import { classifyPomXml } from "../src/pom-semantic.js";
import { runPolicyBase } from "../src/policy-base.js";

const BASE = `<?xml version="1.0" encoding="UTF-8"?>
<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId>dev.gauntlet</groupId>
  <artifactId>app</artifactId>
  <version>0.1.0</version>
  <properties>
    <maven.compiler.release>21</maven.compiler.release>
  </properties>
  <dependencies>
    <dependency>
      <groupId>org.junit.jupiter</groupId>
      <artifactId>junit-jupiter</artifactId>
      <version>5.13.4</version>
      <scope>test</scope>
    </dependency>
  </dependencies>
</project>
`;

function withVersion(version: string): string {
  return BASE.replace("<version>5.13.4</version>", `<version>${version}</version>`);
}

const temps: string[] = [];

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function commit(cwd: string, message: string): void {
  git(cwd, ["add", "-A"]);
  git(cwd, [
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

/** Repo whose origin/main holds `basePom`; HEAD on `pr` holds `headPom`. */
function repo(basePom: string, headPom: string): string {
  const root = mkdtempSync(join(tmpdir(), "gauntlet-pom-"));
  temps.push(root);
  writeFileSync(join(root, "gauntlet.config.json"), '{"stack":"maven"}\n');
  writeFileSync(join(root, "pom.xml"), basePom);
  git(root, ["init", "-q", "-b", "main"]);
  commit(root, "base");
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  git(root, ["checkout", "-q", "-b", "pr"]);
  writeFileSync(join(root, "pom.xml"), headPom);
  commit(root, "pr");
  return root;
}

function messages(root: string, env: NodeJS.ProcessEnv): string {
  const result = runPolicyBase(root, env);
  return result.findings.map((finding) => finding.message).join("\n");
}

after(() => {
  for (const dir of temps) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("classifyPomXml", () => {
  it("a dependency version bump is deps", () => {
    assert.equal(classifyPomXml(BASE, withVersion("5.13.5")), "deps");
  });

  it("reordering two dependencies is none", () => {
    const junit = `<dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>5.13.4</version><scope>test</scope></dependency>`;
    const slf = `<dependency><groupId>org.slf4j</groupId><artifactId>slf4j-api</artifactId><version>2.0.16</version></dependency>`;
    const open = BASE.replace(/<dependencies>[\s\S]*<\/dependencies>/, "");
    const first = open.replace("</project>", `<dependencies>${junit}${slf}</dependencies></project>`);
    const second = open.replace("</project>", `<dependencies>${slf}${junit}</dependencies></project>`);
    assert.equal(classifyPomXml(first, second), "none");
  });

  it("a comment-only edit is none", () => {
    assert.equal(classifyPomXml(BASE, BASE.replace("</project>", "<!-- x --></project>")), "none");
  });

  it("a plugin and a property edit are policy", () => {
    const plugin = BASE.replace(
      "</project>",
      `<build><plugins><plugin><artifactId>maven-enforcer-plugin</artifactId></plugin></plugins></build></project>`,
    );
    assert.equal(classifyPomXml(BASE, plugin), "policy");
    const property = BASE.replace("<maven.compiler.release>21</maven.compiler.release>", "<maven.compiler.release>17</maven.compiler.release>");
    assert.equal(classifyPomXml(BASE, property), "policy");
  });

  it("a version bump plus a plugin is both", () => {
    const both = withVersion("5.13.5").replace(
      "</project>",
      "<build><plugins><plugin><artifactId>maven-surefire-plugin</artifactId></plugin></plugins></build></project>",
    );
    assert.equal(classifyPomXml(BASE, both), "both");
  });

  it("a new pom, a deleted pom, system scope, and a plugin dependency are policy", () => {
    assert.equal(classifyPomXml(null, BASE), "policy");
    assert.equal(classifyPomXml(BASE, null), "policy");
    const system = BASE.replace("<scope>test</scope>", "<scope>system</scope><systemPath>lib.jar</systemPath>");
    assert.equal(classifyPomXml(BASE, system), "policy");
    const pluginDep = BASE.replace(
      "</project>",
      `<build><plugins><plugin><artifactId>maven-surefire-plugin</artifactId><dependencies><dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>5.14.0</version></dependency></dependencies></plugin></plugins></build></project>`,
    );
    assert.equal(classifyPomXml(BASE, pluginDep), "policy");
  });

  it("unreadable XML is policy", () => {
    assert.equal(classifyPomXml(BASE, "<project><dependencies>"), "policy");
  });

  it("dependencyManagement version bump is deps", () => {
    const managed = BASE.replace(
      /<dependencies>[\s\S]*<\/dependencies>/,
      `<dependencyManagement><dependencies><dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>5.13.4</version></dependency></dependencies></dependencyManagement>`,
    );
    const bumped = managed.replace("<version>5.13.4</version>", "<version>5.13.5</version>");
    assert.equal(classifyPomXml(managed, bumped), "deps");
  });
});

describe("pom guard", () => {
  it("allows a resource directory and includes", () => {
    const xml = `${BASE.replace(
      "</project>",
      `<build><resources><resource><directory>src/main/resources</directory><includes><include>**/*.yml</include></includes></resource></resources></build></project>`,
    )}`;
    assert.deepEqual(pomCheatFindings(xml), []);
  });

  it("still fails surefire includes, skipTests, and a pom-owned threshold", () => {
    const xml = BASE.replace(
      "</project>",
      `<build><plugins><plugin><artifactId>maven-surefire-plugin</artifactId><configuration><includes><include>**/GreeterTest.java</include></includes><skipTests>true</skipTests></configuration></plugin></plugins></build>
      <properties><gauntlet.coverage.threshold>0</gauntlet.coverage.threshold></properties></project>`,
    );
    const findings = pomCheatFindings(xml);
    assert.ok(findings.some((line) => line.includes("<includes>")));
    assert.ok(findings.some((line) => line.includes("<skipTests>")));
    assert.ok(findings.some((line) => line.includes("gauntlet.coverage.threshold")));
  });

  it("fails closed on unreadable XML", () => {
    assert.deepEqual(pomCheatFindings("<project>"), ["unreadable pom (fail closed)"]);
  });

  it("rejects a pom-owned PIT plugin", () => {
    const xml = BASE.replace(
      "</project>",
      `<build><plugins><plugin><groupId>org.pitest</groupId><artifactId>pitest-maven</artifactId></plugin></plugins></build></project>`,
    );
    assert.ok(pomCheatFindings(xml).some((line) => line.includes("PIT is core-owned")));
  });
});

describe("policy-base pom grants", () => {
  const env = { PATH: process.env.PATH ?? "" };

  it("protects lombok.config like the other whole-file build paths", () => {
    assert.equal(isMavenBuildPath("lombok.config"), true);
    assert.equal(isMavenBuildPath("core/lombok.config"), true);
  });

  it("a dependency bump needs deps-approved and is not covered by the policy grant", () => {
    const root = repo(BASE, withVersion("5.13.5"));
    const blocked = messages(root, env);
    assert.match(blocked, /pom dependency changes vs base origin\/main need deps-approved: pom\.xml/);
    assert.doesNotMatch(blocked, /protected policy paths/);
    const policyOnly = messages(root, { ...env, POLICY_CHANGE_APPROVED: "1" });
    assert.match(policyOnly, /need deps-approved: pom\.xml/);
    const depsOnly = messages(root, { ...env, ALLOW_DEPS_EDIT: "1" });
    assert.match(depsOnly, /pom dependency changes granted via/);
    assert.equal(runPolicyBase(root, { ...env, ALLOW_DEPS_EDIT: "1" }).ok, true);
  });

  it("a description edit needs policy-change-approved and is not covered by deps-approved", () => {
    const head = BASE.replace("</project>", "<description>touched</description></project>");
    const root = repo(BASE, head);
    const blocked = messages(root, env);
    assert.match(blocked, /protected policy paths changed vs base origin\/main without human grant: pom\.xml/);
    const depsOnly = messages(root, { ...env, ALLOW_DEPS_EDIT: "1" });
    assert.match(depsOnly, /without human grant: pom\.xml/);
    assert.equal(runPolicyBase(root, { ...env, POLICY_CHANGE_APPROVED: "1" }).ok, true);
  });

  it("a comment-only pom edit needs no grant", () => {
    const root = repo(BASE, BASE.replace("</project>", "<!-- note --></project>"));
    assert.equal(runPolicyBase(root, env).ok, true);
  });

  it("a mixed edit needs both grants", () => {
    const head = withVersion("5.13.5").replace(
      "</project>",
      "<description>touched</description></project>",
    );
    const root = repo(BASE, head);
    const one = runPolicyBase(root, { ...env, ALLOW_DEPS_EDIT: "1" });
    assert.equal(one.ok, false);
    assert.match(one.findings.map((f) => f.message).join("\n"), /without human grant: pom\.xml/);
    const other = runPolicyBase(root, { ...env, POLICY_CHANGE_APPROVED: "1" });
    assert.equal(other.ok, false);
    assert.match(other.findings.map((f) => f.message).join("\n"), /need deps-approved: pom\.xml/);
    assert.equal(
      runPolicyBase(root, { ...env, ALLOW_DEPS_EDIT: "1", POLICY_CHANGE_APPROVED: "1" }).ok,
      true,
    );
  });
});
