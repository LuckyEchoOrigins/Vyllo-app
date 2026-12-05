-- Vyllo × Life Patterns: índices para o feed lp-feed (ler por conta e por data).
--
-- Confirmado em produção (2026-12-05) que não existem. Só acrescentam índices:
-- nenhuma consulta existente muda de resultado. As tabelas são pequenas; um
-- CREATE INDEX normal bloqueia as escritas por instantes.
-- Reverter: 20261206000001_lp_indexes_rollback.sql

create index if not exists activity_log_user_created
  on public.activity_log (user_id, created_at);

create index if not exists playtime_sessions_user_started
  on public.playtime_sessions (user_id, started_at);
