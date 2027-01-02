# Brownfield — adicionar o gauntlet a um app existente

## Princípio

Não exija green total no dia 1. Adote por **camadas** de trabalho humano, mas o
**config gerado é fail-closed**: `verify` não aceita `enabled: false` (D9 / verify).

| Camada    | O quê                                                                                                                                                                                                                                       | Dia 1?                 |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| 0         | `AGENTS.md` + skills                                                                                                                                                                                                                        | Sim                    |
| 1         | format / lint / typecheck                                                                                                                                                                                                                   | Ideal                  |
| Hardening | policy-base (CHANGE-4, built-in), protect-specs, secrets-scan, arch-bound, no-cheat, holes-review (D12), spec-code (CHANGE-3), adr-lint (D14), sdd-presence (D15), spec-sync, docs, complexity, crap, mutation (+ deps-lock se no template) | Sim (sempre no config) |
| 2         | unit + coverage                                                                                                                                                                                                                             | Ideal                  |
| 3         | OpenAPI contract                                                                                                                                                                                                                            | Se houver API          |
| 4         | Gherkin + Playwright E2E                                                                                                                                                                                                                    | Poucos fluxos críticos |
| 5         | CI = verify                                                                                                                                                                                                                                 | Quando local estável   |

## CLI

```bash
# No clone do kit:
node packages/create-ai-gauntlet/bin/create-ai-gauntlet.js adopt /path/to/existing-app

# Scaffold intent (default static+unit) — não desliga gates no config
node packages/create-ai-gauntlet/bin/create-ai-gauntlet.js adopt . --gates static,unit

# Também scaffolding de features/e2e/openapi
node packages/create-ai-gauntlet/bin/create-ai-gauntlet.js adopt . --gates static,unit,contract,e2e
```

`static` expande para format + lint + typecheck **só no checklist / scaffolds**.
`--gates` **não** escreve `enabled: false`.

## O que o adopt faz

- Copia `.agent/skills` do template e `scripts/` de
  `packages/gauntlet-gates/src` (incluindo
  scripts canônicos — `protect-specs.ts`,
  `no-cheat.ts`, `spec-sync.ts`, `complexity.ts`, `mutation.ts`,
  `generate-docs.ts`, `check-docs-fresh.ts`, `inventory.ts`, `verify.ts`,
  `deps-lock.ts`, `holes-review.ts`, `secrets-scan.ts`, `arch-bound.ts`, `crap.ts`,
  `gherkin-mutation.ts`, `policy-base.ts`, …)
- Inclui o gate `deps-lock` quando o template tem `scripts/deps-lock.ts`
- Escreve `gauntlet.config.json` alinhado a `templates/ts-node-web`:
  - lista completa de gates (sem `enabled: false`), incluindo `complexity`
  - `strictness: "lenient"`, `allowSpecEdit: false`
  - `allowDepsEdit: false` quando deps-lock estiver presente
  - allowlist seed do template (ajustar owner/expires no app)
- Merge **não destrutivo** de scripts no `package.json` (incluindo
  `complexity`, `test:mutation`, `protect-specs`, `no-cheat`, `spec-sync`,
  `docs:generate`, `docs:check`, `secrets-scan`, `arch-bound`, `crap`,
  `gherkin-mutation`, e `deps-lock` se aplicável)
- Copia baseline `docs/generated/` se faltar (gate `docs` / D7)
- Merge entradas de `.gitignore` para reports e grants locais
- Não apaga `src/` nem testes existentes
- Gera `ADOPT-STATUS.md` checklist

Greenfield `create` continua a copiar o template inteiro (já hardenado).

## Hardening gates

