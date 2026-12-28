# What the gauntlet does NOT catch (D17a)

A green `npm run verify` means every configured gate passed. It does not mean the code is
correct, safe or reviewed. This page lists the known false-greens: changes that pass today.
Each entry says what passes, why, and whether a fix is planned. Facts are as of `main` on
2026-11-20; when a gate closes an entry, the PR that closes it updates this page.

## Scope in numbers

| What                            | npm stack (template, Todo)                                                  | Maven stack (ADD-POLY S3)               |
| ------------------------------- | --------------------------------------------------------------------------- | --------------------------------------- |
| Gates in `gates[]`              | 21                                                                          | 7 L0 gates + reactor + PIT/CRAP/ArchUnit |
| Built-in steps before `gates[]` | 3 (`policy-base`, `stack`, `l0-config`)                                     | 3 (`policy-base`, `stack`, `l0-config`) |
| Coverage floor                  | 90 lines / 90 functions / 70 branches / 90 statements, `src/domain/**` only | JaCoCo base missed lines/branches + ≥80% diff |
| Mutation                        | `src/domain` only, threshold 80, core operator set (not Stryker)            | PIT ≥80% on changed main classes        |
| Contract (`openapi-diff`, D13)  | yes                                                                         | none (S4)                               |
| Strictness                      | Todo `strict`; template `lenient` (D3 is a warning)                         | n/a                                     |
| Gradle                          | n/a                                                                         | not implemented; `stack: gradle` fails  |

## Human grants and enforcement

1. **A grant label is not proof of a human.** `policy-change-approved`, `deps-approved`,
   `specs-approved`, `holes-approved` and `spec-sync-approved` only name the grant.
   app-identity-2 is in place: in CI a label does not grant on its own. It counts only with an
   APPROVED review by the repo OWNER on the exact head SHA. Reviews from a login whose token is
   shared with agents fail as `human-unattributed`.
   Residual: while the `Klaillton` token is shared with agents, whoever holds it can
   set the Actions variable `GAUNTLET_SHARED_TOKEN_LOGINS` to `none` and make that login's
   reviews count. The mitigation is the order: Dante revokes the token first, then changes the
   variable himself. The variable is mandatory: missing or empty fails every grant closed
   (`GAUNTLET_SHARED_TOKEN_LOGINS por definir (fail closed)`); only an explicit `none` means an
   empty list.
2. **A grant does not prove the human read the diff.** Even with app-identity-2, the gate proves
   that someone approved, not that the approval was careful.
3. **The base-run `policy-base` job only blocks when it is required.** If the ruleset does not
   make it a required status (or an admin bypasses the ruleset), a red `policy-base` does not
   stop the merge. The same applies to a consumer's `policy-base.yml`.

## Agent instructions and CI configuration

4. **Agent instruction files are protected by a fixed list, nothing more.** `policy-base`
   (same enforcer, same `policy-change-approved` grant) blocks any add, edit, delete or rename
   (a rename is a delete plus an add) of `**/AGENTS.md`, `**/CLAUDE.md`, `**/GEMINI.md`,
   `.github/copilot-instructions.md`, `.github/instructions/**`, `**/*.instructions.md`,
   `.cursor/**`, `.cursorrules`, `.claude/**`, `.windsurfrules`, `.clinerules` (the file and
   `.clinerules/**`), `.continue/**`, `.roo/**`, `.aider*` (e.g. `.aider.conf.yml`,
   `.aiderignore`), `**/CONVENTIONS.md`, `.junie/**` and `.agent/skills/**`, at any depth and ignoring case. The kit's own and
   the templates' `AGENTS.md` get no exception. A new symlink that points at one of those paths,
   and a protected path that becomes a symlink (mode `100644` -> `120000` in `git diff --raw`),
   are each a hard FAIL that no grant lifts (chains up to 8 hops, or a directory that contains
   one). The list is code (`instruction-files.ts`) that the base-run job loads from the base
   checkout; a PR cannot shorten it, and it has no config key. What still passes:
   - Files that are not agent instruction files, even if a human reads them as rules:
     `CONTRIBUTING.md` (kept off the list on purpose) and `README.md`. Tools that appear
     later, and any other path an agent may read, stay unprotected until they are added
     to the list. The list is closed; adding to it is a kit change.
   - The content of a granted change. The grant proves that the owner approved the exact head,
     not that the new rules are safe (see item 2).
   - Aliases that need a different file system: Windows 8.3 short names, NTFS streams or a case
     folding other than Unicode lower-casing. CI checks out on Linux. A symlink whose target is
     outside the repo, or a dangling one that points at a path that does not exist yet, is only
     matched by name.
   - The local check inside `verify` runs the head's code and only reads uncommitted symlinks by
     name; the base-run job is the authority (item 3: it only blocks when it is a required
     status).
   - Repos that have not synced `scripts/` or re-pinned the kit SHA keep the old enforcer.
5. **Workflow permissions have no semantic diff.** Any `.github/**` change needs
   `policy-change-approved`, but nothing flags a permission escalation inside it (a `write`
   scope, `pull_request_target`, `persist-credentials: true`, or a deleted `permissions:` block
   that falls back to the repo default). The approver has to spot it. Planned.

## Tests and measurement

6. **Deleting tests to go green is not caught.** No gate compares the number of tests with the
   base. Removing a failing test (or a whole file) passes as long as coverage floors and
   mutation still hold. Planned: measurement on the base SHA with `test-count-delta`.
