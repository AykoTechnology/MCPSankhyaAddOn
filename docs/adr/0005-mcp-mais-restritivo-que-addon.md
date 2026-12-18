# ADR-0005 — O MCP é mais restritivo que o add-on

**Status:** Aceita (implementada) · **Data:** 2026-12-17

## Contexto
O add-on aceita `Get` sem filtro (domínio inteiro), `expand:["*"]` com filtro e
retorna todas as colunas do `DynamicVO` (salvo `AD_AYKO_CONFIG_FIELD`). Isso atende
integrações sistema-a-sistema, mas não um LLM: custo de tokens, risco de exfiltração
e carga no ERP.

## Decisão
- Toda tool exige ao menos um identificador; filtros amplos (ex.: só `codEmp`) são
  recusados.
- `expand` apenas por *allowlist*, exposto como booleanos semânticos.
- *Allowlist* de campos por tool/perfil, mascaramento de PII e lista de bloqueio fixa
  de segredos, independentemente da configuração do add-on.
- Tetos de registros e bytes com `truncado: true`.

## Consequências
- (+) Defesa em profundidade e respostas compactas.
- (−) Perguntas de listagem ("todos os contratos ativos") ficam sem resposta até o
  add-on oferecer filtros e paginação (doc 09).
