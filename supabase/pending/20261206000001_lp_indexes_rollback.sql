-- Reverte 20261206000001_lp_indexes.sql. Só remove os dois índices novos.

drop index if exists public.activity_log_user_created;
drop index if exists public.playtime_sessions_user_started;
