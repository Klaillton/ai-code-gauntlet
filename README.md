# AI Code Gauntlet

**Kit** for disciplined AI-assisted development (Uncle Bob-style constraints on a modern TS stack).

This repo is **not** only a Todo app. It is:

| Path                                                                                 | Role                                                                  |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| [`templates/ts-node-web`](./templates/ts-node-web)                                   | **Greenfield skeleton** (health-only, lenient D3)                     |
| [`examples/todo`](./examples/todo)                                                   | **Full demo** that proves every gate (strict)                         |
| [`packages/create-ai-gauntlet`](./packages/create-ai-gauntlet)                       | CLI: `create` + `adopt`                                               |
| [`packages/gauntlet-gates`](./packages/gauntlet-gates)                               | Canonical verify scripts (`gates:sync` / `gates:check`)               |
| [`docs/adr/ADR-0001-add-poly.md`](./docs/adr/ADR-0001-add-poly.md)                   | ADD-POLY: adapter contract, `stack`, Maven skeleton (S1)              |
| [`docs/ADR-gates-source.md`](./docs/ADR-gates-source.md)                             | B1: one copy of gate scripts                                          |
| [`docs/`](./docs)                                                                    | Premises, greenfield, adopt, original plan, [roadmap](./docs/plan.md) |
| [`docs/ADR-spec-sync-drift.md`](./docs/ADR-spec-sync-drift.md)                       | Spec-sync drift catalog (D1–D15)                                      |
| [`docs/ADR-phase2-deps-spec-review.md`](./docs/ADR-phase2-deps-spec-review.md)       | Phase 2: deps-lock + spec-review                                      |
| [`docs/ADR-phase2-mutation-complexity.md`](./docs/ADR-phase2-mutation-complexity.md) | Phase 2: mutation + complexity                                        |
| [`docs/ADR-secrets-privacy.md`](./docs/ADR-secrets-privacy.md)                       | secrets-scan: credentials + PII hard gate                             |
| [`docs/ADR-arch-bound.md`](./docs/ADR-arch-bound.md)                                 | arch-bound: domain must not import infra                              |
| [`docs/ADR-gherkin-mutation.md`](./docs/ADR-gherkin-mutation.md)                     | Gherkin mutation + differential unit mutation                         |
| [`docs/six-pack.md`](./docs/six-pack.md)                                             | Role playbook (not a swarm)                                           |

```
Gherkin (human-owned)      -> behavior (protect-specs)
OpenAPI (human-owned)      -> HTTP shape (protect-specs)
package manifests          -> deps-lock (human grant)
policy (CHANGE-4)          -> policy-base: config read from base; config/scripts/test+tsconfig+eslint configs/.github diff needs policy-change-approved
agent instruction files    -> policy-base: AGENTS.md/CLAUDE.md/.cursor/.claude/... changes need policy-change-approved; symlinks to them always fail
secrets / PII              -> secrets-scan (fail-closed; no ALLOW_SECRETS)
domain isolation           -> arch-bound (no HTTP/UI/fs in src/domain)
Playwright drivers         -> acceptance
Vitest + coverage          -> unit stream (no-cheat)
Mutation (src/domain)      -> test honesty 80% kill (template + Todo; timeouts ≠ kills)
Gherkin examples           -> gherkin-mutation after e2e (template + Todo)
SDD + docs                 -> D7 freshness; D10 same-diff docs/generated when SDD changes
Complexity (src/domain)    -> cyclomatic max 10
CRAP (touched domain)      -> complexity × coverage ≤ 8 after unit
spec-sync inventory        -> D1-D8 + D10-D11 + D13 drift (D8 = gherkin leak; D11 = edge; D13 = OpenAPI↔cases)
holes-review (D12)         -> src/** needs docs/holes-review artifact or human grant
adr-lint (D14)             -> docs/adr/** template sections; no ADR deletes (mark Superseded)
sdd-presence (D15)         -> docs/sdd/Security.md + Observability.md presence (skip if sdd:false)
spec-code (CHANGE-3)       -> src/** PRs must also touch protected spec (or SPEC_SYNC_APPROVED)
mutation (CHANGE-2)        -> empty mutants/sites never score 100%
no-cheat                   -> skip/only, disabled gates, lowered floors
ESLint + Prettier + tsc    -> static shape
AGENTS.md + skills         -> agent rules (incl. spec-review before implement)
npm run verify             -> ordered gauntlet
```

## Quick paths

### 1) Try the demo (Todo)

```bash
cd examples/todo
npm install
npm run prepare:browsers
npm run verify
npm run dev
```

### 2) Start a new app (greenfield)

```bash
# from kit root
node packages/create-ai-gauntlet/bin/create-ai-gauntlet.js create ../my-app
cd ../my-app
npm install && npm run prepare:browsers && npm run verify
```

Or copy `templates/ts-node-web`. Details: [docs/GREENFIELD.md](./docs/GREENFIELD.md).

### 3) Add gauntlet to an existing app (adopt)

