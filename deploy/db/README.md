# PostgreSQL privado: um papel de banco por processo

O banco guarda usuários, perfis, tokens (só o SHA-256), sessões da UI e a auditoria administrativa.
Cada processo entra com o seu próprio login, e cada login só tem o que o código dele usa
(`src/db/access.ts` é a fonte única; `test/security/db-roles.test.ts` executa os fluxos reais sob cada papel).

| Login | Processo | Pode |
|---|---|---|
| `mcp_app` (grupo `mcp_runtime`) | `/mcp` | ler usuários, perfis, atribuições, grupos e tokens; gravar **só** `tokens.last_used_at` |
| `admin_app` (grupo `admin_runtime`) | UI de gestão e sincronização do Entra | gravar política, tokens, sessões e *leases*; **só acrescentar** em `audit_log` |
| `mcp_migrator` | Job `release` | é dono das tabelas; migra e aplica os privilégios |

Ninguém além do dono tem DDL. Nenhum papel é superusuário, cria papéis ou bancos. `PUBLIC` não tem nada.
Uma tabela nova **sem decisão** em `ACCESS` faz o `release` abortar, em vez de ficar aberta ou inacessível.

## Banco dentro do cluster, pelo chart Helm
Com o chart (`deploy/helm/mcp-sankhya`) o PostgreSQL é um `StatefulSet` do próprio release e **ninguém roda o
`db-provision` à mão**: um Job de hook o executa com o superusuário do banco do release e senhas aleatórias que o
chart gera e preserva. Os três logins e os privilégios são os mesmos descritos abaixo (`src/db/access.ts`).
Com `postgresql.enabled=false` o chart volta ao modelo abaixo (instância externa, DBA, Secrets `mcp-db`, `admin-db`
e `migrate-db` criados à mão). **O chart não faz backup**: é pendência sem bloqueio na etapa de testes em produção e bloqueia o uso
real (backup cifrado e teste de restauração). Veja `docs/blueprint/14-plano-helm-arc.md`, seção 7.

## Primeira vez (um DBA com CREATEROLE)
1. Crie o banco vazio (`mcp`), em uma instância **sem IP público**.
2. Gere três senhas diferentes, de 24 caracteres ou mais, e guarde-as só nos arquivos de Secret (fora do Git).
3. Provisione os papéis. As senhas vão por variável de ambiente, nunca por argumento de linha de comando:

```bash
export DATABASE_URL='postgres://<dba>:<senha>@<host>:5432/mcp?sslmode=require'
export MCP_APP_PASSWORD=... ADMIN_APP_PASSWORD=... MIGRATOR_PASSWORD=...
node dist/cli/admin.js db-provision
```

4. Monte os três Secrets com os mesmos logins (`mcp_app`, `admin_app`, `mcp_migrator`); o
   `scripts/k8s/check-secret-env.mjs` recusa o login errado em cada um (ver `deploy/k8s/README.md`).
5. Rode o Job `deploy/k8s/migrate` (`release`): migra e aplica os privilégios. Depois suba `mcp` e `admin`.

`db-provision` de novo **rotaciona** as senhas, sem recriar os papéis. Depois, atualize os Secrets e reinicie os pods.

## Banco que já existia, com outro dono
As tabelas precisam pertencer a `mcp_migrator`. Como DBA: `REASSIGN OWNED BY <dono_antigo> TO mcp_migrator;`
e rode o `release`. Confira com `\dt` que nenhuma tabela ficou com o dono antigo.

## Requisitos da instância (a infraestrutura, não este repositório)
- **Acesso privado:** endpoint privado ou rede interna; sem IP público; o *firewall* do banco aceita só a
  saída do cluster. As `NetworkPolicy` de `deploy/k8s/base` já limitam quem do cluster fala com o banco.
- **TLS:** `sslmode=require` no mínimo (o checker exige); `verify-full` com a CA da instância é melhor.
- **Backups criptografados** e teste de restauração; retenção conforme a política. O banco contém
  identificadores de pessoas (`upn`, nome) e a trilha administrativa.
- **Criptografia em repouso** do disco e do backup.
- Contas pessoais do DBA separadas dos três logins da aplicação, com auditoria de conexão.

## O que isso não resolve
Quem tiver acesso de superusuário ao banco ou o `mcp_migrator` altera tudo, inclusive a auditoria.
A trilha administrativa em `audit_log` é imutável **para a aplicação**; a trilha que precisa resistir a
um administrador é a de chamadas (`stream: audit`), enviada a um armazenamento write-once.
