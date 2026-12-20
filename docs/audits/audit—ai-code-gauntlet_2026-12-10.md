# Auditoria — ai-code-gauntlet

Repositório: https://github.com/Klaillton/ai-code-gauntlet

**A premissa central do README, de que `protect-specs` é uma "hard tool", é falsa para renames. Reproduzi o bypass rodando o gate real, e ele não está em `LIMITATIONS.md`.**

## Escopo

Clonei o repo e li workflows, `human-grant.ts`, parte do `policy-base.ts`, `protect-specs`, `secrets-scan`, `no-cheat` e o app Todo. Rodei PoCs só no clone local, sem push.

**Não li:** `spec-sync.ts` (1.298 linhas), `mutation`, `gherkin-mutation`, `maven.ts`, `cli.js` (1.026 linhas), os 3 PRs abertos. Também não rodei o `verify` completo (Playwright).

Legenda: **\[Certeza\]** = executado ou confirmado no código; **\[Provável\]** = inferência forte; **\[Suposição\]** = preenchendo lacunas.

## 1. Bypass de rename nos gates de diff

- **\[Certeza\]** `git diff --name-only` com rename detection (padrão) lista só o destino.
- **Reprodução:** movi `features/health.feature` para `docs/health-feature.txt`. No template, `protect-specs` passou verde e `spec-sync` passou só com warn (D3 é lenient). A edição direta do mesmo arquivo foi bloqueada (controle).
- **Todo (strict):** o D3 pegou a remoção total, mas o `protect-specs` em si continuou cego.
- **\[Certeza\]** Adicionar `--no-renames` no `protect-specs` fez ele falhar corretamente.
- **\[Provável\]** O mesmo padrão aparece em `deps-lock`, `holes-review`, `spec-code`, `crap`, `mutation`, `spec-sync` e `policy-base.ts:479`. Confirmado no código, não rodei cada um.
- **Causa:** cada gate reimplementa `gitLines` e a lista de arquivos alterados (pelo menos 8 cópias). O bug é consequência da redundância.
- **Fix:** um helper único com `--no-renames`, mais um teste de regressão de rename por gate.

## 2. Aprovação do OWNER não está amarrada ao label

Discordo do desenho "label nomeia, review prova" (ADR-0002).

- **\[Certeza\]** O código (`evaluateReviewGrant`) aceita qualquer APPROVED do OWNER no head SHA mais o label. O review não diz qual grant está sendo dado.
- **\[Provável\]** Se a App ou o token dos agentes consegue rotular (o próprio ADR diz que a App pode), o fluxo é: você aprova o PR normalmente para mergear, o agente adiciona `policy-change-approved` sem novo commit, e vira grant para policy, deps e specs.
- **Risco:** a aprovação de rotina vira autorização de mudança de política.
- **O que eu faria:** exigir no corpo do review uma string de grant (`grant: policy-change-approved`). Isso evita depender de quem colocou o label, que é o problema do token compartilhado.

## 3. O fail-closed depende de configuração que o repo não verifica

- **\[Certeza\]** O README admite que `policy-base` "só bloqueia de verdade" como required status. Nenhum código garante isso.
- **\[Provável\]** O GitHub não deixa o autor aprovar o próprio PR. Se o único humano é o OWNER, PRs abertos por ele não têm grant possível. A saída vira push direto, que o job só marca vermelho depois do fato.
- **\[Provável\]** `policy-base.yml` não reroda em `pull_request_review`, mas `verify.yml` roda. Uma review dismissada depois do verde deixa o status antigo.
- **Risco:** `GAUNTLET_SHARED_TOKEN_LOGINS`, CODEOWNERS, ruleset e required checks são pontos únicos de falha silenciosa. Um script de "doctor" lendo a API de rulesets fecharia isso.

## 4. API Todo (provado com `app.request`)

| Entrada | Resultado |
| --- | --- |
| JSON malformado `{` | **500** |
| Body `null` | **500** (TypeError) |
| Título só com U+200B | **201** (aceito) |
| `Content-Type: text/plain` | **201** (CSRF-able) |
| Body de 5 MB de espaços | **201** (sem limite; `normalizeTitle` roda antes do teto de 120) |
| 60 emojis | OK; 61 dá 400 (conta UTF-16, não "characters") |

- **\[Certeza\]** `PORT=""` vira porta 0 (`Number("")`; o `??` não pega string vazia).
- **\[Certeza\]** `docs/sdd/Security.md` exige autenticar APIs que mutam, e o código não autentica. O D15 só checa presença do texto.
- **\[Certeza, por leitura\]** No front, `refreshHealth`, `loadTodos` e o clique em Complete não tratam erro, deixando "Loading…" eterno. O botão Add não é desabilitado, então duplo clique cria duplicatas.
- **Ponto cego do gauntlet:** o D11 verifica a presença de cenários `@edge`/`@unhappy`, não se os edges reais estão cobertos. Um 500 em JSON inválido passa por todos os gates.
- **Fix:** `app.onError`, `bodyLimit` do Hono, checar content-type JSON, remover `\p{Cf}` antes do trim, teto de itens.

## 5. `secrets-scan`: 8 segredos sintéticos, pegou 2

- **Pegou:** `AKIA…` literal e `password: "…"`.
- **Perdeu, documentado:** concatenação `"AKIA"+"…"` e JWT.
- **Perdeu, não documentado:** `postgres://user:senha@host`, `sk-` legado de 48 caracteres, SendGrid `SG.…` e `aws_secret_access_key = "…"`.
- **\[Suposição\]** O gitleaks da CI cobre parte disso. Não testei as regras default.
- **Fix:** a decisão "não inflar regex" (plan C3) é legítima para entropia. URL com credenciais e `SG.` têm ruído baixo e valem uma regra cada.

## 6. Menores

- **`no-cheat` \[Certeza\]:** a regex exige `skip|only` seguido direto de `(`. Não pega `it.skipIf(`, `it.todo(` nem `test.fails`.
- **`no-cheat` \[Provável\]:** `walk()` usa `statSync` e segue symlink; um ciclo derruba o gate.
- **`protect-specs` \[Certeza\]:** o `matchGlob` é artesanal; com mais de um `**` ignora os segmentos seguintes. Usa `"git"` via PATH, enquanto o `policy-base` usa binário absoluto.
- **Redundância \[Certeza\]:** 9.080 linhas de gates copiadas 3× (kit, template, Todo), 26 scripts em cada. O `check.mjs` de sync mitiga drift, mas a superfície de revisão triplica. Mesma situação para as skills.
- **Licença \[Certeza\]:** "All rights reserved" combinado com um CLI `create`/`adopt` feito para adoção. Ninguém pode usar legalmente sem permissão por escrito. Decida se é kit ou vitrine.
- **CODEOWNERS:** `docs/` e os `.md` dos pacotes ficam sem dono, e `sdd-presence` e `adr-lint` leem esses arquivos.

## Prioridade

1. O bypass de rename (#1). O fix de uma linha já foi validado.
2. O amarre review↔grant (#2).
3. O 500 em JSON inválido e o ZWSP (#4). Rápidos, e provam que o D11 não mede completude.

Próximo passo sugerido: auditar `spec-sync.ts` e o `cli.js` (path traversal em `adopt <path>`).
