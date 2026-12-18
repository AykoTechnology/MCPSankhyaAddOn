# Runbook 1 — Sankhya fora do ar / circuit breaker aberto

**Sintoma:** as tools respondem `ERP_UNAVAILABLE`; o gauge `sankhya.circuit.state` fica em `2`
(aberto); `/readyz` passa a falhar quando o login técnico no ERP não se completa (ele não olha o
circuito, então use o gauge para saber se está aberto); alertas `SankhyaCircuitOpen` (circuito aberto por 2 min) e `SankhyaSlow` (p95 > 5 s por 10 min), em
`deploy/observability/alerts.yaml`.

**Como o servidor se protege sozinho:** 5 falhas consecutivas de infraestrutura abrem o circuito;
com ele aberto a resposta é imediata (sem empilhar chamadas no ERP) e, após
`SANKHYA_BREAKER_RESET_MS` (30 s), uma chamada de teste decide se fecha. Rejeições do add-on
(400/403/422) **não** abrem o circuito.

## Diagnóstico (nesta ordem)
1. **É o ERP ou o add-on?** Peça ao plantão do ERP para confirmar se o Sankhya e o add-on
   Ayko Connect respondem. Dentro da rede Ayko, `curl -sS -o /dev/null -w '%{http_code}'` na URL
   base do ERP (sem credenciais) mostra se há resposta.
2. **É a credencial?** Procure nos logs `login` falhando ou o código `NAO_AUTORIZADO`. Se for isso,
   siga o [runbook 2](02-rotacao-de-credenciais.md), pois reiniciar não resolve.
3. **É rede/TLS?** Erros de conexão ou certificado vindos do cluster para o ERP indicam rota de rede, `NetworkPolicy`
   (CIDR do ERP no overlay), firewall ou certificado expirado.
4. **É o próprio MCP?** `traces` com `sankhya.get` demorando indica ERP; spans curtos com
   `ERP_UNAVAILABLE` imediato indicam circuito aberto.

## Ação
- Se o ERP está fora: **não faça nada no MCP**. O circuito reabre sozinho quando o ERP voltar.
  Avise os consumidores (segundo cérebro) de que as consultas estão indisponíveis.
- Se o ERP voltou e o circuito demora a fechar: aguarde um ciclo de `SANKHYA_BREAKER_RESET_MS`.
  Reiniciar a instância zera o estado, mas só faça se passar de 5 min com o ERP saudável.
- **Nunca** aumente `SANKHYA_MAX_CONCURRENCY` nem os limites por usuário para "compensar": o
  objetivo é proteger o ERP.

## Encerramento
Confirme `sankhya.circuit.state = 0`, `/readyz` 200 e uma consulta real de produto. Registre a
duração e a causa.
