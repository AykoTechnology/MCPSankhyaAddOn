# Execução dos testes em produção

Valida o MCP contra o **Sankhya de produção**, só leitura, na rede Ayko. É a mesma suíte do Quality,
com travas extras porque o ERP é real.

## O que muda em relação ao Quality
- Exige `--confirm-production` **e** `--codprod` com códigos de produto que você sabe que existem.
  Sem os dois, o runner recusa.
- Nunca executa a linha de base sem filtro (`Get` sem filtro, até 500 linhas). Só consulta os códigos
  informados.
- **Não grava respostas brutas** (`raw/`): as evidências trazem resultados, latências e nomes de
  colunas, sem dados de negócio.
- Carga menor: 4 chamadas sequenciais e 4 simultâneas (no Quality são 8 e 12).
- O cache é desligado e os limites por usuário são elevados **só no processo local do runner**, que
  sobe um MCP efêmero em loopback com token aleatório de uso único. Nenhum banco, perfil ou token de
  produção é tocado.
- Só chama services da allowlist `*.Get`. Não há como escrever no ERP por este caminho.

## Pré-requisitos
1. `.env.production` na raiz (git-ignorado), com `SANKHYA_BASE_URL` (**https**), `SANKHYA_USER`,
   `SANKHYA_PASSWORD` e `AYKO_API_KEY`. Use o **usuário técnico somente leitura**, e não o `SUP`.
   Os valores vêm do cofre; não os cole em chat, chamado ou evidência.
2. Janela combinada com o time do ERP e fora do pico. O teste é leve, mas é produção.
3. Dependências instaladas: `npm ci --ignore-scripts`.

## Execução
```bash
node scripts/e2e/run.mjs --target production --confirm-production --codprod 90,92,93,4450
```
Para cobrir as outras tools, acrescente códigos que existam em produção
(`--contract`, `--codparc`, `--service-code`, `--group`, `--opp`, `--vend`). Esses casos gravam só nomes
de colunas.

## Depois
1. Abra `evidence/production-<data>/report.md`: todos os casos devem passar. Um `FAIL` em
   `B01`/`T11` com código ausente é problema de dado, não do MCP.
2. O runner varre as evidências atrás de qualquer segredo do `.env.production` e aborta o pacote
   (código 3) se achar. Mesmo assim, confira antes de enviar o `.tar.gz`.
3. Registre data, janela, executor e resultado no chamado da mudança.

## O que **não** é testado aqui
O deploy de produção em si (Secrets do Kubernetes, WAF, rede privada, imagem assinada, Entra e PostgreSQL de
produção) é a Fase 2. Este roteiro valida o contrato com o ERP real. Para o serviço implantado, use
`config/.env.production.example` e o checklist de go-live em `docs/blueprint/03-seguranca.md`.
