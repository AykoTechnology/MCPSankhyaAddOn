# Runbook 4 — Desligar uma tool (kill switch)

**Quando:** uma tool devolve dado errado ou sensível por engano, o add-on mudou o contrato de um
`Get`, ou o domínio precisa ser retirado do ar por decisão de negócio ou do encarregado.

## Para todos, imediatamente
Defina a variável de ambiente do serviço e reinicie (rolling):
```
MCP_DISABLED_TOOLS=sankhya_contract_get,sankhya_opportunity_get
```
- A tool some de `tools/list` e não pode ser chamada, **qualquer que seja o perfil** do usuário.
- Quem só tinha tools desligadas recebe 403, como quem não tem perfil.
- Um nome desconhecido faz o servidor **não subir**, o que evita achar que algo está desligado
  quando não está.
- O prompt `customer_360` e os resources deixam de citar a tool, porque são montados a partir do que
  o usuário efetivamente recebe.

## Para um grupo de pessoas
Não use o kill switch: edite o perfil (`profile-save`, que substitui a lista de tools) ou remova a
atribuição (`assign` / desassociar), conforme o [runbook 3](03-revogacao-de-acesso.md).

## Voltar a ligar
Remova o nome de `MCP_DISABLED_TOOLS` e reinicie. Antes, confirme a correção com os casos W do
runner E2E contra o Quality (`scripts/e2e/run.mjs`).

## Limite conhecido
Não há feature flag em tempo real: a troca depende de reinício. Se isso for lento demais para a
operação, o caminho é ler a lista do banco com o mesmo cache curto dos perfis (candidato a uma fatia futura).
