# 04 – Catálogo de tools

Fonte dos contratos: `SankhyaAddOn` — `README.md`, `AGENTS.md`,
`docs/connect/openapi.yaml` e os `*LookupRequestDTO` em
`model/src/main/java/tech/ayko/connect/model/dto/`. Ao mudar o add-on, este catálogo e
os testes de contrato precisam ser atualizados juntos.

## Convenções

- **Nome**: `sankhya_<domain>_<action>` em `snake_case` (ação padrão: `get`) (compatível com todos os
  clientes; a especificação permite `.`, mas há clientes que não aceitam).
- **Título e descrição em inglês**, com: o que faz, quando usar, quando **não**
  usar, quais identificadores aceita. Descrições curtas (≤ 400 caracteres) — elas
  ocupam o contexto do modelo em toda conversa.
- **Entradas em camelCase inglês** (`document`, `phone`, `reference`; códigos do ERP mantêm o nome Sankhya, ex.: `codParc`), mapeadas para o
  contrato do add-on em `toRequest`. Nunca aceitar `serviceName`, `expand` livre ou
  JSON arbitrário.
- **Saída**: `outputSchema` + `structuredContent` com
  `{ items: [...], total, truncated, source: { service, queriedAt } }` e um resumo
  textual curto em `content`.
- **Anotações**: todas com `readOnlyHint: true`, `destructiveHint: false`,
  `idempotentHint: true`, `openWorldHint: false`.
- **`expand`**: só valores de uma *allowlist* por tool, expostos como booleanos
  semânticos (`includeContacts`, `incluirItens`) — o modelo não precisa conhecer nomes
  de relacionamentos Jape.
- **Limites padrão**: `maxRecords` por tool (abaixo) e 25 kB por resposta.

## Onda 1 — cadastros e comercial (MVP)

| Tool | Service do add-on | Entrada (ao menos um) | Regras | Escopo | Cache |
|---|---|---|---|---|---|
| `sankhya_partner_get` | `AykoPartnerProfileSP.Get` | `codParc` **ou** `document` (CPF/CNPJ) | Exatamente um filtro; `includeContacts` (padrão `false`, contatos limitados a 10) | `sankhya.partner.read` | 120 s |
| `sankhya_contact_get` | `AykoContactProfileSP.Get` | `codParc`, `codParc + codContato`, `document`, `email`, `phone` | `document` não combina com códigos; `email`/`phone` combinam por AND; telefone exato como armazenado | `sankhya.partner.read` | 60 s |
| `sankhya_product_get` | `AykoProductRegistrationSP.Get` | `codProd` **ou** `referencia` | Em referência duplicada, o add-on devolve o maior `CODPROD` | `sankhya.catalog.read` | 600 s |
| `sankhya_service_get` | `AykoServiceRegistrationSP.Get` | `codProd` **ou** `supplierReference` | Idem produto (`REFFORN`) | `sankhya.catalog.read` | 600 s |
| `sankhya_business_group_get` | `AykoBusinessGroupProfileSP.Get` | `codGrupoEmpresarial` **ou** `name` | `name` exige ≥ 3 caracteres | `sankhya.catalog.read` | 600 s |
| `sankhya_contract_get` | `AykoContractRegistrationSP.Get` | `numContrato` (obrigatório) | Itens, preços e ocorrências limitados (ex.: 50 itens, últimas 20 ocorrências); preços só com `sankhya.finance.read` | `sankhya.commercial.read` | 60 s |
| `sankhya_opportunity_get` | `AykoOpportunityProfileSP.Get` | `idOpp` **ou** `sfOppId` | Inclui `items` | `sankhya.commercial.read` | 60 s |
| `sankhya_seller_get` | `AykoSellerProfileSP.Get` | `codVend` **ou** `email` | Credenciais removidas (add-on + MCP) | `sankhya.commercial.read` | 300 s |

### Implementação da Onda 1 (Fase 1A) — o que mudou em relação à tabela

- **Escopos viraram perfis** (ADR-0006/0007): a coluna "Escopo" é a intenção; quem decide o acesso é
  o perfil do usuário (tools + campos + máscaras + limites).