```bash
node packages/create-ai-gauntlet/bin/create-ai-gauntlet.js adopt /path/to/app --gates static,unit
```

Details: [docs/ADOPT.md](./docs/ADOPT.md).

**Maven (ADD-POLY S3):** no package.json needed in the app.

```bash
node packages/create-ai-gauntlet/bin/create-ai-gauntlet.js adopt /path/to/maven-app --stack maven
npm ci --prefix packages/gauntlet-gates # pinned runner deps (tsx, js-yaml)
node packages/gauntlet-gates/run.mjs --root /path/to/maven-app # JDK 21 + mvn on PATH
```

S3 runs policy-base, `stack`, `l0-config`, the L0 gates (protect-specs, holes-review, spec-code,
adr-lint, sdd-presence, secrets-scan, spec-sync D11/D13), module coverage of the
holes-review/spec-code globs, a pom guard, and one reactor run
(`process-test-classes` + pinned surefire + JaCoCo) with per-module report checks, freshness,
no-cheat Java, and a test-class baseline. Changed main classes then get PIT (kill score at
least 80%; timeouts are not kills) and CRAP at most 8 from JaCoCo. ArchUnit checks compiled
main classes against test libraries. A pom diff that only changes top-level dependency coordinates
needs `deps-approved` (`<dependency>` inside `<profile>`, `<scope>import</scope>`, `system`
scope, and `systemPath` need `policy-change-approved`). Any other pom change, and `.mvn/**`, `mvnw*`, `junit-platform.properties`, `lombok.config`, or `.gauntlet/**`,
needs `policy-change-approved`. Gradle build files (`*.gradle(.kts)` at any depth,
`gradle/**` including the whole `libs.versions.toml`, `gradlew*`, `gradle.properties`,
`buildSrc/**`) also need `policy-change-approved`. `org.pitest` in a pom fails the guard. Adopt also writes a
base-run `.github/workflows/policy-base.yml` pinned to the kit SHA. It does **not** yet run
Cucumber or openapi-diff (S4). See
[ADR-0001](./docs/adr/ADR-0001-add-poly.md).

### 4) Verify the whole kit (CI locally)

```bash
npm run install:all
npm run prepare:browsers
npm run verify   # template + example + maven fixtures; needs Chromium, JDK 21 and mvn
```

## Premises

See [docs/PREMISES.md](./docs/PREMISES.md) and [docs/original-plan.md](./docs/original-plan.md).

What a green verify does **not** prove (known false-greens, D17a): [docs/LIMITATIONS.md](./docs/LIMITATIONS.md).

**You** defend Gherkin + OpenAPI + dependency manifests. **The agent** implements.
**`verify` / CI** are the filter.

protect-specs, deps-lock, secrets-scan, arch-bound, holes-review (D12), and no-cheat are **hard tools**. Agents
cannot edit `features/**` or `openapi/openapi.yaml` without a protect-specs
grant, cannot edit `package.json` / `package-lock.json` (root, examples,
templates) without a deps-lock grant (`ALLOW_DEPS_EDIT=1`, committed
`allowDepsEdit: true` already on the base branch, or PR label `deps-approved` + human approve on the head SHA — working-tree
`.gauntlet/allow-*` files are **not** grants; no usable git → these gates
**fail**), and cannot land
credentials / private keys / high-confidence PII dumps (there is **no**
`ALLOW_SECRETS` standing override).

## Config

Apps use `gauntlet.config.json` to order gates. `stack` (`npm` | `maven`) is required and read
from the base config; missing, unknown, `gradle` (not implemented) or not matching the build
files fails verify (built-in step after policy-base). Mainline verify is **fail-closed**:
`enabled: false` on a gate fails no-cheat / verify. Do not use that flag to sneak
past the gauntlet.

**CHANGE-4 (policy-base):** gates read policy from the **base** branch
(`git show <base>:<app>/gauntlet.config.json`; `origin/$GITHUB_BASE_REF` on PRs,
`github.event.before` on push, else `origin/main`), never from the working tree.
`verify` runs policy-base first (built-in, not in `gates[]`). Any added/removed/changed
config key fails without a human grant, except adding or altering `contract.cases`
entries (D13); removing one needs the grant. Edits to `scripts/**`, test/mutation
configs, `tsconfig*.json`, `eslint.config.*`, `.eslintrc*` and repo-root `.github/**`
(workflows, composite actions, CODEOWNERS, dependabot.yml) need the same grant
(`.prettierrc` is intentionally excluded, format only), and so do agent instruction files
(`**/AGENTS.md`, `**/CLAUDE.md`, `**/GEMINI.md`, `**/*.instructions.md`, `.cursor/**`, `.claude/**`,
`.cursorrules`, `.windsurfrules`, `.github/copilot-instructions.md`, `.github/instructions/**`,
`.clinerules` / `.clinerules/**`, `.continue/**`, `.roo/**`, `.aider*`, `**/CONVENTIONS.md`, `.junie/**`, `.agent/skills/**`; any
depth, any case; delete and rename included, no exception for the kit's own; a symlink to or at
one is a hard fail no grant lifts, see [LIMITATIONS](./docs/LIMITATIONS.md) item 4): PR label `policy-change-approved`
plus an APPROVED review by the repo OWNER on the exact head SHA (app-identity-2; `POLICY_CHANGE_APPROVED=1`
on local runs only). A committed `allow*` counts only if already
true in base. CI without a resolvable base fails; first adoption (config absent in
base) needs the grant. The in-verify run is a local fast check (head code); the
**authoritative enforcer** is the base-run job `.github/workflows/policy-base.yml`
(`pull_request_target` + push to main): base checkout, base deps, PR head fetched as
data only, base `scripts/policy-base.ts --head <sha>`. **Known residual:** the job only truly
blocks once it is a required status — see the CHANGE-4 entry in
[ADR-spec-sync-drift.md](./docs/ADR-spec-sync-drift.md).