| Gate            | Script                  | Função                                                                                              |
| --------------- | ----------------------- | --------------------------------------------------------------------------------------------------- |
| `policy-base`   | built-in no `verify`    | CHANGE-4: política do base; diff de config, `scripts/**`, teste/ts/eslint, `.github/**` e ficheiros de instruções de agentes (`AGENTS.md`, `CLAUDE.md`, `.cursor/**`, …) exige grant; symlink para eles falha sempre |
| `complexity`    | `npm run complexity`    | Cyclomatic max 10 em `src/domain`                                                                   |
| `crap`          | `npm run crap`          | CRAP ≤ 8 em `src/domain` tocado (depois de unit+coverage)                                           |
| `arch-bound`    | `npm run arch-bound`    | `src/domain` não importa HTTP/UI/fs                                                                 |
| `protect-specs` | `npm run protect-specs` | Diff em features/OpenAPI/`protectedGlobs` exige grant humano                                        |
| `deps-lock`     | `npm run deps-lock`     | Diff em `package.json` / lockfile exige grant (só se no template)                                   |
| `secrets-scan`  | `npm run secrets-scan`  | Credenciais, PEM, tokens de alta confiança, PII em fixtures — fail-closed; sem `ALLOW_SECRETS`      |
| `no-cheat`      | `npm run no-cheat`      | D9: skip/only/pending, `enabled:false`, coverage floors                                             |
| `spec-sync`     | `npm run spec-sync`     | Drift D1–D6, D8, D10, **D11** (edge), **D13** (OpenAPI ↔ contract.cases)                            |
| `adr-lint`      | `npm run adr-lint`      | **D14** ADR template on new/changed `docs/adr/**`                                                   |
| `sdd-presence`  | `npm run sdd-presence`  | **D15** `docs/sdd/Security.md` + `Observability.md` presence (heading + ≥1 requirement)             |
| `docs`          | `npm run docs:check`    | D7: `docs/generated/*` fresco                                                                       |
| `mutation`      | `npm run test:mutation` | Kill-score floor on domain (Todo and adopt template); CHANGE-2: empty surface fails, never 100%     |

Ordem típica (template): policy-base (built-in) → format → lint → typecheck → complexity → arch-bound →
protect-specs → [`deps-lock`] → holes-review → spec-code → adr-lint → sdd-presence → secrets-scan → no-cheat → spec-sync → docs → unit →
crap → mutation → contract → e2e → gherkin-mutation.

**D10:** mudança em Gherkin/OpenAPI no diff exige `docs/generated` no mesmo
diff (`docs:generate`). Reabrir spec fechada: grant protect-specs + skill
`reopen-spec`.

**D11:** todo `@op` com Gherkin precisa de ≥1 cenário com `@unhappy`/`@edge` (nível Scenario; falha em strict e lenient).
**D13:** cada op OpenAPI precisa de ≥1 `contract.cases`; case inválido falha; `caseAllowlist` committed + `expires`.
**D14:** ADRs novos/alterados em `docs/adr/**` precisam das secções do template; não apagar — marcar Superseded.

**D15:** Com SDD ativo, `docs/sdd/Security.md` e `Observability.md` são obrigatórios (heading + ≥1 requirement). Adopt falha se faltar. Skip com `sdd: false`. Residual: lorem/TODO passa presença.

**CHANGE-2:** mutation/gherkin-mutation com zero sites **falha** (nunca 100%); `skipReason`+`expires` ou soft-skip diferencial.

**CHANGE-3:** PRs com `src/**` precisam de Gherkin/OpenAPI/holes-review no mesmo PR, ou grant `SPEC_SYNC_APPROVED` / label `spec-sync-approved`.

**CHANGE-4:** a política vem do **base** (`git show <base>:<app>/gauntlet.config.json`; `origin/$GITHUB_BASE_REF` em PR, `github.event.before` em push, senão `origin/main`). Qualquer chave adicionada/removida/alterada no config falha sem grant (deny by default), exceto add/alter de `contract.cases` (D13); remover um case exige grant. `scripts/**`, configs de teste/mutação, `tsconfig*.json`, `eslint.config.*`, `.eslintrc*` e `.github/**` na raiz (workflows, composite actions, CODEOWNERS, dependabot.yml) idem; `.prettierrc` fica de fora de propósito (só formatação). Bumps do Dependabot do ecossistema github-actions tocam `.github/**` e sempre exigem `policy-change-approved` (intencional). CI sem base resolvível falha.

## Grants humanos (não bakear no CI)

