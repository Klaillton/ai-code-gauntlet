import { describe, expect, it } from "vitest";
import { matchGlob } from "../../scripts/protect-specs.js";

describe("protect-specs matchGlob", () => {
  it.each([
    ["features/**/*.feature", "features/a.feature", true],
    ["features/**/*.feature", "features/x/y/a.feature", true],
    ["features/**/*.feature", "features/a.txt", false],
    ["features/**/*.feature", "other/features/a.feature", false],
    ["openapi/openapi.yaml", "openapi/openapi.yaml", true],
    ["openapi/openapi.yaml", "app/openapi/openapi.yaml", true],
    ["openapi/openapi.yaml", "openapi/openapi.yml", false],
    ["docs/**", "docs/a/b.md", true],
    ["docs/**", "docs", true],
    ["docs/**", "docsx/a.md", false],
    ["**/*.feature", "a.feature", true],
    ["**/*.feature", "a/b/c.feature", true],
    ["**/*.feature", "a/b/c.featurex", false],
    ["*.md", "README.md", true],
    ["*.md", "docs/README.md", false],
    ["specs/*.yaml", "specs/a.yaml", true],
    ["specs/*.yaml", "specs/sub/a.yaml", false],
    ["file?.txt", "file1.txt", true],
    ["file?.txt", "file12.txt", false],
    ["dot.name/**", "dotXname/a", false],
  ])("matchGlob(%s, %s) is %s", (glob, rel, expected) => {
    expect(matchGlob(rel, glob)).toBe(expected);
  });

  describe("multiple double-star segments", () => {
    const glob = "a/**/b/**/c.feature";
    it.each([
      ["a/b/c.feature", true],
      ["a/x/b/c.feature", true],
      ["a/b/y/c.feature", true],
      ["a/x/y/b/z/w/c.feature", true],
      ["a/x/c.feature", false],
      ["a/b/c.txt", false],
      ["z/a/b/c.feature", false],
    ])("%s is %s", (rel, expected) => {
      expect(matchGlob(rel, glob)).toBe(expected);
    });

    it("shouldProtectBothSegmentsOfAnAdjacentPair", () => {
      expect(matchGlob("features/v1/specs/health.feature", "features/**/specs/**/*.feature")).toBe(
        true,
      );
      expect(matchGlob("features/v1/health.feature", "features/**/specs/**/*.feature")).toBe(false);
    });
  });
});