**app-identity-2 (human grants):** every grant label (`policy-change-approved`, `specs-approved`,
`deps-approved`, `holes-approved`, `spec-sync-approved`) only names the grant. In CI it counts
only with an APPROVED review by the repo OWNER (review `author_association` = `OWNER`; never
the agents' App, a bot, or an outside account) on the exact head SHA,
read live from the GitHub API (fail closed). A login whose token is shared with agents
(`GAUNTLET_SHARED_TOKEN_LOGINS`, a **mandatory** Actions variable: missing or empty fails every
grant closed, and only an explicit `none` means that nobody shares a token) fails as
`human-unattributed` until the token is revoked. Env grant flags are local-only. See
[ADR-0002](./docs/adr/ADR-0002-app-identity-2.md).

Todo is `strict` (D3 fail). The template is `lenient` (D3 warn).

## Phase 2 (complete, declared substitutes) / Phase 3

**Phase 2 is complete** on the npm stack (template + Todo). Wired: deps-lock + spec-review skill. See
[docs/ADR-phase2-deps-spec-review.md](./docs/ADR-phase2-deps-spec-review.md).
**secrets-scan** is wired on template + Todo. See
[docs/ADR-secrets-privacy.md](./docs/ADR-secrets-privacy.md).

**Also wired:** mutation + complexity on `src/domain`. See
[docs/ADR-phase2-mutation-complexity.md](./docs/ADR-phase2-mutation-complexity.md).

- Mutation: custom runner (declared substitute for official Stryker), **80%** kill-score floor. **Template and Todo**
  both run the gate (CHANGE-2: empty surface fails / skipReason+expires / differential soft-skip — never 100%). Timeouts are not kills.
- Complexity: cyclomatic **max 10** per domain function. **CRAP ≤ 8** on
  touched domain after unit. Domain coverage floors **90/90/70/90**.
- Gherkin leakage is **D8** (already in spec-sync; confirmed, not changed).
- Edge/unhappy inventory is **D11** (fail-closed in strict and lenient; scenario-level `@unhappy`/`@edge` with exactly one `@op`).
- Implementation without holes-review is **D12** (fail-closed when `src/**` changes; artifact `docs/holes-review/**/*.md` with non-empty sections, or human grant — no allow-file).
- OpenAPI ↔ `contract.cases` inventory is **D13** (every op needs a case; invalid cases fail; `caseAllowlist` + mandatory `expires`).
- ADR template light gate is **D14** (new/changed `docs/adr/**`; Discarded + Status; deletes fail — mark Superseded).
- Security + Observability presence is **D15** (`docs/sdd/*.md` heading + ≥1 requirement; skip if `sdd: false`; lorem/TODO still passes).
- Policy read from base is **CHANGE-4** (`policy-base`, built-in first step of verify; grant `policy-change-approved`).
- Agent instruction files are protected by the same `policy-base` (phase 3; fixed list, see
  [LIMITATIONS](./docs/LIMITATIONS.md) item 4).
- **arch-bound** is wired (declared substitute for official dependency-cruiser).

**Declared substitutes** (conscious choices, not unfinished Phase 2 work; see
[docs/ADR-spec-sync-drift.md](./docs/ADR-spec-sync-drift.md) and
[docs/LIMITATIONS.md](./docs/LIMITATIONS.md)):

- Official Stryker — the custom mutation runner is the gate
- Official dependency-cruiser — arch-bound is the stand-in

**Phase 3 / not default kit gates:**

- Perf/ORM budgets in the **consuming** app, when it has a workload
- Other stacks: Maven is at ADD-POLY S3 (Cucumber and openapi-diff are S4); Gradle not started
- Regex inflation in secrets-scan — gitleaks covers history in CI instead

## License

Copyright (c) 2026 Klaillton Santos. All rights reserved.

The code is public for inspection. Apart from what GitHub's Terms of Service allow, no license is granted to use, copy, modify, or distribute this code without written permission.

Third-party files keep their own licence notices.

Contributions only by direct request to the author (Klaillton Santos).