7. **Coverage and mutation only look at `src/domain/**`.** Code outside it (routes, adapters,
   `src/api/**`) can ship without tests.
8. **Mutation uses a reduced operator set.** No string, optional-chaining or statement-removal
   mutants; surviving logic of those kinds is not detected.
9. **`no-cheat` (D9) is pattern-based.** It catches `.skip` / `.only` / `xit` / `xdescribe` /
   `xtest` / `pending(` and coverage-threshold disabling. It does not catch tests that assert
   nothing useful, hard-coded expected values, monkeypatched `Date` / `Math.random`, or code
   that special-cases the test input. D16 (cheat detection) is not merged.
10. **D13 counts contract cases, not their strength.** Every OpenAPI operation needs at least one
    `contract.cases` entry; a weak assertion on an existing case passes.

## Specs and documentation

11. **Presence is not truth.** D15 (`sdd-presence`) passes with a heading and one requirement,
    even if the text is lorem or TODO. D14 (`adr-lint`) passes with `Discarded: n/a`. A
    plausible but wrong spec or ADR is a human-review problem.
12. **D11 is a tag inventory.** An `@op` with one `@unhappy`/`@edge` scenario passes; it does not
    check that the edge cases that matter are covered.
13. **`docs` only checks generated docs are fresh.** README and hand-written docs are not checked
    against the code.

## Secrets

14. **`secrets-scan` misses obfuscated and generic secrets.** String concatenation
    (`"AKIA" + "…"`), hex or unicode tricks, generic high-entropy strings and JWTs pass. Local
    verify does not scan git history; only the kit's own `gitleaks` CI job does.

## Maven (ADD-POLY S3)

15. **Java still has no Cucumber, Testcontainers, or `openapi-diff` (S4).** S3 adds PIT
    (kill score ≥ 80% on main classes changed vs the base; timeouts are not kills; zero
    mutants on a changed class fails; an unchanged diff skips), CRAP ≤ 8 per changed main
    method from JaCoCo line coverage, and ArchUnit 1.5.1 (compiled main code must not depend
    on JUnit, Mockito, Testcontainers, or Hamcrest). Extra forbidden packages are read only
    from the base `javaArch.forbiddenPackages`. `openapi/openapi.yaml` changes are still only
    a protected path, and the contract is reviewed by hand. A PIT coordinate hidden behind a
    Maven property is not the element `org.pitest`, so the pom guard does not see it until
    that text changes.
15b. **`create-ai-gauntlet adopt --stack maven` does not auto-generate
    `.gauntlet/coverage-baseline.json` yet.** Adopting repos must commit an initial
    `.gauntlet/coverage-baseline.json` matching their base missed counts, skipped/executed counts,
    and test classes (missing baseline fails closed).
16. **Pom dependency bumps and plugin edits take different grants.** policy-base classifies
    the XML. Dependency and dependencyManagement coordinates need `deps-approved`. A plugin,
    parent, property, module, or other change needs `policy-change-approved`. Both need both
    grants. The classifier does not resolve an effective POM, so a plugin that arrives from an
    unchanged parent is invisible, and a property used only as a dependency version is still
    policy. `system` scope, `systemPath`, `<scope>import</scope>`, and `<dependency>` inside
    `<profile>` are policy (`policy-change-approved`). `.mvn/**`, `mvnw*`,
    `junit-platform.properties`, and `lombok.config` stay whole-file policy changes. Gradle build
    files are whole-file policy changes that need `policy-change-approved`, never
    `deps-approved`: `build.gradle(.kts)`, `settings.gradle(.kts)`, `gradle/**` (wrapper and the
    whole `libs.versions.toml`), `gradlew`, `gradlew.bat`, `gradle.properties`, `buildSrc/**`,
    and `*.gradle` / `*.gradle.kts` at any depth (see `docs/GRADLE-READINESS.md`). The Maven
    Enforcer Plugin is not run.
17. **Bumping the pinned kit SHA in a consumer is manual.** A consumer keeps the gates of the SHA
    it pins until someone opens that policy change.
18. **The consumer `policy-base` job fetches the kit anonymously.** The hardened fetch (`git init`
    + `git fetch` of the pinned SHA into `$RUNNER_TEMP`, with a fail-closed `kit SHA mismatch`
    check) does not authenticate to GitHub, so it only works while
    [`Klaillton/ai-code-gauntlet`](https://github.com/Klaillton/ai-code-gauntlet) is a public
    repository. If the kit becomes private, every consumer's `policy-base` (and any other job
    that fetches the kit the same way) fails closed until the fetch is given a token. There is
    no in-repo fallback.

## Declared substitutes (Phase 2)

Phase 2 on the npm stack is complete. Two official tools were deliberately not
adopted; these are not unfinished work. See the same list in
[ADR-spec-sync-drift.md](./ADR-spec-sync-drift.md) under
"Not kit gates (conscious substitutes)".

19. **Official Stryker is not the mutation gate.** The kit uses a custom runner
    (`scripts/mutation.ts`) with an 80% kill-score floor and a reduced operator
    set (already noted in item 8). Official Stryker and a test-ownership freeze
    are not planned as kit defaults.
20. **Official dependency-cruiser is not the architecture gate.** **arch-bound**
    is the zero-dep stand-in: `src/domain` must not import HTTP/UI/fs infra.
    It is an import-pattern check, not a full dependency-cruiser graph.

## Reporting a new false-green


If you find a change that passes verify and should not, open an issue with the smallest diff
that reproduces it. Security-relevant cases follow [SECURITY.md](../SECURITY.md).
