-- Reverte 20261206000000_lp_connections.sql (aplicar depois de reverter
-- 20261206000002_lp_events.sql). Apaga todas as ligações e pedidos: os tokens
-- da Life Patterns deixam de existir (as Edge Functions lp-* devem ser
-- removidas antes). Não toca em mais nada.

drop function if exists public.lp_request_preview(text);
drop function if exists public.lp_request_decide(text, boolean, text[], text, integer, date);
drop function if exists public.lp_connections();
drop function if exists public.lp_connection_update(text, text[], text, date);
drop function if exists public.lp_connection_revoke(text);
drop function if exists public.lp_request_create(text, text, text[], text, text);
drop function if exists public.lp_request_claim(text, text);
drop function if exists public.lp_session(text, text);
drop function if exists public.lp_revoke_token(text);
drop function if exists public.lp_code_allowed(uuid);
drop function if exists public.lp_valid_scopes(text[]);
drop function if exists public.lp_grant_json(public.lp_connections);
drop function if exists public.lp_rate_hit(text, integer, integer);
drop function if exists public.lp_new_secret();
drop function if exists public.lp_new_public_id();
drop function if exists public.lp_code_hash(text);
drop function if exists public.lp_normalize_code(text);

drop table if exists public.lp_connection_requests;
drop trigger if exists lp_connections_tombstone on public.lp_connections;
drop table if exists public.lp_connections;
drop function if exists public.lp_connections_tombstone();
drop table if exists public.lp_code_attempts;
drop table if exists public.lp_rate_limits;
drop table if exists public.lp_revoked_tokens;
drop table if exists public.lp_pilot_users;
