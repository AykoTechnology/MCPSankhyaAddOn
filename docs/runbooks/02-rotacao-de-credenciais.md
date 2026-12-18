# Runbook 2 — Rotação da `x-api-key` e da senha do usuário técnico

**Quando:** rotina (trimestral), suspeita de vazamento, saída de quem conhecia o segredo, ou
`NAO_AUTORIZADO` / falha de login técnico persistente (alerta: 3 falhas seguidas de login).

**Princípio:** os segredos ficam só no cofre (Key Vault) e em variáveis de ambiente do serviço. Não
passam por chat, chamado, repositório ou evidência de teste. O servidor nunca os devolve nem os
registra (há testes que garantem).

## Passos (sem indisponibilidade)
1. **Usuário técnico:** peça ao administrador do Sankhya para definir a nova senha do usuário de
   leitura (o recomendado é um usuário **somente leitura**, e não o `SUP`).
2. **`x-api-key`:** gere a nova chave no add-on (parâmetro `AYKO_API_KEY`). Se o add-on ainda aceitar
   uma chave única de leitura e escrita, a rotação tem o mesmo impacto: registre isso como risco
   (requisito B1 de `docs/blueprint/09-requisitos-para-o-addon.md`).
3. **Cofre:** grave os novos valores em `SANKHYA_PASSWORD` e `AYKO_API_KEY` no Key Vault.
4. **Aplicar:** reimplante/reinicie a instância (rolling). A sessão Sankhya em memória é descartada e
   o novo login usa os valores novos. Aguarde `/readyz` verde antes de seguir.
5. **Validar:** uma consulta de produto com um token de teste; conferir que não há `NAO_AUTORIZADO`
   nos logs.
6. **Invalidar o antigo:** só depois de validar, revogue a chave/senha anterior no Sankhya/add-on.

## Se houve vazamento
Trate também como incidente ([runbook 5](05-incidente-lgpd.md)): revogue primeiro (passo 6 antes do 3),
aceite a indisponibilidade curta e revise o `audit_log` e os acessos ao ERP no período.

## Segredo do Entra (`ENTRA_CLIENT_SECRET`)
Pertence ao processo da UI (imagem `admin`), não ao `/mcp`. Crie o novo segredo no registro do app,
grave-o no cofre, reinicie a UI e confira `entra-sync --dry-run`; só então apague o antigo.

## Segredo de auditoria
`AUDIT_HMAC_KEY` não se rotaciona de forma casual: trocá-la torna os hashes de filtro antigos
incomparáveis com os novos. Se precisar trocar, guarde a chave antiga junto com o período em que
valeu, para continuar respondendo "quem consultou X".