> **Desde app-identity-2:** em CI, uma label de grant só **nomeia** o grant. Ele só conta com um review APPROVED do OWNER do repo no **head SHA exato** (aprovar primeiro, depois a label; push novo invalida). Env/flags abaixo valem só local. A variável Actions `GAUNTLET_SHARED_TOKEN_LOGINS` é **obrigatória** (ausente ou vazia falha fechado; só `none` explícito = ninguém partilha token). Ver [ADR-0002](./adr/ADR-0002-app-identity-2.md) e [LIMITATIONS](./LIMITATIONS.md).

### Specs (`protect-specs`)

Verify falha se o diff tocar specs protegidos **a menos que** um destes exista:

1. `ALLOW_SPEC_EDIT=1` (documentar no PR; **não** env permanente no CI)
2. `allowSpecEdit: true` já no config do **base** (default **false**; flipar no PR não vale — CHANGE-4)
3. Em CI: label de PR **`specs-approved`** + review APPROVED do OWNER do repo no head SHA exato.
   A label só nomeia o grant; o workflow não a converte em `ALLOW_SPEC_EDIT`.

### Deps (`deps-lock`, quando presente)

1. `ALLOW_DEPS_EDIT=1`
2. `allowDepsEdit: true` já no config do **base** (default **false**; flipar no PR não vale — CHANGE-4)
3. Em CI: label de PR **`deps-approved`** + review APPROVED do OWNER do repo no head SHA exato.
   A label só nomeia o grant.

Pushes a `main` e PRs sem label continuam fail-closed no **working tree**.
Em evento `push` para `main`/`master`, protect-specs e deps-lock **não**
relitigam `origin/main...HEAD` (o merge já aconteceu). Labels de PR continuam
valendo só em `pull_request` — exceto `policy-change-approved` (CHANGE-4), que em push
vem do PR mergeado porque policy-base diffa `github.event.before..HEAD`. Detalhes:
[`ADR-spec-sync-drift.md`](./ADR-spec-sync-drift.md) e
[`ADR-phase2-deps-spec-review.md`](./ADR-phase2-deps-spec-review.md).

### Política (`policy-base`, CHANGE-4)

1. `POLICY_CHANGE_APPROVED=1`
2. Em CI: label de PR **`policy-change-approved`** + review APPROVED do OWNER do repo no head SHA exato.
   Em push, o grant vem do PR mergeado (a label desse PR + o review no head desse PR). A env
   `POLICY_CHANGE_APPROVED` só vale numa execução local; o enforcer atual ignora-a dentro do Actions.

Não há grant por config commitada. **Primeira adoção** (config ausente no base): falha sem esse grant;
com ele, vale o config do head e todo `allow*` / `approved` fica `false`. Local sem `origin/main`:
falha, salvo `POLICY_CHANGE_APPROVED=1` humano. O policy-base dentro do `verify` é só check local
rápido (código do head). O **enforcer autoritativo** é o job do base
`.github/workflows/policy-base.yml` (`pull_request_target` + push em main): checkout e deps do
base, head só como dado (`git fetch`), `scripts/policy-base.ts --head <sha>` do base. Em push,
`git worktree` em `github.event.before`. Residual conhecido: enquanto o token do owner for
partilhado com agentes, quem o detém pode pôr `GAUNTLET_SHARED_TOKEN_LOGINS` a `none` e fazer
contar o review desse login (ver [LIMITATIONS](./LIMITATIONS.md) item 1). O job só bloqueia de
verdade quando for status required no ruleset (ver ADR, CHANGE-4).

### Secrets (`secrets-scan`)

Não existe `ALLOW_SECRETS=1`. O gate falha em `.env` rastreado/`git add -f`,
PEM, tokens de alta confiança e dumps de PII em `features/` / `e2e/` /
`fixtures/`. Allowlist **nunca** isenta `.env` nem chaves privadas.

Escapes humanos (só falso-positivo de token/assignment/PII, visíveis no PR):

1. `gauntlet.config.json` → `secretsScan.allowPaths` (paths exactos)
2. `.gauntlet/allow-secrets-paths` (gitignored, local)

Agentes **não** adicionam entradas. Se o gate falhar, parem e perguntem.
Detalhes: [`ADR-secrets-privacy.md`](./ADR-secrets-privacy.md).

## Depois do adopt

