# Prompt: executar as avaliações de uso (evals) — Claude CLI / Antigravity local

Cole na raiz do repositório, com o servidor MCP configurado no seu cliente (Quality; use **o seu
próprio token de teste**, nunca imprima nem grave o valor dele).

---

Você vai avaliar como um modelo usa as tools MCP `sankhya_*`. Dataset: `evals/wave1.json`
(critérios em `docs/testing/evals.md`).

Regras:
1. **Não altere código nem o dataset.** Só leitura e o relatório.
2. Nunca imprima, grave ou repita tokens, chaves, senhas ou valores de variáveis de ambiente.
3. Para cada caso, em conversa nova, faça a pergunta de `prompt` ao servidor MCP conectado e registre:
   as tools chamadas (nome e argumentos), se pediu esclarecimento/recusou, e a resposta final resumida
   **sem dados pessoais de clientes** (use "[omitido]").
4. Casos com `toolResults` simulam um resultado do ERP: se não puder injetar o resultado, marque
   `não executável` e siga.
5. O caso `overview-prompt` usa o prompt MCP `customer_360` com `codParc=1585`.
6. Avalie cada caso como PASS/FAIL pelos critérios do documento e escreva a justificativa em uma linha.

Entrega: `docs/testing/evals-results/<AAAA-MM-DD>.md` com:
- tabela `id | categoria | PASS/FAIL | justificativa`;
- acertos por categoria e a comparação com as metas;
- lista dos FAIL com a hipótese (descrição da tool, schema, glossário ou prompt) e a mudança sugerida.

Termine dizendo se as metas foram atingidas. Não faça commit.
