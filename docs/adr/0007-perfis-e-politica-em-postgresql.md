# ADR-0007 — Perfis de acesso e política em PostgreSQL

**Status:** Aceita (2026-12-17)

## Contexto
O acesso a tools, campos e mascaramento deixa de ser só um arquivo no Git: será editado por uma UI.

## Decisão
- Armazenar em **PostgreSQL**: `users`, `user_groups`, `profiles`, `profile_tools`, `assignments`,
  `tokens`, `audit_log` (migrações SQL versionadas no repositório).
- **Fronteiras que ficam no código** e a UI nunca pode ultrapassar: allowlist de services `*.Get`,
  services negados (holerite), lista de bloqueio de chaves restritas, colunas disponíveis e
  máscaras permitidas por tool, tetos de registros/bytes, filtro obrigatório.
- Um perfil só pode **escolher entre** as colunas que a tool declara; valida na gravação e na carga.
- Resolução com vários perfis: **negado por padrão; união de ferramentas e campos; máscara e limites
  assumem o valor mais restritivo**.
- O servidor lê a política com cache curto (30 s) e recarrega sozinho; falha de leitura mantém a
  última política válida (nunca abre acesso por erro).
- Desenvolvimento e testes: PostgreSQL embarcado (PGlite); produção: `DATABASE_URL`.

## Consequências
- (+) Auditoria de mudanças com antes/depois; alteração sem deploy.
- (−) Nova dependência operacional (banco, backup, migrações). `config/tool-policy.example.yaml`
  vira apenas o formato de *seed* inicial.
