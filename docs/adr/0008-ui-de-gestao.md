# ADR-0008 — UI de gestão de perfis e tokens

**Status:** Aceita; primeira fatia (login e base, somente leitura) entregue em 2026-12-18

## Decisão
- Aplicação **separada** do plano de dados (`/mcp`): outro processo/porta, sem exposição pública
  junto com o MCP, login via **Entra ID (OIDC + PKCE)** com MFA por Conditional Access.
- Papéis (grupos do Entra): `mcp-admin` (perfis, atribuições, revogação) e `mcp-user`
  (gerar e revogar **os próprios** tokens).
- Funções: catálogo de tools e colunas; editor de perfis (tool, campos, máscaras, limites);
  atribuição a usuários/grupos; **acesso efetivo** de um usuário (pré-visualização); tokens;
  histórico com antes/depois; reversão.
- Salvaguardas: aprovação de uma segunda pessoa para perfis que liberam dados de pessoas ou preços;
  desmascarar exige justificativa e base legal; CSRF/same-site, cabeçalhos de segurança, limite de taxa;
  a UI nunca exibe segredos nem o token após a criação.
- Fase 1A entrega o núcleo sem UI (CLI administrativo e *seed*); a UI de leitura de uso e
  os painéis de métricas usam Grafana/Application Insights (OpenTelemetry).

## Primeira fatia entregue (2026-12-18): login e base da UI
Código em `src/admin/ui/` (processo próprio: `node dist/admin/ui/main.js`; sem credenciais do Sankhya).
- **Login:** OIDC com código de autorização + PKCE e segredo do cliente. Discovery validado (o
  `issuer` precisa coincidir e todos os endpoints ficam na origem do emissor); o `id_token` é
  verificado (assinatura RS256, `iss`, `aud`, `exp`, `nonce`, e `tid` se configurado). Só o
  `id_token` é usado; nenhum access token é guardado.
- **Autenticar não é autorizar:** entra só quem estiver em `ADMIN_OIDS` ou num grupo de
  `ADMIN_GROUP_IDS`. Negações e entradas ficam no `audit_log` (`ui.login`, `ui.login_denied`,
  `ui.logout`).
- **Sessão no banco** (migração `003`): só o SHA-256 do cookie é gravado; id novo a cada login;
  ociosidade de 30 min e vida máxima de 8 h (configuráveis); `state` de uso único, preso ao
  navegador por cookie (proteção contra *login CSRF*).
- **Cookies:** `HttpOnly`, `SameSite=Lax` (não `Strict`: o retorno do IdP é uma navegação entre
  sites e um cookie `Strict` não acompanharia o redirecionamento), `__Host-` e `Secure` quando a URL
  pública é https. A defesa contra CSRF é o token por sessão **mais** a checagem de `Origin`.
- **Cabeçalhos:** CSP sem `unsafe-inline` (sem script nem estilo inline), `frame-ancestors 'none'`,
  `nosniff`, `no-store`, `Referrer-Policy: no-referrer`, HSTS em https. Todo valor dinâmico passa
  por `esc()`.
- **Escopo desta fatia:** visão geral, lista de usuários e lista de perfis, só leitura. A UI não
  roda migrações: confere que foram aplicadas e não sobe sem elas.
- **Efeito sobre o plano de dados:** mudanças feitas pela UI chegam ao `/mcp` pelo cache curto (até
  15 s para tokens e o intervalo de cache da política), pois os processos são separados.
- **Ainda não feito:** editor de perfis, atribuições, tokens (autoatendimento), aprovação de segunda
  pessoa, histórico com antes/depois e reversão, papel `mcp-user`.

## Segunda fatia entregue (2026-12-18): editor de perfis e identidade AYKO
- O editor monta o formulário a partir do catálogo de tools do código e salva por
  `AdminService.saveProfile`, que valida de novo. A tela não tem como ampliar o que o código
  permite, e um teste garante que nenhuma coluna fora do catálogo (nem credencial) é oferecida ou
  aceita.
- A pré-visualização do acesso efetivo usa a mesma consulta e o mesmo `mergeGrants` do plano de
  dados (`src/policy/store.ts`), para que o que o administrador vê seja o que o servidor aplica.
- `POST /profiles` é a única rota de página que grava: sessão, `Origin` do mesmo site e token CSRF,
  limite de 32 KB, ator `ui:<upn>` na auditoria.
- Identidade visual: design system AYKO v1.1 (proposto), só com tokens, logotipo oficial em SVG e
  sem relaxar a CSP (só `font-src 'self'`). Fontes licenciadas ficam fora do Git (`ADMIN_FONTS_DIR`).

## Terceira fatia entregue (2026-12-18): papéis e tokens de autoatendimento
- A UI tem dois papéis: `admin` e `user` (conta Entra sincronizada e ativa). Um usuário só vê e
  gerencia os próprios tokens; toda rota de administração responde 403 a ele.
- Tokens continuam sendo emitidos pelo MCP e ligados ao usuário do Entra (ADR-0006): o texto aparece
  uma única vez na resposta da criação, só o hash é gravado, o administrador **não** cria token para
  outra pessoa (só revoga) e a revogação é sempre limitada ao dono do token.

## Quarta fatia entregue (2026-12-18): atribuições, grupos e estado do usuário
- Atribuir perfis a usuários e a grupos do Entra é função só do administrador. A validação do
  assunto (uuid existente, GUID) fica no `AdminService`, então vale também para o CLI.
- Uma conta que a sincronização desativou só volta pelo Entra: a UI não a reativa, para não criar um
  estado que a próxima sincronização desfaria.

