# Runbook 6 — Atualização do catálogo após nova versão do add-on

**Quando:** o SankhyaAddOn publica uma versão que muda um `*LookupRequestDTO`, as colunas de um `Get`
ou o formato do envelope.

## Passos
1. **Ler a mudança:** `docs/connect/openapi.yaml` e os `*LookupRequestDTO` do add-on. Anote filtros
   novos ou removidos e colunas novas ou removidas.
2. **Quality primeiro:** rode a cobertura de colunas contra o Quality com os códigos conhecidos:
   ```bash
   node scripts/e2e/run.mjs --target quality --codprod <...> --contract <N> --codparc <N> \
     --service-code <N> --group <N> --opp <N> --vend <N>
   ```
   Os casos W01 a W07 listam, por tool, as colunas que a tool lê e o add-on não devolve mais. Eles
   gravam só nomes de colunas, nunca valores.
3. **Ajustar a tool:** em `src/tools/<dominio>.ts`, atualize `sources` e `project`. Um teste mantém
   `sources` igual à projeção, então esquecer um dos dois quebra o build.
4. **Atualizar o resto:** `FIELD_DOCS` do glossário (um teste cobre as colunas), o catálogo
   `docs/blueprint/04-catalogo-de-tools.md`, os casos de `evals/wave1.json` afetados e a fixture
   anonimizada, se o formato mudou.
5. **Perfis:** colunas removidas deixam de ser concedíveis; veja se algum perfil as citava
   (`profile-save` valida contra o catálogo e rejeita campo desconhecido).
6. **Segurança:** se a mudança toca allowlist, sanitização ou autorização, os testes de segurança
   correspondentes precisam ser atualizados no mesmo PR (regra 6 do `AGENTS.md`).
7. **Promover:** Dev → UAT → Prd, com o smoke de consulta por domínio habilitado.

## Se o add-on quebrar o contrato sem aviso
Desligue a tool afetada ([runbook 4](04-desligar-uma-tool.md)) enquanto o ajuste não sai: é melhor
uma tool fora do ar do que uma resposta com campos vazios.
