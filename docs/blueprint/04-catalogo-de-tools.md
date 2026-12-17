# 04 – Catálogo de tools

Fonte dos contratos: `SankhyaAddOn` — `README.md`, `AGENTS.md`,
`docs/connect/openapi.yaml` e os `*LookupRequestDTO` em
`model/src/main/java/tech/ayko/connect/model/dto/`. Ao mudar o add-on, este catálogo e
os testes de contrato precisam ser atualizados juntos.

## Convenções

- **Nome**: `sankhya_<dominio>_<acao>` em `snake_case` (compatível com todos os
  clientes; a especificação permite `.`, mas há clientes que não aceitam).
- **Título e descrição em português**, com: o que faz, quando usar, quando **não**
  usar, quais identificadores aceita. Descrições curtas (≤ 400 caracteres) — elas
  ocupam o contexto do modelo em toda conversa.
- **Entradas em camelCase português** (`documento`, `codParc`), mapeadas para o
  contrato do add-on em `toRequest`. Nunca aceitar `serviceName`, `expand` livre ou
  JSON arbitrário.
- **Saída**: `outputSchema` + `structuredContent` com
  `{ itens: [...], total, truncado, fonte: { servico, consultadoEm } }` e um resumo
  textual curto em `content`.
- **Anotações**: todas com `readOnlyHint: true`, `destructiveHint: false`,
  `idempotentHint: true`, `openWorldHint: false`.
- **`expand`**: só valores de uma *allowlist* por tool, expostos como booleanos
  semânticos (`incluirContatos`, `incluirItens`) — o modelo não precisa conhecer nomes
  de relacionamentos Jape.
- **Limites padrão**: `maxRecords` por tool (abaixo) e 25 kB por resposta.

## Onda 1 — cadastros e comercial (MVP)

| Tool | Service do add-on | Entrada (ao menos um) | Regras | Escopo | Cache |
|---|---|---|---|---|---|
| `sankhya_parceiro_buscar` | `AykoPartnerProfileSP.Get` | `codParc` **ou** `documento` (CPF/CNPJ) | Exatamente um filtro; `incluirContatos` (padrão `false`, contatos limitados a 10) | `sankhya.parceiro.read` | 120 s |
| `sankhya_contato_buscar` | `AykoContactProfileSP.Get` | `codParc`, `codParc + codContato`, `documento`, `email`, `telefone` | `documento` não combina com códigos; `email`/`telefone` combinam por AND; telefone exato como armazenado | `sankhya.parceiro.read` | 60 s |
| `sankhya_produto_buscar` | `AykoProductRegistrationSP.Get` | `codProd` **ou** `referencia` | Em referência duplicada, o add-on devolve o maior `CODPROD` | `sankhya.cadastro.read` | 600 s |
| `sankhya_servico_buscar` | `AykoServiceRegistrationSP.Get` | `codProd` **ou** `referenciaFornecedor` | Idem produto (`REFFORN`) | `sankhya.cadastro.read` | 600 s |
| `sankhya_grupo_empresarial_buscar` | `AykoBusinessGroupProfileSP.Get` | `codGrupoEmpresarial` **ou** `nome` | `nome` exige ≥ 3 caracteres | `sankhya.cadastro.read` | 600 s |
| `sankhya_contrato_consultar` | `AykoContractRegistrationSP.Get` | `numContrato` (obrigatório) | Itens, preços e ocorrências limitados (ex.: 50 itens, últimas 20 ocorrências); preços só com `sankhya.financeiro.read` | `sankhya.comercial.read` | 60 s |
| `sankhya_oportunidade_consultar` | `AykoOpportunityProfileSP.Get` | `idOpp` **ou** `sfOppId` | Inclui `itens` | `sankhya.comercial.read` | 60 s |
| `sankhya_vendedor_buscar` | `AykoSellerProfileSP.Get` | `codVend` **ou** `email` | Credenciais removidas (add-on + MCP) | `sankhya.comercial.read` | 300 s |

## Onda 2 — financeiro e integração

| Tool | Service | Entrada | Regras | Escopo | Cache |
|---|---|---|---|---|---|
| `sankhya_nota_consultar` | `AykoInvoiceProfileSP.Get` | `nunota` (obrigatório) | Itens limitados a 50 | `sankhya.financeiro.read` | 60 s |
| `sankhya_evento_integracao_consultar` | `AykoEventProfileSP.Get` | `eventId` (obrigatório) | Retorna status, mensagem e `history[]`; payload da fila **não** é retornado (pode conter PII) | `sankhya.integracao.read` | sem cache |

## Onda 3 — pessoas e acessos (sensível; exige RIPD aprovado)

