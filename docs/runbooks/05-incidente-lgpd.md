# Runbook 5 — Incidente com dados pessoais (LGPD art. 48)

**Quando:** suspeita de que dados pessoais foram acessados ou expostos além do permitido (token
vazado, usuário com perfil excessivo, resposta com dado que não devia sair, comportamento do
segundo cérebro).

**Quem decide a comunicação:** o encarregado de dados (DPO) e o jurídico. Este runbook apenas
levanta fatos; **não** notifique ninguém por conta própria.

## 1. Conter (minutos)
- Revogue o token ou desative o usuário: [runbook 3](03-revogacao-de-acesso.md).
- Se o problema é de uma tool, desligue-a: [runbook 4](04-desligar-uma-tool.md).
- Se há credencial exposta: [runbook 2](02-rotacao-de-credenciais.md).
- Preserve evidências: não apague logs nem o arquivo de auditoria (`AUDIT_LOG_FILE`).

## 2. Levantar o que aconteceu
A trilha de auditoria é um stream próprio (JSON por linha) com `ts`, `actor` (id do usuário),
`tool`, `filtersHash`, `records`, `bytes`, `truncated`, `cacheHit`, `outcome`, `errorCode`,
`latencyMs` e `traceId`.

- **O que o usuário X consultou, e quando:** filtre por `actor`.
- **Quem consultou o CPF/CNPJ Y:** recalcule o HMAC do filtro com a chave `AUDIT_HMAC_KEY` (do
  período) e procure o `filtersHash`. O HMAC cobre só os filtros identificadores
  (`{"document":"<valor normalizado>"}` ou `{"codParc":N}`), e não as opções da chamada. Nunca grave o
  valor em claro em chamado ou planilha.
- **Volume e abrangência:** some `records` por `actor` e período; compare com a média do usuário.
- **Correlacionar com o trace:** use `traceId` no backend de observabilidade.
- **Trilha de administração:** a tabela `audit_log` do banco mostra quem alterou perfis, atribuições
  e tokens (ator da CLI/UI).

## 3. Delimitar o escopo
Quais **campos** foram entregues? Veja o perfil do usuário na época (`profiles`/`profile_tools` e o
histórico em `audit_log`) e o catálogo da tool. Lembre que CPF e e-mail saem **mascarados** conforme o
perfil, e que senha, salário, token e afins nunca saem (bloqueio no código).

## 4. Registrar
Linha do tempo, usuários e tokens afetados, tools e campos, número aproximado de registros, causa
provável, ações de contenção. Entregue ao encarregado de dados.

## 5. Corrigir
Ajuste de perfil, nova máscara, tool desligada ou corrigida, teste de segurança que cobre o caso, e
revisão do PR correspondente. Pessoas e dados de RH só entram após a avaliação de impacto (DPIA)
prevista na Onda 3.
