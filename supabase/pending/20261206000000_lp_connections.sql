-- Vyllo × Life Patterns (contrato vyllo.activity.v1, revisão 1.0): ligações.
--
-- A Life Patterns mostra um código; o utilizador aprova-o na app Vyllo com a
-- sessão normal dele; a Life Patterns recebe um token próprio (vlp_...), só de
-- leitura e só para as Edge Functions lp-connect e lp-feed. O token normal de
-- sessão da Vyllo nunca sai da Vyllo.
--
-- ADITIVO: tabelas e funções novas. Não toca em items, activity_log,
-- episode_watches, playtime_* nem profiles. Reverter: 20261206000000_lp_connections_rollback.sql
--
-- Piloto: só as contas em lp_pilot_users podem aprovar uma ligação (P1A:
-- só contas de teste do staging). Abrir a todos é uma migração própria.
--
-- As tabelas não têm políticas RLS: nem a app nem a Life Patterns lhes tocam.
-- A app usa as funções lp_request_* / lp_connection* (verificam auth.uid());
-- as Edge Functions usam a service role.

-- ── Tabelas ─────────────────────────────────────────────────────────────────

create table public.lp_connections (
  id               uuid primary key default gen_random_uuid(),
  -- 'cn_' + 22 caracteres base64url: o único id que a Life Patterns conhece.
  public_id        text not null unique,
  user_id          uuid not null references auth.users (id) on delete cascade,
  client           text not null default 'life_patterns' check (client = 'life_patterns'),
  -- sha256 (hex) do token vlp_. Fica mesmo depois de revogar, para responder
  -- connection_revoked em vez de invalid_token.
  token_hash       text not null unique,
  -- Segredo dos ids opacos (HMAC). Uma ligação nova tem outro: ids novos.
  ref_secret       bytea not null check (octet_length(ref_secret) = 32),
  scopes           text[] not null check (
                     cardinality(scopes) between 1 and 4
                     and scopes <@ array['games', 'films', 'episodes', 'books']),
  detail           text not null check (detail in ('titles', 'basic')),
  history_from     date not null,
  grant_revision   integer not null default 1 check (grant_revision >= 1),
  grant_updated_at timestamptz not null default now(),
  created_at       timestamptz not null default now(),
  last_used_at     timestamptz not null default now(),
  revoked_at       timestamptz,
  revoked_by       text check (revoked_by in ('user', 'client')),
  constraint lp_connections_revoked check ((revoked_at is null) = (revoked_by is null))
);
create index lp_connections_user on public.lp_connections (user_id) where revoked_at is null;

-- Pedidos de ligação (10 minutos). Só hashes: nem o código nem o device_code
-- ficam guardados.
create table public.lp_connection_requests (
  device_code_hash  text primary key,
  user_code_hash    text not null unique,
  req_scopes        text[] not null check (
                      cardinality(req_scopes) between 1 and 4
                      and req_scopes <@ array['games', 'films', 'episodes', 'books']),
  req_detail        text not null check (req_detail in ('titles', 'basic')),
  status            text not null default 'pending'
                      check (status in ('pending', 'approved', 'denied', 'consumed')),
  user_id           uuid references auth.users (id) on delete cascade,
  grant_scopes      text[],
  grant_detail      text,
  grant_history     date,
  connection_id     uuid references public.lp_connections (id) on delete cascade,
  ip_hash           text,
  created_at        timestamptz not null default now(),
  expires_at        timestamptz not null,
  last_poll_at      timestamptz
);
create index lp_connection_requests_expires on public.lp_connection_requests (expires_at);
create index lp_connection_requests_ip on public.lp_connection_requests (ip_hash, created_at);

-- Códigos errados escritos na app (5 em 15 minutos bloqueiam 15 minutos).
create table public.lp_code_attempts (
  user_id      uuid not null references auth.users (id) on delete cascade,
  attempted_at timestamptz not null default now()
);
create index lp_code_attempts_user on public.lp_code_attempts (user_id, attempted_at);

