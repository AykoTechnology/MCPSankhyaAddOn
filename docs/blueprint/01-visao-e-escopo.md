# 01 – Visão e escopo

## Objetivo

Permitir que o **segundo cérebro** da Ayko (assistente/agente de IA em desenvolvimento)
e outros clientes MCP autorizados **consultem dados do ERP Sankhya** — parceiros,
contatos, produtos, serviços, contratos, oportunidades, notas, vendedores, estrutura de
pessoas — de forma **segura, auditável, econômica e previsível**, usando os services
`Get` já publicados pelo add-on Ayko Connect.

O servidor MCP é uma **camada de adaptação para LLMs**: transforma endpoints REST-like
genéricos (envelope Sankhya, `DynamicVO` com colunas em maiúsculas, listas sem
paginação) em tools com nomes, descrições, entradas e saídas pensadas para o modelo
escolher a ferramenta certa e gastar poucos tokens.

## Personas e clientes

| Persona / cliente | Uso típico | Perfil de acesso |
|---|---|---|
| Segundo cérebro (agente) em nome de um colaborador | "Qual o status do contrato 1234 e quem é o contato financeiro?" | Escopos do colaborador autenticado |
| Comercial / CS | Visão do cliente, oportunidades, contratos | `commercial` |
| Financeiro / faturamento | Notas, contratos, preços | `finance` |
| RH / gestão | Funcionários, hierarquia, liderança, vínculos PJ | `people` (sensível) |
| Operação de integração | Situação de um evento da fila (`eventId`) | `integration-admin` |
| Desenvolvedor | MCP Inspector / Claude Code em ambiente Dev | Dev, dados não produtivos |

## Escopo (MVP → v1)

- Tools de consulta sobre os 16 services `Get` do Ayko Connect (ver
  [catálogo](04-catalogo-de-tools.md)), entregues em ondas por sensibilidade.
- Transporte **Streamable HTTP** (remoto, produção) e **stdio** (desenvolvimento local).
- Autenticação do usuário final por token pessoal emitido pelo MCP e ligado ao Entra ID, e autorização
  por perfil (ADR-0006/0007), em vez do OAuth 2.1 com JWT do desenho original.
- Sessão técnica Sankhya gerenciada pelo servidor (login, renovação, logout).
- Limites de volume, cache curto, circuit breaker, rate limit.
- Mascaramento de PII, *allowlist* de campos por tool, auditoria.
- *Resources* MCP para documentação de domínio (glossário, significado de campos) e
  *prompts* MCP para fluxos recorrentes (ex.: "visão 360 do cliente").

## Fora de escopo

- **Qualquer escrita** no Sankhya (`CreateEvent`, `UpdateEvent`, `DeleteEvent`,
  reprocessamento de fila). Se um dia for necessário, será outro servidor, outro
  processo de aprovação e outra credencial (ver [ADR-0003](../adr/0003-somente-leitura.md)).
- Acesso direto ao banco do Sankhya ou a services nativos (`/mge/service.sbr`) além do
  login.
- Armazenamento permanente de dados do ERP no servidor MCP (o segundo cérebro decide o
  que memoriza; ver [Segurança › Memória do segundo cérebro](03-seguranca.md#memória-do-segundo-cérebro)).
- Busca textual livre / semântica sobre o ERP (o add-on não oferece; ver
  [requisitos para o add-on](09-requisitos-para-o-addon.md)).

## Premissas e restrições herdadas do add-on

Levantadas no repositório `SankhyaAddOn` (README, AGENTS.md, `docs/connect/openapi.yaml`):

| Fato do add-on | Consequência no MCP |
|---|---|
| Todos os services usam `POST /aykoconnect/service.sbr?serviceName=<SP.Método>&outputType=json&mgeSession=<jsessionid>` com envelope `{"requestBody":{"request":{...}}}` | Um único cliente HTTP genérico, com *allowlist* de `serviceName` |
| Autenticação = sessão Sankhya (`MobileLoginSP.login`) **e** header `x-api-key` (`AYKO_API_KEY`) | Credencial técnica no cofre; sessão gerenciada pelo servidor |
| A mesma `x-api-key` libera **também as escritas** | Risco: a credencial do MCP é poderosa. Mitigações em [Segurança](03-seguranca.md) e pedido de chave somente leitura em [Requisitos](09-requisitos-para-o-addon.md) |
| `Get` sem filtro retorna **todo o domínio**, sem paginação | Filtro obrigatório em toda tool, teto de registros e de bytes |
| `expand: ["*"]` é aceito com filtro | Proibido no MCP; apenas relacionamentos em *allowlist* por tool |
| `responseBody.body` é sempre lista de `DynamicRecord` (colunas dinâmicas, maiúsculas) | Normalização e projeção de campos no MCP; `outputSchema` estável |
| HTTP 200 + `status: "1"` é sucesso técnico; erros vêm com `codigo`/`mensagem` | Mapeamento explícito de erros para resultados MCP (`isError`) |
| `AD_AYKO_CONFIG_FIELD` projeta campos e `AD_AYKO_CONFIG_RESTRICTED` bloqueia (ex.: `SALARIO`) | Defesa em profundidade: o MCP aplica sua própria *allowlist* mesmo assim |
| Credenciais de `TSIUSU`/`TGFVEN` são removidas pelo add-on | O MCP repete a remoção (nunca confiar em um único controle) |
| Consultas abrem sessão Jape síncrona no WildFly do ERP | Proteger o ERP: concorrência máxima, timeouts e circuit breaker |

## Critérios de sucesso

- 0 caminhos de escrita alcançáveis (verificado por teste automatizado e por revisão).
- ≥ 95% das perguntas do conjunto de avaliação respondidas com a tool correta na 1ª
  tentativa (ver [evals](07-qualidade-e-testes.md#evals-de-uso-por-llm)).
- p95 de latência da tool ≤ 2,5 s (Sankhya saudável) e nenhuma resposta > 25 kB por
  padrão.
- 100% das chamadas com trilha de auditoria correlacionável ao usuário.
- Nenhum dado classificado como **restrito** (credenciais, salário, documentos
  completos fora do perfil) retornado em testes de segurança.
