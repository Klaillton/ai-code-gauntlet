# Security Policy

## Escopo

Este repositório é um **kit** (CLI + gates + template + exemplo Todo), não um produto autenticado em produção.

O que este documento cobre:

- o kit em `Klaillton/ai-code-gauntlet` (`packages/`, `templates/ts-node-web`, `examples/todo`, CI)
- vazamento de secrets/PII no código e no histórico git
- enfraquecimento dos gates (verify, grants, workflows)

O que **não** cobre:

- apps gerados por `create-ai-gauntlet` / `adopt` depois que saem deste repo — cada app precisa da própria política
- ameaças de aplicação web “completas” (sessão, CSRF, TLS) que o SDD `docs/sdd/Security.md` só lista como requisito de presença (D15)

## Versões suportadas

Branch default: **`main`**. Correções de segurança entram só aí.

| Superfície                        | Suportada                       |
| --------------------------------- | ------------------------------- |
| `main`                            | Sim                             |
| Tags / releases pontuais          | Não (sem SLA de backport)       |
| Branches de feature, forks, adopt | Não                             |
| Apps gerados a partir do template | Responsabilidade do dono do app |

## Reportando uma vulnerabilidade

**Não abra uma issue pública** para secret vazado, bypass de `secrets-scan` / gitleaks, grant que desliga gate, ou RCE no CLI.

Use o reporte privado do GitHub:

1. Aba **Security** do repositório
2. **Report a vulnerability**
3. Descreva com o máximo de detalhe operacional

Inclua:

- superfície (`packages/create-ai-gauntlet`, `packages/gauntlet-gates`, `templates/ts-node-web`, `examples/todo`, workflow `verify.yml`, `.gitleaks.toml`)
- passos de reprodução ou PoC (sem colar o valor do secret no texto público do advisory)
- se o finding passa `npm run verify` local e/ou o job `gitleaks` da CI
- impacto (ex.: secret no histórico, agent consegue `ALLOW_*` sem label, SBOM/audit cego)

**Prazo esperado:** confirmação inicial em até 5 dias úteis.

Não divulgue em issue, PR ou gist até haver correção ou mitigação aceita.

Se o problema for um **secret já commitado**:

1. reporte em privado
2. não abra PR que só “apaga a linha” — o histórico continua sujo
3. rotação do credencial é do dono do secret; este repo não tem vault

## O que o kit realmente implementa

Isto está no tree atual (`main`):

### Gates locais (`npm run verify`)

Ordem relevante (após `protect-specs` / `deps-lock`):

- **`secrets-scan`** — fail-closed, zero dep extra, **sem** `ALLOW_SECRETS`
  - conjunto: tracked/staged (`git ls-files`, inclusive `git add -f`) + untracked não-ignorado
  - `.env` local gitignored **não** falha; `.env` tracked / `git add -f` **falha**
  - reports não ecoam o valor do secret (`path` + `rule` + `line`)
  - PII de alta confiança só em `features/` / `e2e/` / `fixtures/`
  - allowlist humana: `gauntlet.config.json` → `secretsScan.allowPaths` ou `.gauntlet/allow-secrets-paths` (gitignored)
  - allowlist **não** dispensa `forbidden-path` / PEM
