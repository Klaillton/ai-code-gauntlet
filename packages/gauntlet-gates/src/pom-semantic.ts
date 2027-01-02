/**
 * ADD-POLY S2 — semantic pom diff.
 *
 * The core does not run Maven to compute an effective POM (a plugin could hide in that
 * resolution). It classifies the XML diff:
 * - dependency / dependencyManagement coordinates only → `deps` (`deps-approved`)
 * - anything else, a new or deleted pom, or XML the parser cannot read → `policy`
 * - both → both grants
 * - comments and whitespace only → `none`
 *
 * A dependency that lives under build, plugin, pluginManagement or reporting stays in the
 * policy half (a plugin classpath is not a library bump). `system` scope or `systemPath`
 * makes any real change policy. Parent, properties, plugins and modules are policy.
 * The Maven Enforcer Plugin is not executed; configuring it is a plugin change.
 */
export type PomClass = "none" | "deps" | "policy" | "both";

export type PomNode = {
  name: string;
  attrs: [string, string][];
  children: PomNode[];
  text: string;
};

const POLICY_ANCESTORS = new Set([
  "plugin",
  "pluginManagement",
  "build",
  "reporting",
  "profile",
  "profiles",
]);

/** Drops XML comments by scanning. An unclosed comment drops the rest (the diff then moves). */
export function stripXmlComments(xml: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const open = xml.indexOf("<!--", from);
    if (open === -1) {
      return out + xml.slice(from);
    }
    out += xml.slice(from, open);
    const close = xml.indexOf("-->", open + 4);
    if (close === -1) {
      return out;
    }
    from = close + 3;
  }
}

function underPolicy(ancestors: readonly string[]): boolean {
  return ancestors.some((name) => POLICY_ANCESTORS.has(name));
}

/**
 * One project element, or undefined (fail closed). `<!DOCTYPE` and other `<!` markup
 * are refused: this parser does not resolve entities.
 */
export function parsePom(xml: string): PomNode | undefined {
  const src = stripXmlComments(xml).replace(/^\uFEFF/, "");
  const root: PomNode = { name: "#root", attrs: [], children: [], text: "" };
  const stack: PomNode[] = [root];
  let index = 0;
  while (index < src.length) {
    const next = src.indexOf("<", index);
    if (next === -1) {
      stack.at(-1)!.text += src.slice(index);
      break;
    }
    stack.at(-1)!.text += src.slice(index, next);
    if (src.startsWith("<!", next)) {
      return undefined;
    }
    if (src.startsWith("<?", next)) {
      const end = src.indexOf("?>", next + 2);
      if (end === -1) {
        return undefined;
      }
      index = end + 2;
      continue;
    }
    if (src.startsWith("</", next)) {
      const end = src.indexOf(">", next + 2);
      if (end === -1) {
        return undefined;
      }
      const name = src.slice(next + 2, end).trim();
      const current = stack.pop();
      if (!current || current.name !== name || stack.length === 0) {
        return undefined;
      }
      index = end + 1;
      continue;
    }
    const opened = readStartTag(src, next);
    if (!opened) {
      return undefined;
    }
    const node: PomNode = { name: opened.name, attrs: opened.attrs, children: [], text: "" };
    stack.at(-1)!.children.push(node);
    if (!opened.selfClosing) {
      stack.push(node);
    }
    index = opened.next;
  }
  if (stack.length !== 1) {
    return undefined;
  }
  const projects = root.children.filter((child) => child.name === "project");
  if (projects.length !== 1 || root.children.length !== 1) {
    return undefined;
  }
  return projects[0];
}

