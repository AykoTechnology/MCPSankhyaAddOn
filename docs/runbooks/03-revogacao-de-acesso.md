# Runbook 3 — Revogar o acesso de um usuário ou de um token

**Quando:** colaborador desligado, token vazado ou exposto, uso anômalo, pedido do encarregado de
dados.

## Um token específico
```bash
node dist/cli/admin.js token-list   --user <USER_ID>
node dist/cli/admin.js token-revoke --id <TOKEN_ID>
```
`token-list` mostra id, rótulo, prefixo, validade, revogação e último uso, nunca o texto do token (só o SHA-256 existe
no banco).

Pela UI de gestão: o próprio usuário revoga os seus em **My tokens**, e um administrador revoga um ou todos
os tokens de alguém na página do usuário (`/users/<id>`). As duas vias gravam `token.revoke` com o ator
`ui:<upn>` e valem em até 15 s, como na CLI.

## Todos os acessos de uma pessoa
```bash
node dist/cli/admin.js user-disable --user <USER_ID>
```
Isso desativa o usuário e revoga todos os tokens dele. Para quem vem do Entra, desative também a
conta no Entra ID: o `entra-sync` (a cada 5 min) já desativaria a pessoa que saiu dos grupos, mas
`user-disable` age na hora e uma desativação feita por administrador **nunca** é desfeita pelo
sync (`disabled_reason = 'admin'`).

## Quanto demora
A verificação de token tem cache de **até 15 s** (`tokenCacheMs`); depois disso, o token revogado
recebe 401. O caso mais urgente se resolve em segundos; se o dano for grave, reinicie a instância
para esvaziar o cache.

## Depois
1. Registre no incidente quem revogou e quando (`audit_log` já guarda o ator da CLI).
2. Se houve suspeita de uso indevido, extraia as consultas do usuário no período com o
   [runbook 5](05-incidente-lgpd.md).
3. Quando a pessoa voltar a ter acesso legítimo, o acesso é reativado pelo Entra (se foi o sync que
   a desativou) ou por um administrador (se foi `user-disable`), e **um token novo** é emitido: o
   antigo permanece revogado.

## Reduzir o alcance de um perfil
Tirar acesso de um perfil aplica na hora (a tela de perfis, `Save profile`). Já liberar dado pessoal ou
financeiro, enfraquecer uma máscara ou subir um limite fica retido em `/approvals` até um segundo
administrador aprovar. O histórico do perfil (`/profiles/<nome>/history`) mostra quem pediu, quem
aprovou e o antes/depois, e serve para reverter: abra o estado anterior e salve de novo.