- **`deps-lock`** — manifesto de dependência é grant humano (`ALLOW_DEPS_EDIT` / label `deps-approved` no PR)
- **`protect-specs`** — Gherkin + OpenAPI humanos (`ALLOW_SPEC_EDIT` / `specs-approved`)
- **`policy-base`** (CHANGE-4, primeiro passo built-in do verify) — política lida do **base**; mudança em `gauntlet.config.json` (exceto add/alter de `contract.cases`), `scripts/**`, `.gauntlet/**`, ficheiros de build Maven (qualquer `pom.xml`, `.mvn/**`, `mvnw`, `mvnw.cmd`, `junit-platform.properties`, `lombok.config`), ficheiros de build Gradle em qualquer profundidade (`*.gradle`, `*.gradle.kts`, `gradle.properties`, `gradlew`, `gradlew.bat`, `gradle/**` incluindo o `libs.versions.toml` inteiro, `buildSrc/**`; sempre `policy-change-approved`), configs de teste/mutação, `tsconfig*.json`, `eslint.config.*`, `.eslintrc*` qualquer coisa em `.github/**` na raiz (workflows, composite actions, CODEOWNERS, dependabot.yml) ou ficheiros de instruções de agentes em qualquer profundidade, sem distinguir maiúsculas (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `*.instructions.md`, `.cursor/**`, `.claude/**`, `.cursorrules`, `.windsurfrules`, `.github/copilot-instructions.md`, `.github/instructions/**`, `.clinerules` / `.clinerules/**`, `.continue/**`, `.roo/**`, `.aider*`, `**/CONVENTIONS.md`, `.junie/**`, `.agent/skills/**`; apagar e renomear incluídos, sem exceção para o kit; symlink para ou em um deles falha sempre, nenhum grant levanta) exige `POLICY_CHANGE_APPROVED` / label `policy-change-approved`. **Enforcer autoritativo roda do base**: workflow `.github/workflows/policy-base.yml` (`pull_request_target` + push em main) faz checkout do base, instala deps do base (`npm ci --ignore-scripts`), busca o head só como dado (`git fetch origin refs/pull/<n>/head`, sem checkout/`npm ci`/execução) e roda o `scripts/policy-base.ts` do base com `--head <sha>`; em push, `git worktree` em `github.event.before`. O policy-base dentro do `npm run verify` é só check local rápido (é código do head). Grant (app-identity-2, ADR-0002): a label só nomeia o grant; conta apenas com review APPROVED do OWNER do repo (`author_association` = `OWNER`; nunca a App, bot ou conta externa) no SHA exato do head, lida ao vivo pela API (falha fechada). Login com token partilhado com agentes (`GAUNTLET_SHARED_TOKEN_LOGINS`, variável de Actions obrigatória: ausente ou vazia dá FAIL em fechado, e só o valor explícito `none` significa lista vazia) dá FAIL `human-unattributed` até o token ser revogado. Residual: o job só bloqueia de verdade quando for status required no ruleset (pendente da decisão de identidade) — ver ADR
- **`stack`** (ADD-POLY S1, segundo passo built-in) — `stack` do config do base tem de existir e bater com os ficheiros de build (`package.json` / `pom.xml`); `gradle` ainda não implementado = FAIL
- **Maven (ADD-POLY S3)** — runner fixado (`packages/gauntlet-gates/run.mjs`), sem package.json no consumidor. Uma invocação de reactor (`process-test-classes` + surefire por coordenada fixada + JaCoCo, `-Dmaven.repo.local` do core) numa cópia tmp fora do workspace (sem `target/`, `.mvn/`, `.git`), módulos enumerados pelo core, relatórios lidos por módulo no dir tmp do core, módulo sem relatório surefire = FAIL, total == 0 = FAIL, relatórios cruzados com as classes de teste compiladas, pom guard para skip/threshold (filtros de resources passam). No-cheat Java e baseline de testes. Gates L0 (protect-specs, holes-review, spec-code, adr-lint, sdd-presence, secrets-scan, spec-sync D11/D13) correm do kit fixado; `l0-config` falha se faltar algum L0 em `gates[]` (todos os stacks, npm incluído). `adopt --stack maven` escreve `.github/workflows/policy-base.yml` (base-run, mesmo hardening do kit, kit por SHA). O diff semântico do `pom.xml` separa `deps-approved` (coordenadas de dependência no topo) de `policy-change-approved` (o resto, incluindo `<dependency>` dentro de `<profile>` e `<scope>import</scope>`). `.mvn/**`, `mvnw*`, `junit-platform.properties` e `lombok.config` são política no ficheiro inteiro (fora do `protectedGlobs`, nunca `specs-approved`). `l0-config` (maven) falha se o policy-base não proteger esses paths, se o `protectedGlobs` os listar, e nomeando o módulo do reactor cujo `src/main/**` não está nos globs de holes-review/spec-code. S3 acrescenta PIT (kill ≥ 80% nas classes main alteradas; timeout não é kill), CRAP ≤ 8 a partir do JaCoCo e ArchUnit 1.5.1 (main não depende de libs de teste; pacotes extra só no `javaArch.forbiddenPackages` do base). `org.pitest` no pom falha o guard. **Ainda não** (S4): Cucumber, openapi-diff
- **`arch-bound`** — `src/domain` sem HTTP/UI/fs
- **`no-cheat`** — skip/only, gate desligado, piso rebaixado

Detalhe normativo: `docs/ADR-secrets-privacy.md`.

### CI (Phase 3 — não substitui verify local)

Workflow `.github/workflows/verify.yml` em push para `main`/`master`, em todo PR (qualquer base, inclusive eventos `labeled`/`unlabeled`) e via `workflow_dispatch`:

- **gitleaks** `detect` no histórico completo (`fetch-depth: 0`), report redigido, config `.gitleaks.toml`
- **SBOM** CycloneDX do template e do Todo (artifact)
- **npm audit** com `--audit-level=critical` no template e no Todo
- **gates-sync** — scripts canônicos em `packages/gauntlet-gates` não divergem
- verify do template, do Todo e smoke `create` + verify
- **maven-skeleton** — JDK 21 (temurin) + Maven 3.9.11 com sha512; corre as fixtures Maven (4 verdes incluindo reactor com dependência entre módulos e o skeleton adotado com L0, 8 adversariais) pelo runner fixado

Permissions do `verify.yml` ficam em cada job (`permissions: {}` no nível do workflow). Todo job tem `contents: read`. `actions: write` foi removido de todos os jobs (CHANGE-5: nenhum step usa; `upload-artifact` e cache usam o token de runtime, não o `GITHUB_TOKEN`). `pull-requests: read` só no template e no Todo, para os gates lerem o PR, as labels e as reviews (app-identity-2). O `verify.yml` também corre em `pull_request_review` (submitted, dismissed).