function readStartTag(
  src: string,
  at: number,
): { name: string; attrs: [string, string][]; selfClosing: boolean; next: number } | undefined {
  let index = at + 1;
  const nameStart = index;
  while (index < src.length && /[\w:.-]/.test(src[index]!)) {
    index += 1;
  }
  const name = src.slice(nameStart, index);
  if (name.length === 0 || index === nameStart) {
    return undefined;
  }
  const attrs: [string, string][] = [];
  for (;;) {
    while (index < src.length && /\s/.test(src[index]!)) {
      index += 1;
    }
    if (index >= src.length) {
      return undefined;
    }
    if (src[index] === ">") {
      return { name, attrs, selfClosing: false, next: index + 1 };
    }
    if (src.startsWith("/>", index)) {
      return { name, attrs, selfClosing: true, next: index + 2 };
    }
    const attrStart = index;
    while (index < src.length && /[\w:.-]/.test(src[index]!)) {
      index += 1;
    }
    const attr = src.slice(attrStart, index);
    if (attr.length === 0 || src[index] !== "=") {
      return undefined;
    }
    index += 1;
    const quote = src[index];
    if (quote !== '"' && quote !== "'") {
      return undefined;
    }
    const valueStart = index + 1;
    const valueEnd = src.indexOf(quote, valueStart);
    if (valueEnd === -1) {
      return undefined;
    }
    attrs.push([attr, src.slice(valueStart, valueEnd)]);
    index = valueEnd + 1;
  }
}

function hasScope(node: PomNode, target: string): boolean {
  return node.children.some(
    (child) => child.name === "scope" && child.text.trim().toLowerCase() === target,
  );
}

function isSystemDep(node: PomNode): boolean {
  if (hasScope(node, "system")) {
    return true;
  }
  return node.children.some((child) => child.name === "systemPath");
}

function isImportDep(node: PomNode): boolean {
  return hasScope(node, "import");
}

function serialize(node: PomNode): string {
  const attrs = [...node.attrs]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, value]) => ` ${key}="${value}"`)
    .join("");
  const text = node.text.trim();
  const kids = node.children.map((child) => serialize(child)).join("");
  return `<${node.name}${attrs}>${text}${kids}</${node.name}>`;
}

type Split = { kept?: PomNode; deps: string[]; poison: boolean };

function splitNode(node: PomNode, ancestors: readonly string[]): Split {
  const extract =
    node.name === "dependency" &&
    ancestors.includes("dependencies") &&
    !underPolicy(ancestors) &&
    !isImportDep(node);
  if (extract) {
    return { deps: [serialize(node)], poison: isSystemDep(node) };
  }
  const deps: string[] = [];
  let poison = false;
  const children: PomNode[] = [];
  for (const child of node.children) {
    const part = splitNode(child, [...ancestors, node.name]);
    deps.push(...part.deps);
    poison = poison || part.poison;
    if (part.kept) {
      children.push(part.kept);
    }
  }
  const dropWrapper =
    children.length === 0 &&
    node.text.trim().length === 0 &&
    (node.name === "dependencies" || node.name === "dependencyManagement") &&
    !underPolicy(ancestors);
  if (dropWrapper) {
    return { deps, poison };
  }
  return {
    kept: { name: node.name, attrs: node.attrs, children, text: node.text },
    deps,
    poison,
  };
}

type Model = { deps: string; rest: string; poison: boolean };

function modelOf(xml: string): Model | undefined {
  const tree = parsePom(xml);
  if (!tree) {
    return undefined;
  }
  const split = splitNode(tree, []);
  if (!split.kept) {
    return undefined;
  }
  const deps = [...split.deps].sort((a, b) => a.localeCompare(b)).join("\n");
  return { deps, rest: serialize(split.kept), poison: split.poison };
}

/**
 * `null` means that side has no pom. A present pom that does not parse is policy.
 */
export function classifyPomXml(base: string | null, head: string | null): PomClass {
  if (base === null || head === null) {
    return base === head ? "none" : "policy";
  }
  const before = modelOf(base);
  const after = modelOf(head);
  if (!before || !after) {
    return "policy";
  }
  const depsChanged = before.deps !== after.deps;
  const restChanged = before.rest !== after.rest;
  if (!depsChanged && !restChanged) {
    return "none";
  }
  if (before.poison || after.poison) {
    return "policy";
  }
  if (depsChanged && restChanged) {
    return "both";
  }
  return depsChanged ? "deps" : "policy";
}