-- Contadores dos limites de pedidos, por chave e janela fixa.
create table public.lp_rate_limits (
  key          text not null,
  window_start timestamptz not null,
  count        integer not null default 0,
  primary key (key, window_start)
);

-- Tokens de ligações que já não existem (conta apagada): só o hash, para o
-- feed responder connection_revoked. Sem nenhum dado da conta.
create table public.lp_revoked_tokens (
  token_hash text primary key,
  revoked_at timestamptz not null default now()
);

-- Contas que podem aprovar ligações durante o piloto.
create table public.lp_pilot_users (
  user_id  uuid primary key references auth.users (id) on delete cascade,
  added_at timestamptz not null default now()
);

alter table public.lp_connections enable row level security;
alter table public.lp_connection_requests enable row level security;
alter table public.lp_code_attempts enable row level security;
alter table public.lp_rate_limits enable row level security;
alter table public.lp_revoked_tokens enable row level security;
alter table public.lp_pilot_users enable row level security;
revoke all on table public.lp_connections, public.lp_connection_requests, public.lp_code_attempts,
  public.lp_rate_limits, public.lp_revoked_tokens, public.lp_pilot_users from public, anon, authenticated;

-- Conta apagada: a ligação desaparece (cascade); o hash do token fica.
create function public.lp_connections_tombstone()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.lp_revoked_tokens (token_hash) values (old.token_hash)
  on conflict (token_hash) do nothing;
  return old;
end $$;

create trigger lp_connections_tombstone
  before delete on public.lp_connections
  for each row execute function public.lp_connections_tombstone();

-- ── Auxiliares internas ─────────────────────────────────────────────────────

