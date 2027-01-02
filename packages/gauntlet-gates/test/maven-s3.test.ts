import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pomCheatFindings } from "../src/maven.js";
import { forbiddenPackages } from "../src/maven-arch.js";
import { classNameOf, javaMethods, violationsForSource } from "../src/maven-crap.js";
import { insertPitestPlugin, scoreMutations } from "../src/maven-pit.js";

const GREETER = `package demo;

public final class Greeter {
  private Greeter() {}

  public static String greet(String name) {
    return "hello " + name;
  }
}
`;

describe("javaMethods", () => {
  it("counts methods and not if-statements", () => {
    const methods = javaMethods(GREETER);
    assert.ok(methods);
    assert.deepEqual(
      methods.map((method) => method.name),
      ["Greeter", "greet"],
    );
    assert.equal(methods.find((method) => method.name === "greet")?.complexity, 1);
  });

  it("counts decisions inside a method", () => {
    const source = `class M {
      static String messy(String name) {
        if (name == null) { return "a"; }
        if (name.isEmpty()) { return "b"; }
        if (name.length() > 2 && name.contains("x")) { return "c"; }
        return name;
      }
    }`;
    const methods = javaMethods(source);
    assert.equal(methods?.find((method) => method.name === "messy")?.complexity, 5);
  });

  it("fails closed on an unclosed comment", () => {
    assert.equal(javaMethods("class M { /* "), undefined);
  });
});

describe("CRAP", () => {
  it("flags an uncovered method above 8 and passes a covered one-liner", () => {
    const source = `class M {
      static String greet(String name) { return "hello " + name; }
      static String messy(String name) {
        if (name == null) { return "a"; }
        if (name.isEmpty()) { return "b"; }
        return name;
      }
    }`;
    const lines = new Map([
      [2, { nr: 2, mi: 0, ci: 2, mb: 0, cb: 0 }],
      [4, { nr: 4, mi: 1, ci: 0, mb: 0, cb: 0 }],
      [5, { nr: 5, mi: 1, ci: 0, mb: 0, cb: 0 }],
      [6, { nr: 6, mi: 1, ci: 0, mb: 0, cb: 0 }],
    ]);
    const judged = violationsForSource("M.java", source, new Set([2, 3, 4, 5, 6]), lines);
    assert.equal(judged.error, undefined);
    assert.equal(judged.violations.length, 1);
    assert.equal(judged.violations[0]?.name, "messy");
    assert.ok((judged.violations[0]?.crap ?? 0) > 8);
  });
});

describe("PIT score and plugin insert", () => {
  it("scores killed, survived, and timeouts", () => {
    const xml = `<mutations>
      <mutation detected='true' status='KILLED'></mutation>
      <mutation detected='false' status='SURVIVED'></mutation>
      <mutation detected='false' status='NO_COVERAGE'></mutation>
      <mutation detected='false' status='TIMED_OUT'></mutation>
      <mutation detected='false' status='NON_VIABLE'></mutation>
    </mutations>`;
    const score = scoreMutations(xml);
    assert.ok(score);
    assert.equal(score.total, 4);
    assert.equal(score.killed, 1);
    assert.equal(score.hardFail, 1);
    assert.equal(score.score, 25);
  });

  it("zero mutants is an empty score", () => {
    const score = scoreMutations("<mutations></mutations>");
    assert.equal(score?.total, 0);
    assert.equal(scoreMutations("not xml"), undefined);
  });

  it("inserts the core plugin into a pom with no build, a build, and existing plugins", () => {
    const bare = insertPitestPlugin("<project></project>");
    assert.ok(bare?.includes("pitest-maven"));
    assert.ok(bare?.includes("parseSurefireConfig"));
    const withBuild = insertPitestPlugin("<project><build><finalName>x</finalName></build></project>");
    assert.ok(withBuild?.includes("<build><plugins><plugin>"));
    const withPlugins = insertPitestPlugin(
      "<project><build><plugins><plugin><artifactId>other</artifactId></plugin></plugins></build></project>",
    );
    assert.ok(withPlugins?.indexOf("pitest-maven") < (withPlugins?.indexOf("other") ?? 0));
    const profileOnly = insertPitestPlugin(
      "<project><profiles><profile><build><plugins></plugins></build></profile></profiles></project>",
    );
    assert.ok(profileOnly?.includes("<build><plugins><plugin>"));
    assert.equal(profileOnly?.match(/pitest-maven/g)?.length, 1);
  });
});

describe("ArchUnit package list", () => {
  it("keeps the defaults and rejects a bad extra pattern", () => {
    const ok = forbiddenPackages(["java.util.."]);
    assert.ok(Array.isArray(ok));
    assert.ok(ok.includes("org.junit.."));
    assert.ok(ok.includes("java.util.."));
    const bad = forbiddenPackages(["java util"]);
    assert.ok(!Array.isArray(bad) && bad.error.includes("invalid"));
  });

  it("maps a main source path to a class name", () => {
    assert.equal(classNameOf("demo/Greeter.java"), "demo.Greeter");
    assert.equal(classNameOf("package-info.java"), undefined);
  });
});

describe("pom guard PIT", () => {
  it("rejects an org.pitest coordinate and targetClasses", () => {
    const xml = `<project><build><plugins><plugin><groupId>org.pitest</groupId><artifactId>pitest-maven</artifactId><configuration><targetClasses><param>demo.*</param></targetClasses></configuration></plugin></plugins></build></project>`;
    const findings = pomCheatFindings(xml);
    assert.ok(findings.some((line) => line.includes("org.pitest")));
    assert.ok(findings.some((line) => line.includes("<targetClasses>")));
  });
});