- **Entradas reais:** `document` aceita CPF/CNPJ com ou sem pontuação (enviado só com dígitos);
  `sankhya_service_get` usa `supplierReference` (enviado como `reference`);
  `sankhya_contact_get` usa `phone` (enviado como `telefoneNumero`) e aceita `codParc` sozinho
  ou com `codContato`; `sankhya_contract_get` tem `includeItems`, `includeOccurrences`
  (as 20 mais recentes) e `includePrices` (só aparece com o campo `prices` concedido);
  `sankhya_partner_get` tem `includeContacts` (máx. 10).
- **Máscaras** por perfil: `cpf` (só valores de 11 dígitos; CNPJ de empresa não é mascarado),
  `email`, `last4`, `redact`. Colunas de filhos usam `campo.coluna` (ex.: `contacts.email`).
- **Colunas projetadas** vêm de documentação e logs do add-on (TGFPAR/TGFCTT, `AD_TGVOPP`,
  campos mínimos do contrato, `AD_GRUPAR`, `SellerFieldRules`), **e foram confirmadas no Quality em 2026-12-18** (ver 11-fase-1a-status.md); onde a coluna
  não existia, saiu da projeção. Exceção: as seis colunas de oportunidade que só a produção devolve
  (início/fim do contrato, origem, congelada, cancelamento, tipo) ficam como opcionais e saem `null`
  quando o add-on da instância não as envia. Cada tool declara `sources` (colunas do ERP que lê); os casos W01–W07 do runner
  confirmam, no Quality e em produção, que todas existem.

## Onda 2 — financeiro e integração

| Tool | Service | Entrada | Regras | Escopo | Cache |
|---|---|---|---|---|---|
| `sankhya_invoice_get` | `AykoInvoiceProfileSP.Get` | `nunota` (obrigatório) | Itens limitados a 50 | `sankhya.finance.read` | 60 s |
| `sankhya_integration_event_get` | `AykoEventProfileSP.Get` | `eventId` (obrigatório) | Retorna status, mensagem e `history[]`; payload da fila **não** é retornado (pode conter PII) | `sankhya.integration.read` | sem cache |

## Onda 3 — pessoas e acessos (sensível; exige RIPD aprovado)

| Tool | Service | Entrada | Regras | Escopo | Cache |
|---|---|---|---|---|---|
| `sankhya_employee_get` | `AykoEmployeeProfileSP.Get` | `codEmp + codFunc`, `codEmp + email` ou `cpf` | Só `codEmp` (lista a empresa inteira) **não** é aceito; CPF não combina com outros; CPF mascarado na saída | `sankhya.people.read` | sem cache |
| `sankhya_hierarchy_get` | `AykoEmployeeHierarchySP.Get` | `email`, `emailLider`, `codEmp + codFunc`, `lider`, `regime` (combinados por AND) | `regime` sozinho não é aceito (lista ampla); `SALARIO` bloqueado em duas camadas | `sankhya.people.read` | sem cache |
| `sankhya_leadership_get` | `AykoLeadershipProfileSP.Get` | par `codEmp + codFunc` e/ou par `codEmpLider + codFuncLider` | Pares sempre completos | `sankhya.people.read` | sem cache |
| `sankhya_contractor_link_get` | `AykoVinculoPJProfileSP.Get` | `codEmp + codVpj` | Só `codEmp` não é aceito | `sankhya.people.read` | sem cache |
| `sankhya_user_get` | `AykoUserProfileSP.Get` | `codUsu` **ou** `nomeUsu` | Campos de senha/token/biometria removidos | `sankhya.access.read` | sem cache |
| `sankhya_user_relationship_get` | `AykoUserRelationshipSP.Get` | `codUsu` e/ou `codUsuRel` (+ `tipo` opcional) | `tipo` sozinho não é aceito | `sankhya.access.read` | sem cache |

> Regra geral: o add-on aceita alguns filtros "amplos" (só `codEmp`, sem filtro,
> `expand:["*"]`) que retornam domínios inteiros. **O MCP é mais restritivo que o
> add-on de propósito.** Listagens amplas só serão oferecidas quando o add-on tiver
> paginação ([09](09-requisitos-para-o-addon.md)).

## Services do add-on fora do catálogo atual

Encontrados na coleção Postman do add-on (dezembro/2026):

