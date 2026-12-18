# Runbooks operacionais

Procedimentos para quem opera o servidor MCP. Os comandos de administração usam a CLI
`node dist/cli/admin.js` (precisa de `DATABASE_URL`, na imagem `admin`); ela passa pelo mesmo
`AdminService` que a UI de gestão usa, então cada mudança fica registrada em `audit_log`.

| # | Situação | Documento |
|---|---|---|
| 1 | Sankhya fora do ar / circuit breaker aberto | [01-sankhya-fora-do-ar.md](01-sankhya-fora-do-ar.md) |
| 2 | Rotação da `x-api-key` e da senha do usuário técnico | [02-rotacao-de-credenciais.md](02-rotacao-de-credenciais.md) |
| 3 | Revogar o acesso de um usuário ou de um token | [03-revogacao-de-acesso.md](03-revogacao-de-acesso.md) |
| 4 | Desligar uma tool (kill switch) | [04-desligar-uma-tool.md](04-desligar-uma-tool.md) |
| 5 | Incidente com dados pessoais (LGPD art. 48) | [05-incidente-lgpd.md](05-incidente-lgpd.md) |
| 6 | Atualização do catálogo após nova versão do add-on | [06-atualizacao-do-addon.md](06-atualizacao-do-addon.md) |
| 7 | Deploy, migrações e papéis de banco | [07-deploy-e-migracoes.md](07-deploy-e-migracoes.md) |

Regras que valem em todos: nunca colar token, senha, `x-api-key` ou `mgeSession` em chamado, chat
ou log; nunca consultar o Sankhya "por fora" com a conta técnica para investigar; registrar o
horário e quem executou cada passo.
