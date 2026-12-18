# Runbook 2 — Rotação da `x-api-key` e da senha do usuário técnico

**Quando:** rotina (trimestral), suspeita de vazamento, saída de quem conhecia o segredo, ou
`NAO_AUTORIZADO` / falha de login técnico persistente (alerta: 3 falhas seguidas de login).

**Princípio:** os segredos ficam só no cofre (Secrets nativos do Kubernetes: `mcp-secrets`, `admin-secrets`, `migrate-secrets`) e chegam ao processo como variáveis de ambiente. Não
passam por chat, chamado, repositório ou evidência de teste. O servidor nunca os devolve nem os
registra (há testes que garantem).

## Passos (sem indisponibilidade)
1. **Usuário técnico:** peça ao administrador do Sankhya para definir a nova senha do usuário de
   leitura (o recomendado é um usuário **somente leitura**, e não o `SUP`).
2. **`x-api-key`:** gere a nova chave no add-on (parâmetro `AYKO_API_KEY`). Se o add-on ainda aceitar
   uma chave única de leitura e escrita, a rotação tem o mesmo impacto: registre isso como risco
   (requisito B1 de `docs/blueprint/09-requisitos-para-o-addon.md`).
3. **Cofre:** num arquivo `.env` fora do repositório (`chmod 600`), com os novos `SANKHYA_PASSWORD` e `AYKO_API_KEY`, rode `node scripts/k8s/check-secret-env.mjs mcp <arquivo>` e depois `kubectl -n mcp-sankhya create secret generic mcp-secrets --from-env-file=<arquivo> --dry-run=client -o yaml | kubectl apply -f -`. Apague o arquivo em seguida.
4. **Aplicar:** `kubectl -n mcp-sankhya rollout restart deploy/mcp-sankhya` (rolling; as variáveis só são lidas na partida). A sessão Sankhya em memória é descartada e
   o novo login usa os valores novos. Aguarde `/readyz` verde antes de seguir.
5. **Validar:** uma consulta de produto com um token de teste; conferir que não há `NAO_AUTORIZADO`
   nos logs.
6. **Invalidar o antigo:** só depois de validar, revogue a chave/senha anterior no Sankhya/add-on.

## Se houve vazamento
Trate também como incidente ([runbook 5](05-incidente-lgpd.md)): revogue primeiro (passo 6 antes do 3),
aceite a indisponibilidade curta e revise o `audit_log` e os acessos ao ERP no período.

## Segredo do Entra (`ENTRA_CLIENT_SECRET`)
Pertence ao processo da UI (imagem `admin`), não ao `/mcp`. Crie o novo segredo no registro do app,
atualize o `admin-secrets` como acima, reinicie o Deployment `mcp-sankhya-admin` e confira `entra-sync --dry-run`; só então apague o antigo.

## Senhas do banco (com o chart Helm)
As três senhas (`mcp_app`, `admin_app`, `mcp_migrator`) e a do superusuário são geradas pelo chart em
`mcp-sankhya-db-credentials` e preservadas entre `upgrade`s. Para rotacionar uma: apague a chave dela nesse Secret
(`kubectl -n mcp-sankhya patch secret mcp-sankhya-db-credentials --type=json -p '[{"op":"remove","path":"/data/MCP_APP_PASSWORD"}]'`)
e rode um `helm upgrade`: o chart gera outra, regrava o `mcp-db`/`admin-db`/`migrate-db` e o hook `db-provision`
aplica a senha no banco. Depois, `rollout restart` dos Deployments (as variáveis só são lidas na partida).
A senha do superusuário `postgres` só vale na criação do volume: trocá-la é manual (`ALTER ROLE`).
`mcp-secrets` e `admin-secrets` seguem pelo passo 3 acima, com `check-secret-env.mjs --chart`.

## Segredo de auditoria
`AUDIT_HMAC_KEY` não se rotaciona de forma casual: trocá-la torna os hashes de filtro antigos
incomparáveis com os novos. Se precisar trocar, guarde a chave antiga junto com o período em que
valeu, para continuar respondendo "quem consultou X".