Concurrency (CHANGE-5): grupo `verify-<workflow>-<ref>`; `cancel-in-progress` só em `pull_request` e `pull_request_review` (desde app-identity-2). Runs de push em `main` sempre terminam — um run cancelado em `main` nunca conta como green.

Workflow `.github/workflows/policy-base.yml` (CHANGE-4, enforcer do base): `pull_request_target` (opened, synchronize, reopened, labeled, unlabeled) + push em `main`/`master`. Permissions exatamente `contents: read` + `pull-requests: read` por job (`permissions: {}` no nível do workflow), sem secrets, `persist-credentials: false`, número do PR e SHAs só via `env` (nada controlado pelo head interpolado em `run:`), nenhum código do head executado. Bootstrap: o PR que introduz o CHANGE-4 (#61) não é coberto por esse job (o workflow ainda não existe no base); a label humana `policy-change-approved` no #61 é o grant de bootstrap. PRs de fork e do Dependabot sob `pull_request_target` recebem token read-only e nenhum secret (o job não usa); esse caminho só é exercitado depois do merge do #61 e o Nightly confirma no primeiro PR do Dependabot. Bumps do Dependabot do ecossistema github-actions tocam `.github/**` e por isso sempre exigem `policy-change-approved` — intencional. `.prettierrc` fica fora do CHANGE-4 de propósito (só formatação).

### Supply chain / ownership

- Actions pinadas por SHA no `verify.yml` e no `policy-base.yml`
- Dependabot **version updates**: somente `github-actions` na raiz, weekly, máx. 5 PRs (`.github/dependabot.yml`)
- Dependabot **security updates** ligados nas settings do repo: alerta npm → PR de lockfile no template/Todo. Esses PRs passam pelo `deps-lock` como qualquer outro (label `deps-approved`). **Não** há version update de npm
- CODEOWNERS em specs, `package.json` / lockfiles dos apps do kit, e `.github/workflows/**`

### SDD (presença, não hardening)

`docs/sdd/Security.md` (D15) exige heading + ≥1 requisito. Qualidade do texto não é gate. Requisitos atuais do SDD:

- autenticar APIs que mutam
- não logar secret / PII
- deny-by-default em rota desconhecida

O exemplo Todo é in-memory + API fina. Não trate isso como auth de produção.

## O que NÃO está implementado (não invente na policy)

- HTTPS/TLS, rate limit, brute-force no “login” (não há form login neste kit)
- Spring Security, BCrypt, roles, CSRF, Flyway, S3, Docker user `brewer`
- Dependabot version updates de npm (só security updates) e qualquer coisa Maven (dependabot, correr o Maven Enforcer Plugin); o diff semântico do pom já separa um bump de dependência (`deps-approved`) de uma mudança de plugin (`policy-change-approved`)
- O enforcer base-run (`policy-base.yml`) ainda só cobre os dois trees npm; `packages/gauntlet-gates/fixtures/**` não é tree de policy
- OSSAR / CodeQL / secret scanning nativo do GitHub como gate documentado aqui (CodeQL default setup está ligado nas settings e abre alertas, mas não é required check nem gate do kit)
- Scan de ofuscação (`"AKIA" + "…"`, JWT genérico) no `secrets-scan` local
- SLA de CVE em apps adoptados

## Práticas esperadas de quem contribui ou adopta

1. Nunca commitar `.env`, PEM, `.netrc`, `sk_live_`, `AKIA…`, `ghp_`, `github_pat_`.
2. Fixture e Gherkin: dados sintéticos (`example.com`, telefones `555`). CPF/CNPJ real falha o gate.
3. Agent não adiciona `secretsScan.allowPaths`. Para se humano.
4. Não desligar gate no `gauntlet.config.json` para “ficar verde”.
5. Grants são humanos: label `*-approved` + review APPROVED do OWNER do repo (`author_association` = `OWNER`) no SHA exato do head (app-identity-2); `ALLOW_*` / `*_APPROVED` só valem em corrida local. Workflow que afrouxa isso é mudança de segurança — CODEOWNERS em `.github/workflows/**`.
6. App gerado: copie esta política e **apague** o que for só do kit; adicione auth/TLS do _seu_ runtime.

## Referências no repo

- `docs/ADR-secrets-privacy.md`
- `docs/PREMISES.md` (item secrets-scan + Phase 3)
- `docs/sdd/Security.md`
- `.gitleaks.toml`
- `.github/workflows/verify.yml`
- `.github/workflows/policy-base.yml`
- `.github/dependabot.yml`
- `.github/CODEOWNERS`
- `examples/todo/AGENTS.md` / `templates/ts-node-web/AGENTS.md` (seção secrets)