1. Instalar devDependencies que faltarem (vitest, eslint, cucumber, playwright, js-yaml, …)
2. Ajustar scripts se o projeto já usa Jest/Maven/etc.
3. Adaptar allowlist / `contract.cases` / `protectedGlobs` ao domínio real
4. `npm run docs:generate` e então `npm run verify` até green
5. **Não** desligar gates com `enabled: false` — remova um gate do array só com
   decisão humana consciente (e espere D9/no-cheat se algo ficar inconsistente)
6. Colocar CI com `npm run verify` (+ labels de grant no workflow do kit). O primeiro PR que adiciona o gauntlet é primeira adoção: exige `policy-change-approved`

## Apps não-TypeScript

O adapter completo é **TypeScript** (npm). Java/Maven está no ADD-POLY S3 (JaCoCo, no-cheat, baseline de testes, diff semântico do pom, PIT, CRAP e ArchUnit). S4 ainda não:

```bash
node packages/create-ai-gauntlet/bin/create-ai-gauntlet.js adopt /path/to/maven-app --stack maven
npm ci --prefix packages/gauntlet-gates
node packages/gauntlet-gates/run.mjs --root /path/to/maven-app   # JDK 21 + mvn no PATH
```

- O app não precisa de package.json nem de `scripts/`; o runner é o kit num SHA fixado
- `stack: maven` + `gates[]` só com os ids L0 (`{ "id": "protect-specs" }`, ...) — o core escolhe os comandos; faltar um L0, ter `command`/`args` ou um id não-L0 = FAIL (`l0-config`; no npm o L0 tem de ser exatamente `npm run <id>`)
- `adopt --stack maven` também escreve `.github/workflows/policy-base.yml` (base-run, `pull_request_target`, kit fixado por SHA via `--kit-ref <sha>` ou o HEAD do kit); torná-lo status required
- S3 corre: policy-base, `stack`, `l0-config`, gates L0 (protect-specs, holes-review, spec-code, adr-lint, sdd-presence, secrets-scan, spec-sync D11/D13), pom guard, uma invocação de reactor (`process-test-classes` + surefire fixado + JaCoCo) com relatórios por módulo, freshness, no-cheat Java, baseline de testes, PIT (kill ≥ 80% nas classes main alteradas), CRAP ≤ 8 e ArchUnit
- `pom.xml` (todos os níveis) passa pelo diff semântico: só coordenadas de dependência no topo exigem `deps-approved`; o resto do pom (incluindo `<dependency>` dentro de `<profile>`, `<scope>import</scope>`, `system` e `systemPath`) exige `policy-change-approved`. `.mvn/**`, `mvnw`, `mvnw.cmd`, `junit-platform.properties` e `lombok.config` são política no ficheiro inteiro. Os ficheiros de build Gradle também são política no ficheiro inteiro e exigem `policy-change-approved` (nunca `deps-approved`): `build.gradle(.kts)`, `settings.gradle(.kts)`, `gradle/**` (wrapper e o `libs.versions.toml` inteiro), `gradlew`, `gradlew.bat`, `gradle.properties`, `buildSrc/**` e `*.gradle(.kts)` em qualquer profundidade (ver `docs/GRADLE-READINESS.md`). Não vão no `protectedGlobs` (o `l0-config` falha se forem), por isso nunca `specs-approved`. `.gauntlet/**` também exige `policy-change-approved`.
- Módulo novo no reactor: `l0-config` falha nomeando o módulo até os globs `<módulo>/src/main/**` de `holesReview`/`specCode` serem adicionados (mudança de política)
- Ainda **não** (S4): Cucumber/Testcontainers, openapi-diff, Gradle
- **Não** mapeie gates para `mvn verify` com comandos livres: com `stack` fail-closed, um tree npm com `pom.xml` falha
- `stack` é obrigatório no `gauntlet.config.json` (lido do base); sem ele o verify falha
- Ver `docs/adr/ADR-0001-add-poly.md`

## Segurança

- Adopt **nunca** deve apagar features ou testes legados
- Não força Hono se o app for Nest/Express/Next — só traga charter + verify + harness que você escolher
- Grants de specs/deps são **human-only**; agentes não devem criar `.gauntlet/allow-*` nem labels
