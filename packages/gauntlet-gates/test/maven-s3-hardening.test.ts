/**
 * Post-#99 hardening regression + false-green mutation tests for S2/S3 Maven gates.
 * Each test fails if its corresponding fix is reverted.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { ARCHUNIT_VERSION, rulesCacheDir } from "../src/maven-arch.js";
import {
  changedMainFiles,
  crapAdapter,
  javaMethods,
  methodCoverage,
  violationsForSource,
} from "../src/maven-crap.js";
import { scoreMutations, targetClassesForSource, zeroMutantClasses } from "../src/maven-pit.js";
import { runPolicyBase } from "../src/policy-base.js";
import { classifyPomXml } from "../src/pom-semantic.js";

const POM_BASE = `<?xml version="1.0" encoding="UTF-8"?>
<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId>dev.gauntlet</groupId>
  <artifactId>app</artifactId>
  <version>0.1.0</version>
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

const temps: string[] = [];

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
}

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function commitAll(cwd: string, message: string): void {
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

function initPrRepo(baseFiles: Record<string, string>, prFiles: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "gauntlet-harden-"));
  temps.push(root);
  writeTree(root, baseFiles);
  git(root, ["init", "-q", "-b", "main"]);
  commitAll(root, "base");
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  git(root, ["checkout", "-q", "-b", "pr"]);
  writeTree(root, prFiles);
  commitAll(root, "pr");
  return root;
}

const CLEAN_ENV: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "" };

after(() => {
  for (const dir of temps) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("1. changedMainFiles in subdirectory Maven repo", () => {
  it("strips repoPrefix for root and reactor modules and ignores sibling trees", () => {
    const messyJava = `package demo;
public class Greeter {
  public static String messy(String s) {
    if (s == null) { return "a"; }
    if (s.isEmpty()) { return "b"; }
    if (s.length() > 2 && s.contains("x")) { return "c"; }
    return s;
  }
}
`;
    const repo = initPrRepo(
      {
        "apps/api/gauntlet.config.json": '{"stack":"maven"}\n',
        "apps/api/pom.xml": POM_BASE,
        "apps/api/src/main/java/demo/Greeter.java": "package demo;\npublic class Greeter {}\n",
        "apps/api/core/src/main/java/demo/Core.java": "package demo;\npublic class Core {}\n",
        "apps/other/src/main/java/demo/Other.java": "package demo;\npublic class Other {}\n",
      },
      {
        "apps/api/src/main/java/demo/Greeter.java": messyJava,
        "apps/api/core/src/main/java/demo/Core.java":
          "package demo;\npublic class Core { static int f() { return 1; } }\n",
        "apps/other/src/main/java/demo/Other.java":
          "package demo;\npublic class Other { static int g() { return 2; } }\n",
      },
    );
    const appRoot = join(repo, "apps/api");
    const modules = [
      { dir: ".", packaging: "jar", artifactId: "app" },
      { dir: "core", packaging: "jar", artifactId: "core" },
    ];
    const changed = changedMainFiles(appRoot, modules, CLEAN_ENV);
    assert.equal(changed.error, undefined);
    assert.deepEqual(changed.files.map((f) => `${f.moduleDir}:${f.sourceRel}`).sort(), [
      ".:demo/Greeter.java",
      "core:demo/Core.java",
    ]);

    // End-to-end crapAdapter check on the subdir repo: uncovered messy method must FAIL, not skip.
    const stage = mkdtempSync(join(tmpdir(), "gauntlet-stage-"));
    temps.push(stage);
    writeTree(stage, {
      "src/main/java/demo/Greeter.java": messyJava,
      "target/site/jacoco/jacoco.xml": `<report name="app"><package name="demo"><sourcefile name="Greeter.java">
        <line nr="4" mi="1" ci="0" mb="0" cb="0"/>
        <line nr="5" mi="1" ci="0" mb="0" cb="0"/>
        <line nr="6" mi="1" ci="0" mb="0" cb="0"/>
        <line nr="7" mi="1" ci="0" mb="0" cb="0"/>
      </sourcefile></package></report>`,
    });
    const adapter = crapAdapter(
      appRoot,
      stage,
      [{ dir: ".", packaging: "jar", artifactId: "app" }],
      CLEAN_ENV,
    );
    const res = adapter.parser("", "", 0);
    assert.ok(res.metric > 0, "subdir CRAP violation must fail closed, not differential-skip");
    assert.match(res.detail.join("\n"), /Greeter\.java.*messy.*CRAP/);
  });
});

describe("2. pom-semantic hardening", () => {
  it("detects system scope on a second <scope> element via .some()", () => {
    const dupSystem = POM_BASE.replace(
      "<scope>test</scope>",
      "<scope>test</scope><scope>system</scope>",
    );
    assert.equal(classifyPomXml(POM_BASE, dupSystem), "policy");
  });

  it("classifies <dependency> edits inside <profile> as policy", () => {
    const withProfile = POM_BASE.replace(
      "</project>",
      `<profiles><profile><id>dev</id><dependencies><dependency><groupId>org.slf4j</groupId><artifactId>slf4j-api</artifactId><version>2.0.15</version></dependency></dependencies></profile></profiles></project>`,
    );
    const bumpedProfile = withProfile.replace(
      "<version>2.0.15</version>",
      "<version>2.0.16</version>",
    );
    assert.equal(classifyPomXml(withProfile, bumpedProfile), "policy");
    const both = bumpedProfile.replace("<version>5.13.4</version>", "<version>5.13.5</version>");
    assert.equal(classifyPomXml(withProfile, both), "both");
  });

  it("classifies <scope>import</scope> BOM edits as policy without poisoning normal dep bumps", () => {
    const bomDep = (ver: string) =>
      `<dependencyManagement><dependencies><dependency><groupId>org.junit</groupId><artifactId>junit-bom</artifactId><version>${ver}</version><type>pom</type><scope>import</scope></dependency></dependencies></dependencyManagement>`;
    const addedBom = POM_BASE.replace("</project>", `${bomDep("5.13.4")}</project>`);
    const bumpedBom = POM_BASE.replace("</project>", `${bomDep("5.13.5")}</project>`);
    assert.equal(classifyPomXml(POM_BASE, addedBom), "policy");
    assert.equal(classifyPomXml(addedBom, bumpedBom), "policy");

    const dupImport = POM_BASE.replace(
      "<scope>test</scope>",
      "<scope>compile</scope><scope>import</scope>",
    );
    assert.notEqual(classifyPomXml(POM_BASE, dupImport), "deps");

    const normalBumpWithBom = addedBom.replace(
      "<version>5.13.4</version>",
      "<version>5.13.5</version>",
    );
    assert.equal(classifyPomXml(addedBom, normalBumpWithBom), "deps");
  });
});

describe("3. policy-base classifyPomPath in subdirectory Maven repo", () => {
  it("classifies subdir pom.xml deps-only bump without duplicating repoPrefix (local and headRef)", () => {
    const bumped = POM_BASE.replace("<version>5.13.4</version>", "<version>5.13.5</version>");
    const repo = initPrRepo(
      { "apps/api/gauntlet.config.json": '{"stack":"maven"}\n', "apps/api/pom.xml": POM_BASE },
      { "apps/api/pom.xml": bumped },
    );
    const appRoot = join(repo, "apps/api");
    const blocked = runPolicyBase(appRoot, CLEAN_ENV);
    assert.equal(blocked.ok, false);
    const msg = blocked.findings.map((f) => f.message).join("\n");
    assert.match(msg, /need deps-approved: apps\/api\/pom\.xml/);
    assert.doesNotMatch(msg, /protected policy paths/);

    assert.equal(runPolicyBase(appRoot, { ...CLEAN_ENV, ALLOW_DEPS_EDIT: "1" }).ok, true);
    assert.equal(
      runPolicyBase(appRoot, { ...CLEAN_ENV, ALLOW_DEPS_EDIT: "1" }, { headRef: "HEAD" }).ok,
      true,
    );
  });

  it("still requires policy-change-approved for a policy edit in a subdir pom.xml", () => {
    const policyEdit = POM_BASE.replace("</project>", "<description>x</description></project>");
    const repo = initPrRepo(
      { "apps/api/gauntlet.config.json": '{"stack":"maven"}\n', "apps/api/pom.xml": POM_BASE },
      { "apps/api/pom.xml": policyEdit },
    );
    const appRoot = join(repo, "apps/api");
    assert.equal(runPolicyBase(appRoot, { ...CLEAN_ENV, ALLOW_DEPS_EDIT: "1" }).ok, false);
    assert.equal(runPolicyBase(appRoot, { ...CLEAN_ENV, POLICY_CHANGE_APPROVED: "1" }).ok, true);
  });
});

describe("4. maven-arch RULES_JAVA hash in cache key", () => {
  it("includes a SHA-256 hash of RULES_JAVA and changes path when rules source changes", () => {
    const defaultDir = rulesCacheDir();
    assert.match(
      defaultDir,
      new RegExp(`archunit-${ARCHUNIT_VERSION.replaceAll(".", "\\.")}-[0-9a-f]{16}$`),
    );
    assert.equal(rulesCacheDir(), defaultDir);
    assert.notEqual(rulesCacheDir("class A {}"), rulesCacheDir("class B {}"));
  });
});

describe("5. maven-crap 0-line fail-closed, records, and anonymous classes", () => {
  it("fails closed when a changed method has 0 lines in JaCoCo", () => {
    const otherLine = new Map([[99, { nr: 99, mi: 0, ci: 3, mb: 0, cb: 0 }]]);
    assert.equal(methodCoverage(new Map(), 2, 5), undefined);
    assert.equal(methodCoverage(otherLine, 2, 5), undefined);
    const src = `class M {
      static int f(int x) { return x + 1; }
    }`;
    const judged = violationsForSource("M.java", src, new Set([2]), otherLine);
    assert.match(judged.error ?? "", /no JaCoCo lines for f/);
  });

  it("parses Java record compact constructors and methods without swallowing the record body", () => {
    const src = `package demo;
@SuppressWarnings("all")
public record Money(long cents) implements Comparable<Money> {
  public Money {
    if (cents < 0) { throw new IllegalArgumentException(); }
    if (cents > 100 && cents < 200) { throw new IllegalArgumentException(); }
  }
  public Money add(Money other) {
    return new Money(this.cents + other.cents);
  }
  @Override
  public int compareTo(Money other) {
    return Long.compare(this.cents, other.cents);
  }
}
`;
    const methods = javaMethods(src);
    assert.ok(methods);
    assert.deepEqual(
      methods.map((m) => m.name),
      ["Money", "add", "compareTo"],
    );
    assert.equal(methods[0]?.complexity, 4);
    assert.equal(methods[1]?.complexity, 1);

    const uncovered = new Map([
      [5, { nr: 5, mi: 1, ci: 0, mb: 0, cb: 0 }],
      [6, { nr: 6, mi: 1, ci: 0, mb: 0, cb: 0 }],
    ]);
    const judged = violationsForSource("Money.java", src, new Set([5]), uncovered);
    assert.equal(judged.error, undefined);
    assert.equal(judged.violations.length, 1);
    assert.equal(judged.violations[0]?.name, "Money");
  });

  it("parses methods inside anonymous classes (in method body, call arg, and field init)", () => {
    const src = `class Runner {
  private final Runnable field = new Runnable() {
    @Override
    public void run() {
      if (true) { return; }
    }
  };
  public void submit(boolean a, boolean b) {
    use(new Runnable() {
      @Override
      public void run() {
        if (a) { return; }
        if (b) { return; }
        if (a && b) { return; }
      }
    });
  }
}
`;
    const methods = javaMethods(src);
    assert.ok(methods);
    assert.deepEqual(
      methods.map((m) => m.name),
      ["run", "submit", "run"],
    );
    assert.equal(methods[1]?.complexity, 1);
    assert.equal(methods[2]?.complexity, 5);

    const lines = new Map([
      [9, { nr: 9, mi: 0, ci: 2, mb: 0, cb: 0 }],
      [12, { nr: 12, mi: 1, ci: 0, mb: 0, cb: 0 }],
      [13, { nr: 13, mi: 1, ci: 0, mb: 0, cb: 0 }],
      [14, { nr: 14, mi: 1, ci: 0, mb: 0, cb: 0 }],
    ]);
    const judged = violationsForSource("Runner.java", src, new Set([12]), lines);
    assert.equal(judged.error, undefined);
    assert.equal(judged.violations.length, 1);
    assert.equal(judged.violations[0]?.name, "run");
  });
});

describe("6. maven-pit per-class zero-mutant fail-closed and package-private classes", () => {
  it("fails closed when module total > 0 but one changed class has 0 mutants", () => {
    const xml = `<mutations>
      <mutation detected='true' status='KILLED'><mutatedClass>demo.Greeter</mutatedClass></mutation>
      <mutation detected='true' status='KILLED'><mutatedClass>demo.Greeter$1</mutatedClass></mutation>
    </mutations>`;
    const score = scoreMutations(xml);
    assert.ok(score);
    assert.equal(score.total, 2);
    assert.deepEqual(zeroMutantClasses(score, ["demo.Greeter"]), []);
    assert.deepEqual(zeroMutantClasses(score, ["demo.Greeter", "demo.Second"]), ["demo.Second"]);
  });

  it("extracts top-level package-private classes in the same .java file and fails closed on non-mutable files", () => {
    const src = `package demo;
public class Greeter {
  static String greet() { return Helper.hi(); }
}
class Helper {
  static String hi() { return "hi"; }
}
record Tag(int id) {}
`;
    assert.deepEqual(targetClassesForSource("demo/Greeter.java", src), [
      "demo.Greeter",
      "demo.Helper",
      "demo.Tag",
    ]);
    assert.deepEqual(targetClassesForSource("demo/Greeter.java", src, new Set([6])), [
      "demo.Helper",
    ]);
    assert.deepEqual(
      targetClassesForSource("demo/Marker.java", "package demo; public interface Marker {}"),
      [],
    );
    assert.equal(targetClassesForSource("demo/Bad.java", "class Bad { /*"), undefined);
  });
});