| Service | Decisão |
|---|---|
| `AykoContractMeasurementSP.Get` (`contractId`, `baseProductCode`, `measurementId`) | Na allowlist; tool `sankhya_contract_measurement_get` prevista para a Onda 2 |
| `AykoContractVendorLinkSP.Get` (`vendorContractId`, `linkId`, `customerContractId`, `customerProductCode`) | Na allowlist; tool `sankhya_contract_vendor_link_get` prevista para a Onda 2 |
| `AykoEmployeePayslipSP.Get` (retorna o **PDF do holerite** em base64) | **Bloqueado** (`DENIED_SERVICES`): dado restrito e respostas gigantes. Só reavaliar com decisão formal de RH/DPO |

## Tools compostas (Onda 2+)

Orquestram várias chamadas `Get` respeitando os mesmos escopos (cada sub-chamada é
autorizada individualmente):

| Tool | Composição | Observação |
|---|---|---|
| `sankhya_customer_overview` | parceiro + contatos (+ grupo empresarial) | Resumo para o segundo cérebro em 1 chamada; contratos/oportunidades entram quando o add-on aceitar filtro por `codParc` |
| `sankhya_contract_summary` | contrato + parceiro do contrato | Converte códigos em nomes, reduz *round-trips* do agente |

Composição só no servidor quando reduzir tokens e chamadas de forma mensurável; caso
contrário, deixar o agente encadear tools simples.

## Resources e prompts MCP

| Tipo | Nome / URI | Conteúdo |
|---|---|---|
| Resource | `sankhya://glossary` | Glossário: entidades, chaves, convenções de resultado e orientação de uso. Sem dados de cliente; igual para todos. Implementado |
| Resource | `sankhya://fields/{tool}` | Significado dos campos que a tool devolve **para o usuário** (só campos concedidos, com máscaras e limite); tool não concedida responde como inexistente. Implementado |
| Resource template (adiado) | `sankhya://parceiro/{codParc}` | Mesmo conteúdo da tool, para clientes que anexam contexto por URI |
| Prompt | `customer_360` | Roteiro: identificar parceiro → contatos → vendedor → contratos/oportunidades **que o usuário informar** (não há listagem por cliente), citando fontes. Só aparece para quem tem `sankhya_partner_get`; os passos usam apenas as tools do usuário. Argumentos validados (`codParc` ou `document`). Implementado |
| Prompt | `integration_event_diagnosis` | Roteiro para explicar falha de um `eventId` à equipe |

## Formato de saída (exemplo)

```json
{
  "structuredContent": {
    "items": [
      {
        "codParc": 1585,
        "name": "Example Customer Ltd",
        "document": "12.345.678/0001-90",
        "active": true,
        "contacts": [{ "codContato": 1, "name": "Maria", "email": "m***@exemplo.com" }]
      }
    ],
    "total": 1,
    "truncated": false,
    "source": { "service": "AykoPartnerProfileSP.Get", "queriedAt": "2026-12-17T14:03:11Z" }
  },
  "content": [{ "type": "text", "text": "1 parceiro encontrado: Cliente Exemplo Ltda (codParc 1585), ativo, 1 contato." }],
  "_meta": { "classificacao": "confidencial", "cacheableUntil": "2026-12-17T14:05:11Z" }
}
```

## Erros

| Situação | Resultado MCP | Código |
|---|---|---|
| Entrada inválida (Zod) | `isError: true`, mensagem orientando a correção | `INVALID_INPUT` |
| Sem escopo | `isError: true` (ou 403 na camada HTTP) | `ACCESS_DENIED` |
| Nenhum registro | **Não** é erro: `items: []`, `total: 0` | — |
| Limite de taxa | `isError: true`, com `retryAfterSeconds` | `RATE_LIMITED` |
| Sankhya indisponível / breaker aberto | `isError: true` | `ERP_UNAVAILABLE` |
| `REQUISICAO_INVALIDA`/`REGRA_DE_NEGOCIO` do add-on | `isError: true`, mensagem sanitizada | `ERP_REJECTED` |
| `NAO_AUTORIZADO` do add-on | Renovar sessão 1×; persistindo, `ERP_UNAVAILABLE` + alerta | — |

Mensagens de erro são escritas para o **modelo se corrigir** ("Informe codParc ou
documento, não ambos"), sem stack trace, SQL, nomes de tabela ou dados do ERP.

## Exemplo de política declarativa

Exemplo histórico em [`config/tool-policy.example.yaml`](../../config/tool-policy.example.yaml): hoje a
política (tools, campos, máscaras, limites) é cadastrada como perfis no PostgreSQL pela UI de gestão
(ADR-0007/0008); o código só declara quais colunas cada tool pode oferecer.
