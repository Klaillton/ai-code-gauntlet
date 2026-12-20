import { sep } from "node:path";

/**
 * Shared glob matcher for protect-specs, holes-review (and through it spec-code and adr-lint).
 * One implementation so every gate reads a glob the same way.
 */
const GLOB_META = /[.+^$(){}|[\]\\]/g;

/**
 * Glob to RegExp. "*" is any run of non-"/" characters, "?" one non-"/" character, "**" followed
 * by "/" is zero or more directories, any other "**" is anything including "/". Every other
 * character is literal. Any number of double-star segments works.
 */
function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern.charAt(index);
    if (char === "*" && pattern.charAt(index + 1) === "*") {
      if (pattern.charAt(index + 2) === "/") {
        source += "(?:.*/)?";
        index += 2;
      } else {
        source += ".*";
        index += 1;
      }
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(GLOB_META, "\\$&");
    }
  }
  return new RegExp("^" + source + "$");
}

export function matchGlob(rel: string, glob: string): boolean {
  const normalized = rel.split(sep).join("/");
  const pattern = glob.split(sep).join("/");
  if (!/[*?]/.test(pattern)) {
    return normalized === pattern || normalized.endsWith("/" + pattern);
  }
  if (pattern.endsWith("/**") && normalized === pattern.slice(0, -3)) {
    return true;
  }
  return globToRegExp(pattern).test(normalized);
}