-- 'k7qd m2xf' / 'K7QDM2XF' / 'K7QD-M2XF' → 'K7QDM2XF' (Crockford: O→0, I/L→1).
create function public.lp_normalize_code(p_code text)
returns text
language sql
immutable
set search_path = public
as $$
  select translate(upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g')), 'OIL', '011');
$$;

create function public.lp_code_hash(p_code text)
returns text
language sql
immutable
set search_path = public
as $$
  select encode(sha256(convert_to('lp-code:' || public.lp_normalize_code(p_code), 'UTF8')), 'hex');
$$;

-- 'cn_' + base64url de 16 bytes aleatórios.
create function public.lp_new_public_id()
returns text
language sql
volatile
set search_path = public
as $$
  select 'cn_' || translate(rtrim(encode(decode(replace(gen_random_uuid()::text, '-', ''), 'hex'), 'base64'), '='), '+/', '-_');
$$;

-- 32 bytes aleatórios (dois uuid v4: 244 bits de entropia).
create function public.lp_new_secret()
returns bytea
language sql
volatile
set search_path = public
as $$
  select decode(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'hex');
$$;

-- Conta um pedido na janela fixa [p_window] da chave. Devolve 0 se cabe, ou os
-- segundos até a janela acabar se passou de [p_max].
create function public.lp_rate_hit(p_key text, p_window_seconds integer, p_max integer)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_start timestamptz := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  v_count integer;
begin
  insert into public.lp_rate_limits as r (key, window_start, count)
  values (p_key, v_start, 1)
  on conflict (key, window_start) do update set count = r.count + 1
  returning r.count into v_count;
  if v_count <= p_max then
    return 0;
  end if;
  return greatest(1, ceil(extract(epoch from (v_start + make_interval(secs => p_window_seconds) - now())))::integer);
end $$;

create function public.lp_grant_json(c public.lp_connections)
returns jsonb
language sql
stable
set search_path = public
as $$
  select jsonb_build_object(
    'revision', c.grant_revision,
    'scopes', to_jsonb(array(
      select s from unnest(array['games', 'films', 'episodes', 'books']) s where s = any (c.scopes))),
    'detail', c.detail,
    'history_from', to_char(c.history_from, 'YYYY-MM-DD'),
    'updated_at', to_char(c.grant_updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'));
$$;

create function public.lp_valid_scopes(p_scopes text[])
returns boolean
language sql
immutable
set search_path = public
as $$
  select p_scopes is not null
     and cardinality(p_scopes) between 1 and 4
     and p_scopes <@ array['games', 'films', 'episodes', 'books']
     and cardinality(p_scopes) = (select count(distinct s) from unnest(p_scopes) s);
$$;

-- Bloqueio por códigos errados: true se a conta ainda pode tentar.
create function public.lp_code_allowed(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select count(*) < 5 from public.lp_code_attempts
   where user_id = p_user and attempted_at > now() - interval '15 minutes';
$$;

-- ── Para a app Vyllo (utilizador autenticado) ───────────────────────────────
-- Devolvem jsonb com "status" em vez de lançar exceções, para a tentativa
-- errada ficar registada.

create function public.lp_request_preview(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_req public.lp_connection_requests;
begin
  if v_user is null then
    return jsonb_build_object('status', 'not_authenticated');
  end if;
  if not exists (select 1 from public.lp_pilot_users where user_id = v_user) then
    return jsonb_build_object('status', 'not_available');
  end if;
  if not public.lp_code_allowed(v_user) then
    return jsonb_build_object('status', 'rate_limited');
  end if;
  select * into v_req from public.lp_connection_requests
   where user_code_hash = public.lp_code_hash(p_code) and status = 'pending' and expires_at > now();
  if not found then
    insert into public.lp_code_attempts (user_id) values (v_user);
    return jsonb_build_object('status', 'invalid_code');
  end if;
  return jsonb_build_object(
    'status', 'found',
    'client', 'life_patterns',
    'scopes', to_jsonb(v_req.req_scopes),
    'detail', v_req.req_detail,
    'requested_at', v_req.created_at,
    'expires_at', v_req.expires_at,
    'active_connections', (select count(*) from public.lp_connections
                            where user_id = v_user and revoked_at is null));
end $$;

-- Aprovar (com as categorias, o detalhe e o histórico escolhidos) ou recusar.
-- p_history_days: 0 (desde hoje), 30 ou 365. p_today: o dia local da app
-- (aceite se estiver a um dia do dia UTC; senão usa-se o dia UTC).
create function public.lp_request_decide(
  p_code text,
  p_approve boolean,
  p_scopes text[] default null,
  p_detail text default null,
  p_history_days integer default 0,
  p_today date default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_req public.lp_connection_requests;
  v_today date := (now() at time zone 'UTC')::date;
  v_scopes text[];
  v_detail text;
begin
  if v_user is null then
    return jsonb_build_object('status', 'not_authenticated');
  end if;
  if not exists (select 1 from public.lp_pilot_users where user_id = v_user) then
    return jsonb_build_object('status', 'not_available');
  end if;
  if not public.lp_code_allowed(v_user) then
    return jsonb_build_object('status', 'rate_limited');
  end if;
  -- FOR UPDATE: duas aprovações ao mesmo tempo → só a primeira encontra o
  -- pedido ainda 'pending'.
  select * into v_req from public.lp_connection_requests
   where user_code_hash = public.lp_code_hash(p_code) and status = 'pending' and expires_at > now()
   for update;
  if not found then
    insert into public.lp_code_attempts (user_id) values (v_user);
    return jsonb_build_object('status', 'invalid_code');
  end if;

  if not coalesce(p_approve, false) then
    update public.lp_connection_requests set status = 'denied', user_id = v_user
     where device_code_hash = v_req.device_code_hash;
    return jsonb_build_object('status', 'denied');
  end if;

  -- Só se pode tirar: categorias dentro das pedidas, detalhe igual ou basic.
  v_scopes := coalesce(p_scopes, v_req.req_scopes);
  v_detail := coalesce(p_detail, v_req.req_detail);
  if not public.lp_valid_scopes(v_scopes) or not (v_scopes <@ v_req.req_scopes)
     or v_detail not in ('titles', 'basic')
     or (v_req.req_detail = 'basic' and v_detail = 'titles')
     or coalesce(p_history_days, -1) not in (0, 30, 365) then
    return jsonb_build_object('status', 'invalid_grant');
  end if;
  if (select count(*) from public.lp_connections where user_id = v_user and revoked_at is null) >= 5 then
    return jsonb_build_object('status', 'too_many_connections');
  end if;
  if p_today is not null and abs(p_today - v_today) <= 1 then
    v_today := p_today;
  end if;

  update public.lp_connection_requests
     set status = 'approved', user_id = v_user, grant_scopes = v_scopes,
         grant_detail = v_detail, grant_history = v_today - p_history_days
   where device_code_hash = v_req.device_code_hash;
  return jsonb_build_object('status', 'approved');
end $$;

create function public.lp_connections()
returns table (
  public_id text,
  scopes text[],
  detail text,
  history_from date,
  grant_revision integer,
  created_at timestamptz,
  last_used_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select c.public_id, c.scopes, c.detail, c.history_from, c.grant_revision, c.created_at, c.last_used_at
    from public.lp_connections c
   where c.user_id = auth.uid() and c.revoked_at is null
   order by c.created_at;
$$;

-- Mudar o que a Life Patterns pode ler. null = sem mudança. Cada mudança real
-- sobe grant_revision em 1 (a Life Patterns purga a cache ao ver a mudança).
create function public.lp_connection_update(
  p_public_id text,
  p_scopes text[] default null,
  p_detail text default null,
  p_history_from date default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_conn public.lp_connections;
  v_scopes text[];
  v_detail text;
  v_history date;
begin
  if auth.uid() is null then
    return jsonb_build_object('status', 'not_authenticated');
  end if;
  select * into v_conn from public.lp_connections
   where public_id = p_public_id and user_id = auth.uid() and revoked_at is null
   for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  v_scopes := coalesce(p_scopes, v_conn.scopes);
  v_detail := coalesce(p_detail, v_conn.detail);
  v_history := coalesce(p_history_from, v_conn.history_from);
  if not public.lp_valid_scopes(v_scopes) or v_detail not in ('titles', 'basic')
     or v_history > (now() at time zone 'UTC')::date + 1
     or v_history < (now() at time zone 'UTC')::date - 3650 then
    return jsonb_build_object('status', 'invalid_grant');
  end if;
  if (select array_agg(s order by s) from unnest(v_scopes) s)
       is not distinct from (select array_agg(s order by s) from unnest(v_conn.scopes) s)
     and v_detail = v_conn.detail and v_history = v_conn.history_from then
    return jsonb_build_object('status', 'unchanged', 'revision', v_conn.grant_revision);
  end if;
  update public.lp_connections
     set scopes = v_scopes, detail = v_detail, history_from = v_history,
         grant_revision = grant_revision + 1, grant_updated_at = now()
   where id = v_conn.id
  returning * into v_conn;
  return jsonb_build_object('status', 'updated', 'revision', v_conn.grant_revision);
end $$;

-- Desligar na Vyllo: a partir daqui qualquer chamada dá connection_revoked.
create function public.lp_connection_revoke(p_public_id text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.lp_connections
     set revoked_at = now(), revoked_by = 'user'
   where public_id = p_public_id and user_id = auth.uid() and revoked_at is null;
  return found;
end $$;

-- ── Para as Edge Functions (service role) ───────────────────────────────────

-- Novo pedido. Limites: 10 por hora por IP e 1000 pendentes no total.
create function public.lp_request_create(
  p_device_code_hash text,
  p_user_code_hash text,
  p_scopes text[],
  p_detail text,
  p_ip_hash text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_retry integer;
begin
  -- Limpeza de passagem.
  delete from public.lp_connection_requests where expires_at < now() - interval '1 day';
  delete from public.lp_rate_limits where window_start < now() - interval '1 day';
  delete from public.lp_code_attempts where attempted_at < now() - interval '1 day';

  v_retry := public.lp_rate_hit('start:' || coalesce(p_ip_hash, '-'), 3600, 10);
  if v_retry > 0 then
    return jsonb_build_object('status', 'rate_limited', 'retry_after', v_retry);
  end if;
  if (select count(*) from public.lp_connection_requests
       where status = 'pending' and expires_at > now()) >= 1000 then
    return jsonb_build_object('status', 'rate_limited', 'retry_after', 60);
  end if;
  if not public.lp_valid_scopes(p_scopes) or p_detail not in ('titles', 'basic') then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  begin
    insert into public.lp_connection_requests
      (device_code_hash, user_code_hash, req_scopes, req_detail, ip_hash, expires_at)
    values (p_device_code_hash, p_user_code_hash, p_scopes, p_detail, p_ip_hash, now() + interval '600 seconds');
  exception when unique_violation then
    return jsonb_build_object('status', 'collision');
  end;
  return jsonb_build_object('status', 'created');
end $$;

-- A Life Patterns pergunta pela decisão. Aprovado: cria a ligação com o hash
-- do token novo e entrega-a uma única vez (o pedido passa a 'consumed').
create function public.lp_request_claim(p_device_code_hash text, p_token_hash text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_req public.lp_connection_requests;
  v_conn public.lp_connections;
  v_last timestamptz;
begin
  select * into v_req from public.lp_connection_requests
   where device_code_hash = p_device_code_hash
   for update;
  if not found or v_req.status = 'consumed' then
    return jsonb_build_object('status', 'expired_token');
  end if;
  -- Pendente ou aprovado mas não levantado nos 10 minutos: expirou.
  if v_req.status in ('pending', 'approved') and v_req.expires_at <= now() then
    return jsonb_build_object('status', 'expired_token');
  end if;
  v_last := v_req.last_poll_at;
  update public.lp_connection_requests set last_poll_at = now()
   where device_code_hash = p_device_code_hash;
  if v_last is not null and v_last > now() - interval '5 seconds' then
    return jsonb_build_object('status', 'slow_down');
  end if;
  if v_req.status = 'denied' then
    return jsonb_build_object('status', 'access_denied');
  end if;
  if v_req.status = 'pending' then
    return jsonb_build_object('status', 'authorization_pending');
  end if;
  -- Aprovado entretanto: o limite de 5 ligações ativas volta a contar aqui.
  if (select count(*) from public.lp_connections
       where user_id = v_req.user_id and revoked_at is null) >= 5 then
    update public.lp_connection_requests set status = 'denied'
     where device_code_hash = p_device_code_hash;
    return jsonb_build_object('status', 'access_denied');
  end if;

  insert into public.lp_connections
    (public_id, user_id, token_hash, ref_secret, scopes, detail, history_from)
  values (public.lp_new_public_id(), v_req.user_id, p_token_hash, public.lp_new_secret(),
          v_req.grant_scopes, v_req.grant_detail, v_req.grant_history)
  returning * into v_conn;
  update public.lp_connection_requests set status = 'consumed', connection_id = v_conn.id
   where device_code_hash = p_device_code_hash;

  return jsonb_build_object(
    'status', 'approved',
    'connection_id', v_conn.public_id,
    'grant', public.lp_grant_json(v_conn));
end $$;

-- Autentica um pedido ao feed pelo hash do token e aplica os limites do
-- endpoint ('events' | 'connection'). Renova last_used_at no máximo de hora a hora.
create function public.lp_session(p_token_hash text, p_endpoint text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_conn public.lp_connections;
  v_retry integer := 0;
begin
  select * into v_conn from public.lp_connections where token_hash = p_token_hash;
  if not found then
    if exists (select 1 from public.lp_revoked_tokens where token_hash = p_token_hash) then
      return jsonb_build_object('status', 'connection_revoked');
    end if;
    return jsonb_build_object('status', 'invalid_token');
  end if;
  if v_conn.revoked_at is not null then
    return jsonb_build_object('status', 'connection_revoked');
  end if;
  if v_conn.last_used_at < now() - interval '180 days' then
    return jsonb_build_object('status', 'connection_expired');
  end if;

  if p_endpoint = 'events' then
    v_retry := greatest(public.lp_rate_hit('events:h:' || v_conn.id, 3600, 120),
                        public.lp_rate_hit('events:m:' || v_conn.id, 60, 30));
  elsif p_endpoint = 'connection' then
    v_retry := public.lp_rate_hit('connection:h:' || v_conn.id, 3600, 120);
  else
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if v_retry > 0 then
    return jsonb_build_object('status', 'rate_limited', 'retry_after', v_retry);
  end if;

  if v_conn.last_used_at < now() - interval '1 hour' then
    update public.lp_connections set last_used_at = now() where id = v_conn.id
    returning * into v_conn;
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'connection', v_conn.id,
    'connection_id', v_conn.public_id,
    'ref_secret', encode(v_conn.ref_secret, 'hex'),
    'created_at', to_char(v_conn.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'last_used_at', to_char(v_conn.last_used_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'expires_if_unused_at', to_char((v_conn.last_used_at + interval '180 days') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'grant', public.lp_grant_json(v_conn));
end $$;

-- A Life Patterns desliga. Idempotente e sem resposta: um token desconhecido
-- ou já revogado não muda nada.
create function public.lp_revoke_token(p_token_hash text)
returns void
language sql
security definer
set search_path = public
as $$
  update public.lp_connections
     set revoked_at = now(), revoked_by = 'client'
   where token_hash = p_token_hash and revoked_at is null;
$$;

-- ── Permissões ──────────────────────────────────────────────────────────────
-- O Supabase dá EXECUTE a anon e authenticated por defeito: fechar tudo e abrir
-- só o que a app usa.
revoke all on function public.lp_connections_tombstone() from public, anon, authenticated;
revoke all on function public.lp_normalize_code(text) from public, anon, authenticated;
revoke all on function public.lp_code_hash(text) from public, anon, authenticated;
revoke all on function public.lp_new_public_id() from public, anon, authenticated;
revoke all on function public.lp_new_secret() from public, anon, authenticated;
revoke all on function public.lp_rate_hit(text, integer, integer) from public, anon, authenticated;
revoke all on function public.lp_grant_json(public.lp_connections) from public, anon, authenticated;
revoke all on function public.lp_valid_scopes(text[]) from public, anon, authenticated;
revoke all on function public.lp_code_allowed(uuid) from public, anon, authenticated;
revoke all on function public.lp_request_create(text, text, text[], text, text) from public, anon, authenticated;
revoke all on function public.lp_request_claim(text, text) from public, anon, authenticated;
revoke all on function public.lp_session(text, text) from public, anon, authenticated;
revoke all on function public.lp_revoke_token(text) from public, anon, authenticated;

revoke all on function public.lp_request_preview(text) from public, anon;
revoke all on function public.lp_request_decide(text, boolean, text[], text, integer, date) from public, anon;
revoke all on function public.lp_connections() from public, anon;
revoke all on function public.lp_connection_update(text, text[], text, date) from public, anon;
revoke all on function public.lp_connection_revoke(text) from public, anon;
grant execute on function public.lp_request_preview(text) to authenticated;
grant execute on function public.lp_request_decide(text, boolean, text[], text, integer, date) to authenticated;
grant execute on function public.lp_connections() to authenticated;
grant execute on function public.lp_connection_update(text, text[], text, date) to authenticated;
grant execute on function public.lp_connection_revoke(text) to authenticated;