| Tool | Service | Entrada | Regras | Escopo | Cache |
|---|---|---|---|---|---|
| `sankhya_funcionario_buscar` | `AykoEmployeeProfileSP.Get` | `codEmp + codFunc`, `codEmp + email` ou `cpf` | Só `codEmp` (lista a empresa inteira) **não** é aceito; CPF não combina com outros; CPF mascarado na saída | `sankhya.pessoas.read` | sem cache |
| `sankhya_hierarquia_consultar` | `AykoEmployeeHierarchySP.Get` | `email`, `emailLider`, `codEmp + codFunc`, `lider`, `regime` (combinados por AND) | `regime` sozinho não é aceito (lista ampla); `SALARIO` bloqueado em duas camadas | `sankhya.pessoas.read` | sem cache |
| `sankhya_lideranca_consultar` | `AykoLeadershipProfileSP.Get` | par `codEmp + codFunc` e/ou par `codEmpLider + codFuncLider` | Pares sempre completos | `sankhya.pessoas.read` | sem cache |
| `sankhya_vinculo_pj_consultar` | `AykoVinculoPJProfileSP.Get` | `codEmp + codVpj` | Só `codEmp` não é aceito | `sankhya.pessoas.read` | sem cache |
| `sankhya_usuario_buscar` | `AykoUserProfileSP.Get` | `codUsu` **ou** `nomeUsu` | Campos de senha/token/biometria removidos | `sankhya.acesso.read` | sem cache |
| `sankhya_relacionamento_usuario_consultar` | `AykoUserRelationshipSP.Get` | `codUsu` e/ou `codUsuRel` (+ `tipo` opcional) | `tipo` sozinho não é aceito | `sankhya.acesso.read` | sem cache |

> Regra geral: o add-on aceita alguns filtros "amplos" (só `codEmp`, sem filtro,
> `expand:["*"]`) que retornam domínios inteiros. **O MCP é mais restritivo que o
> add-on de propósito.** Listagens amplas só serão oferecidas quando o add-on tiver
> paginação ([09](09-requisitos-para-o-addon.md)).

## Tools compostas (Onda 2+)

Orquestram várias chamadas `Get` respeitando os mesmos escopos (cada sub-chamada é
autorizada individualmente):

| Tool | Composição | Observação |
|---|---|---|
| `sankhya_cliente_visao_geral` | parceiro + contatos (+ grupo empresarial) | Resumo para o segundo cérebro em 1 chamada; contratos/oportunidades entram quando o add-on aceitar filtro por `codParc` |
| `sankhya_contrato_resumo` | contrato + parceiro do contrato | Converte códigos em nomes, reduz *round-trips* do agente |

Composição só no servidor quando reduzir tokens e chamadas de forma mensurável; caso
contrário, deixar o agente encadear tools simples.

## Resources e prompts MCP

| Tipo | Nome / URI | Conteúdo |
|---|---|---|
| Resource | `sankhya://glossario` | Glossário: parceiro, `codParc`, `NUNOTA`, `TOP`, contrato, ocorrência… |
| Resource | `sankhya://campos/{tool}` | Significado dos campos devolvidos pela tool (gerado do catálogo) |
| Resource template | `sankhya://parceiro/{codParc}` | Mesmo conteúdo da tool, para clientes que anexam contexto por URI |
| Prompt | `visao_360_cliente` | Roteiro: identificar parceiro → contatos → contratos → oportunidades, citando fontes |
| Prompt | `diagnostico_evento_integracao` | Roteiro para explicar falha de um `eventId` à equipe |

## Formato de saída (exemplo)

```json
{
  "structuredContent": {
    "itens": [
      {
        "codParc": 1585,
        "nome": "Cliente Exemplo Ltda",
        "documento": "12.345.678/0001-90",
        "ativo": true,
        "contatos": [{ "codContato": 1, "nome": "Maria", "email": "m***@exemplo.com" }]
      }
    ],
    "total": 1,
    "truncado": false,
    "fonte": { "servico": "AykoPartnerProfileSP.Get", "consultadoEm": "2026-12-17T14:03:11Z" }
  },
  "content": [{ "type": "text", "text": "1 parceiro encontrado: Cliente Exemplo Ltda (codParc 1585), ativo, 1 contato." }],
  "_meta": { "classificacao": "confidencial", "cacheavelAte": "2026-12-17T14:05:11Z" }
}
```

## Erros

| Situação | Resultado MCP | Código |
|---|---|---|
| Entrada inválida (Zod) | `isError: true`, mensagem orientando a correção | `ENTRADA_INVALIDA` |
| Sem escopo | `isError: true` (ou 403 na camada HTTP) | `ACESSO_NEGADO` |
| Nenhum registro | **Não** é erro: `itens: []`, `total: 0` | — |
| Limite de taxa | `isError: true`, com `tenteNovamenteEm` | `LIMITE_EXCEDIDO` |
| Sankhya indisponível / breaker aberto | `isError: true` | `ERP_INDISPONIVEL` |
| `REQUISICAO_INVALIDA`/`REGRA_DE_NEGOCIO` do add-on | `isError: true`, mensagem sanitizada | `ERP_REJEITOU` |
| `NAO_AUTORIZADO` do add-on | Renovar sessão 1×; persistindo, `ERP_INDISPONIVEL` + alerta | — |

Mensagens de erro são escritas para o **modelo se corrigir** ("Informe codParc ou
documento, não ambos"), sem stack trace, SQL, nomes de tabela ou dados do ERP.

## Exemplo de política declarativa

Ver [`config/tool-policy.example.yaml`](../../config/tool-policy.example.yaml).
