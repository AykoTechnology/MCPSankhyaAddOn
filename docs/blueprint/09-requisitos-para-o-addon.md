# 09 – Requisitos para o add-on (SankhyaAddOn)

Mudanças recomendadas no projeto paralelo para que o MCP seja seguro e útil. Cada item
indica prioridade e o que o MCP faz enquanto ele não existir.

## Segurança (prioridade alta)

| # | Requisito | Motivo | Contorno no MCP até lá |
|---|---|---|---|
| A1 | **Chave de API dedicada e somente leitura** (ex.: parâmetro `AYKO_API_KEY_READ`, aceita apenas em métodos `Get`) | Hoje uma única `AYKO_API_KEY` autoriza leituras **e** escritas; o MCP não deveria possuir poder de escrita | Allowlist de `serviceName` + usuário técnico sem permissões de escrita |
| A2 | **Comparação em tempo constante** da chave em `ApiKeyValidationService` (`MessageDigest.isEqual`) | `String.equals` permite ataque de *timing* | — |
| A3 | Suporte a **múltiplas chaves com identificação** (ex.: `client=mcp`) e rotação sem *downtime* | Rotacionar sem quebrar integrações; auditar a origem | Janela de rotação coordenada |
| A4 | Autorização por **usuário Sankhya** nas consultas (respeitar permissões do usuário da sessão) | Restringir o que o usuário técnico do MCP enxerga | Projeção de campos no MCP |
| A5 | HTTPS obrigatório e documentação sem exemplos `http://` para ambientes remotos | Evitar credenciais em claro | MCP recusa `http://` fora do dev local |

## Proteção de volume (prioridade alta)

| # | Requisito | Motivo | Contorno |
|---|---|---|---|
| B1 | **Paginação** em todos os `Get` (`limit`, `cursor`/`offset`, teto no servidor) | `Get` sem filtro lista o domínio inteiro | MCP exige filtro e corta resultados (mas o ERP já carregou tudo) |
| B2 | **Limite de filhos** (`items`, `occurrences`, `contacts`) e de `expand` | Respostas grandes em contratos e parceiros | Truncamento pós-resposta |
| B3 | Opção de desabilitar listagem sem filtro por chave/cliente | Defesa em profundidade | Validação no MCP |
| B4 | Projeção de campos **no SELECT** (hoje `AD_AYKO_CONFIG_FIELD` só altera o JSON) | Reduzir carga no banco | — |

## Utilidade para o segundo cérebro (prioridade média)

| # | Requisito | Habilita |
|---|---|---|
| C1 | Busca de parceiro por **nome/razão social parcial** (com mínimo de caracteres e paginação) | "Quem é o cliente Acme?" |
| C2 | Contratos por **`codParc`** e por situação | Visão 360, "contratos ativos do cliente" |
| C3 | Oportunidades por **`codParc`**, vendedor e estágio | Pipeline comercial por cliente |
| C4 | Notas por **`codParc` + período** | "Notas do cliente neste mês" |
| C5 | Campo `updatedSince` (data de alteração) nos `Get` | Sincronização incremental futura do segundo cérebro |
| C6 | Cabeçalho/campo de **versão do contrato** da API | Detecção de incompatibilidade no `readyz` |
| C7 | Propagação de `traceparent` para logs do add-on | Correlação ponta a ponta |

## Processo

- Abrir os itens como *issues* no `SankhyaAddOn`, referenciando este documento.
- A1, A2 e B1 são pré-requisitos recomendados para a Fase 2 (produção).
- O `openapi.yaml` do add-on é o contrato: o MCP fixa a versão usada nos testes de
  contrato e só sobe a versão após verde em Dev.

## Encoding (prioridade média) — achado em teste real

| # | Requisito | Motivo | Contorno |
|---|---|---|---|
| C8 | Responder em **UTF-8** com `charset=utf-8` declarado | Caracteres fora de ISO-8859-1 (ex.: travessão `–`) chegam como `?` e não são recuperáveis | O MCP decodifica por charset declarado ou Windows-1252, mas não recupera o dado perdido |
| C9 | Documentar e, se possível, tornar configurável o **teto de 500 linhas** do `Get` sem filtro | Listagem cortada por `CODPROD`; consumidores não percebem o corte | O MCP nunca lista sem filtro |
