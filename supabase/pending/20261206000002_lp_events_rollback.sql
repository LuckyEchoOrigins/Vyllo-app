-- Reverte 20261206000002_lp_events.sql. Só remove as funções de leitura.

drop function if exists public.lp_events_raw(uuid, date, date, text, integer);
drop function if exists public.lp_safe_date(text);
