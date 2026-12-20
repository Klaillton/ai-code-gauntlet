import { describe, expect, it } from "vitest";
import { matchGlob as shared } from "../../scripts/glob-match.js";
import { matchGlob as fromHolesReview } from "../../scripts/holes-review.js";
import { matchGlob as fromProtectSpecs } from "../../scripts/protect-specs.js";

describe("shared glob matcher", () => {
  it("is the same function behind the holes-review and protect-specs exports", () => {
    expect(fromHolesReview).toBe(shared);
    expect(fromProtectSpecs).toBe(shared);
  });

  describe.each([
    ["shared", shared],
    ["holes-review export", fromHolesReview],
  ])("%s", (_name, matchGlob) => {
    it.each([
      ["src/**", "src/a.ts", true],
      ["src/**", "src/deep/a.ts", true],
      ["src/**", "src", true],
      ["src/**", "srcx/a.ts", false],
      ["docs/holes-review/**/*.md", "docs/holes-review/a.md", true],
      ["docs/holes-review/**/*.md", "docs/holes-review/x/y/a.md", true],
      ["docs/holes-review/**/*.md", "docs/holes-review/a.txt", false],
      ["docs/adr/**/*.md", "docs/adr/0001.md", true],
      ["docs/adr/**/*.md", "docs/adr/sub/0001.md", true],
      ["**/*.feature", "a.feature", true],
      ["**/*.feature", "a/b/c.feature", true],
      ["features/**/*.feature", "features/a.feature", true],
      ["openapi/openapi.yaml", "openapi/openapi.yaml", true],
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
      const glob = "a/**/b/**/c.md";
      it.each([
        ["a/b/c.md", true],
        ["a/x/b/c.md", true],
        ["a/b/y/c.md", true],
        ["a/x/y/b/z/w/c.md", true],
        ["a/x/c.md", false],
        ["a/b/c.txt", false],
        ["z/a/b/c.md", false],
      ])("%s is %s", (rel, expected) => {
        expect(matchGlob(rel, glob)).toBe(expected);
      });

      it("shouldMatchBothSegmentsOfAnAdjacentPair", () => {
        expect(
          matchGlob("features/v1/specs/health.feature", "features/**/specs/**/*.feature"),
        ).toBe(true);
        expect(matchGlob("features/v1/health.feature", "features/**/specs/**/*.feature")).toBe(
          false,
        );
      });
    });
  });
});
