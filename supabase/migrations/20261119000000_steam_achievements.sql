-- Achievement Tracker, fase 2A: conta Steam verificada (OpenID), catalogo
-- global de conquistas e conquistas por conta. SO STAGING ate aprovacao: fica
-- em supabase/pending para um "db push" nunca o levar para producao.
--
-- Modelo (ver docs/achievement_tracker_phase2a.md no repositorio Flutter):
--   global (sem dados pessoais)  steam_apps, steam_achievements
--   pessoal (do utilizador)      steam_links, steam_user_games,
--                                steam_user_achievements
--   operacional                  steam_api_budget
--
-- Regras:
--   - So uma conta verificada por OpenID (steam_links) recebe conquistas
--     pessoais. profiles.steam_id (antigo, nao verificado) fica como esta e
--     continua a servir as horas (steam-cron), que esta fase nao muda.
--   - Os clientes so leem. Tudo o que escreve e security definer e so a chave
--     de servico (Edge Functions) o pode chamar.
--   - unlocked_at e o unlocktime da Steam ou null (desconhecida). Nunca a data
--     da importacao: essa e first_seen_at.
--   - Os textos sao por lingua (jsonb por chave); gravar uma lingua nunca mexe
--     nas outras.
--   - Desligar a conta (apagar steam_links) apaga, em cascata, so os dados
--     pessoais; o catalogo global fica.
--   - Nada aqui toca em items, activity_log, estatisticas, Heatmap, Timeline,
--     sequencias ou Wrapped.

-- ── Global: jogos e catalogo ────────────────────────────────────────────────
create table public.steam_apps (
  app_id          integer primary key check (app_id > 0),
  name            text,
  -- ok: tem conquistas; none: a Steam diz que nao tem (revista mais tarde);
  -- unavailable: a Steam nao respondeu com dados (jogo retirado, etc.).
  status          text not null default 'ok'
                  check (status in ('ok', 'none', 'unavailable')),
  -- Quando foi lido o esquema em cada lingua: {"english": "2026-...", ...}.
  schema_at       jsonb not null default '{}'::jsonb,
  percent_at      timestamptz,
  checked_at      timestamptz not null default now()
);

create table public.steam_achievements (
  app_id          integer not null references public.steam_apps (app_id) on delete cascade,
  api_name        text not null check (char_length(api_name) between 1 and 200),
  hidden          boolean not null default false,
  icon            text,
  icon_gray       text,
  -- {"english": {"name": "...", "description": "..."}, "portuguese": {...}}
  texts           jsonb not null default '{}'::jsonb,
  global_percent  numeric(5, 2) check (global_percent between 0 and 100),
  -- Deixou de vir no esquema (retirada pelo jogo): fica, sem contar no total.
  removed_at      timestamptz,
  primary key (app_id, api_name)
);

-- ── Pessoal: a conta Steam verificada ───────────────────────────────────────
create table public.steam_links (
  user_id               uuid primary key references auth.users (id) on delete cascade,
  steam_id              text not null unique check (steam_id ~ '^7656119[0-9]{10}$'),
  verified_at           timestamptz not null default now(),
  verified_by           text not null default 'openid' check (verified_by in ('openid')),
  -- Sincronizacao automatica (Premium): consentimento explicito, com versao
  -- do texto aceite. Null = so a pedido.
  auto_sync_consent_at  timestamptz,
  auto_sync_consent_v   integer,
  -- Limites por utilizador (chamadas a Steam), atualizados atomicamente.
  hour_start            timestamptz not null default now(),
  hour_calls            integer not null default 0,
  day_start             date not null default current_date,
  day_calls             integer not null default 0,
  unique (user_id, steam_id)
);

create table public.steam_user_games (
  user_id         uuid not null,
  steam_id        text not null,
  app_id          integer not null check (app_id > 0),
  -- pending: por importar; ok; private: perfil/detalhes privados;
  -- none: sem conquistas; error: falhou (com recuo).
  status          text not null default 'pending'
                  check (status in ('pending', 'ok', 'private', 'none', 'error')),
  unlocked        integer not null default 0,
  total           integer not null default 0,
  -- Horas do item quando foi sincronizado: se o steam-cron as mudar, houve
  -- atividade e o jogo volta a ser visto (Premium com consentimento).
  hours_seen      numeric,
  checked_at      timestamptz,
  next_check_at   timestamptz not null default now(),
  failures        integer not null default 0,
  primary key (user_id, app_id),
  foreign key (user_id, steam_id) references public.steam_links (user_id, steam_id) on delete cascade
);
create index steam_user_games_due on public.steam_user_games (next_check_at);

create table public.steam_user_achievements (
  user_id         uuid not null,
  steam_id        text not null,
  app_id          integer not null,
  api_name        text not null,
  -- unlocktime da Steam; null = desconhecida (nunca a data da importacao).
  unlocked_at     timestamptz,
  -- Quando a Vyllo a viu desbloqueada pela primeira vez (so diagnostico).
  first_seen_at   timestamptz not null default now(),
  -- A Steam deixou de a dar como desbloqueada (estatisticas repostas): sai
  -- das contagens; a limpeza apaga-a passados 30 dias.
  relocked_at     timestamptz,
  primary key (user_id, app_id, api_name),
  foreign key (user_id, steam_id) references public.steam_links (user_id, steam_id) on delete cascade,
  foreign key (app_id, api_name) references public.steam_achievements (app_id, api_name) on delete cascade
);
create index steam_user_achievements_recent
  on public.steam_user_achievements (user_id, unlocked_at desc nulls last)
  where relocked_at is null;

-- ── Operacional: orcamento diario de chamadas a Steam ───────────────────────
create table public.steam_api_budget (
  day           date primary key,
  calls         integer not null default 0,
  -- 429 da Steam: pausa global ate esta hora.
  paused_until  timestamptz
);

-- Limites por utilizador da funcao antiga "steam" (contas com ou sem
-- verificacao): uma linha por utilizador e balde (ex. legacy_player).
create table public.steam_rate_limits (
  user_id       uuid not null references auth.users (id) on delete cascade,
  bucket        text not null check (char_length(bucket) between 1 and 40),
  hour_start    timestamptz not null default now(),
  hour_calls    integer not null default 0,
  day_start     date not null default current_date,
  day_calls     integer not null default 0,
  primary key (user_id, bucket)
);

-- ── RLS ─────────────────────────────────────────────────────────────────────
alter table public.steam_apps enable row level security;
alter table public.steam_achievements enable row level security;
alter table public.steam_links enable row level security;
alter table public.steam_user_games enable row level security;
alter table public.steam_user_achievements enable row level security;
alter table public.steam_api_budget enable row level security;
alter table public.steam_rate_limits enable row level security;

-- Catalogo: dados publicos de jogos, so leitura para quem tem sessao.
create policy "Catalogo Steam: leitura" on public.steam_apps
  for select to authenticated using (true);
create policy "Conquistas Steam: leitura" on public.steam_achievements
  for select to authenticated using (true);
-- Pessoal: cada um so le o seu.
create policy "Conta Steam: a propria" on public.steam_links
  for select to authenticated using (user_id = (select auth.uid()));
create policy "Jogos Steam: os proprios" on public.steam_user_games
  for select to authenticated using (user_id = (select auth.uid()));
create policy "Conquistas: as proprias" on public.steam_user_achievements
  for select to authenticated using (user_id = (select auth.uid()));
-- steam_api_budget: sem politicas (so o servico).

revoke all on public.steam_apps, public.steam_achievements, public.steam_links,
  public.steam_user_games, public.steam_user_achievements, public.steam_api_budget,
  public.steam_rate_limits
  from anon, authenticated;
grant select on public.steam_apps, public.steam_achievements, public.steam_links,
  public.steam_user_games, public.steam_user_achievements to authenticated;

-- ── Escrita (so servico) ────────────────────────────────────────────────────

-- Liga a conta verificada pelo OpenID. Outra conta Vyllo com o mesmo SteamID:
-- recusa (os dados de duas pessoas nunca se juntam). Outra conta Steam neste
-- utilizador: apaga a anterior e os seus dados (cascata) antes de ligar.
create function public.steam_link_verified(p_user uuid, p_steam_id text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_current text;
begin
  if p_steam_id !~ '^7656119[0-9]{10}$' then
    raise exception 'invalid_steam_id' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('steam_link:' || p_steam_id));
  if exists (select 1 from steam_links where steam_id = p_steam_id and user_id <> p_user) then
    return 'in_use';
  end if;
  select steam_id into v_current from steam_links where user_id = p_user for update;
  if v_current = p_steam_id then
    update steam_links set verified_at = now() where user_id = p_user;
    return 'same';
  end if;
  if v_current is not null then
    delete from steam_links where user_id = p_user;
  end if;
  insert into steam_links (user_id, steam_id) values (p_user, p_steam_id);
  return case when v_current is null then 'linked' else 'replaced' end;
end $$;

-- Desliga: apaga a conta e, em cascata, os jogos e as conquistas pessoais.
create function public.steam_unlink(p_user uuid)
returns boolean
language sql
security definer
set search_path = public
as $$
  with d as (delete from steam_links where user_id = p_user returning 1)
  select exists (select 1 from d);
$$;

-- Consentimento para a sincronizacao automatica (v = versao do texto).
create function public.steam_set_consent(p_user uuid, p_consent boolean, p_version integer)
returns boolean
language sql
security definer
set search_path = public
as $$
  with u as (
    update steam_links
       set auto_sync_consent_at = case when p_consent then now() end,
           auto_sync_consent_v = case when p_consent then p_version end
     where user_id = p_user
    returning 1)
  select exists (select 1 from u);
$$;

-- Reserva chamadas: limite por utilizador (hora e dia) e orcamento global do
-- dia. Tudo ou nada. Devolve null se pode, ou a razao ('user_hour',
-- 'user_day', 'global', 'paused').
create function public.steam_take_calls(
  p_user uuid, p_calls integer,
  p_user_hour integer, p_user_day integer, p_global_day integer)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_link steam_links;
  v_budget steam_api_budget;
begin
  if p_calls <= 0 then return null; end if;
  insert into steam_api_budget (day) values (current_date) on conflict do nothing;
  select * into v_budget from steam_api_budget where day = current_date for update;
  if v_budget.paused_until is not null and v_budget.paused_until > now() then
    return 'paused';
  end if;
  if v_budget.calls + p_calls > p_global_day then return 'global'; end if;
  if p_user is not null then
    select * into v_link from steam_links where user_id = p_user for update;
    if not found then return 'not_linked'; end if;
    if v_link.hour_start < now() - interval '1 hour' then
      v_link.hour_start := now(); v_link.hour_calls := 0;
    end if;
    if v_link.day_start <> current_date then
      v_link.day_start := current_date; v_link.day_calls := 0;
    end if;
    if v_link.hour_calls + p_calls > p_user_hour then return 'user_hour'; end if;
    if v_link.day_calls + p_calls > p_user_day then return 'user_day'; end if;
    update steam_links
       set hour_start = v_link.hour_start, hour_calls = v_link.hour_calls + p_calls,
           day_start = v_link.day_start, day_calls = v_link.day_calls + p_calls
     where user_id = p_user;
  end if;
  update steam_api_budget set calls = calls + p_calls where day = current_date;
  return null;
end $$;

-- Uma chamada no balde [p_bucket] do utilizador, se cabe na hora e no dia.
create function public.steam_rate_take(
  p_user uuid, p_bucket text, p_hour integer, p_day integer)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v steam_rate_limits;
begin
  insert into steam_rate_limits (user_id, bucket) values (p_user, p_bucket)
  on conflict do nothing;
  select * into v from steam_rate_limits
   where user_id = p_user and bucket = p_bucket for update;
  if v.hour_start < now() - interval '1 hour' then
    v.hour_start := now(); v.hour_calls := 0;
  end if;
  if v.day_start <> current_date then
    v.day_start := current_date; v.day_calls := 0;
  end if;
  if v.hour_calls >= p_hour or v.day_calls >= p_day then
    update steam_rate_limits set hour_start = v.hour_start, hour_calls = v.hour_calls,
           day_start = v.day_start, day_calls = v.day_calls
     where user_id = p_user and bucket = p_bucket;
    return false;
  end if;
  update steam_rate_limits
     set hour_start = v.hour_start, hour_calls = v.hour_calls + 1,
         day_start = v.day_start, day_calls = v.day_calls + 1
   where user_id = p_user and bucket = p_bucket;
  return true;
end $$;

-- 429 da Steam: pausa global (todas as chamadas) ate p_until.
create function public.steam_pause(p_until timestamptz)
returns void
language sql
security definer
set search_path = public
as $$
  insert into steam_api_budget (day, paused_until) values (current_date, p_until)
  on conflict (day) do update set paused_until = greatest(coalesce(steam_api_budget.paused_until, p_until), p_until);
$$;

-- Grava o esquema de um jogo numa lingua. p_achievements: [{api_name, hidden,
-- icon, icon_gray, name, description}]. So mexe nos textos dessa lingua; o
-- resto (icone, oculta) e o mesmo em todas. O que deixou de vir fica com
-- removed_at (so com o esquema em ingles, a referencia).
create function public.steam_save_schema(
  p_app_id integer, p_lang text, p_name text, p_achievements jsonb)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  if p_lang not in ('english', 'portuguese', 'brazilian', 'spanish') then
    raise exception 'invalid_lang' using errcode = '22023';
  end if;
  v_count := coalesce(jsonb_array_length(p_achievements), 0);
  insert into steam_apps (app_id, name, status, schema_at, checked_at)
  values (p_app_id, p_name, case when v_count > 0 then 'ok' else 'none' end,
          jsonb_build_object(p_lang, now()), now())
  on conflict (app_id) do update
     set name = case when p_lang = 'english' and coalesce(excluded.name, '') <> ''
                     then excluded.name else steam_apps.name end,
         status = case when v_count > 0 then 'ok'
                       when p_lang = 'english' then 'none' else steam_apps.status end,
         schema_at = steam_apps.schema_at || jsonb_build_object(p_lang, now()),
         checked_at = now();
  if v_count = 0 then return 0; end if;

  insert into steam_achievements as a (app_id, api_name, hidden, icon, icon_gray, texts)
  select p_app_id, e->>'api_name', coalesce((e->>'hidden')::boolean, false),
         nullif(e->>'icon', ''), nullif(e->>'icon_gray', ''),
         jsonb_build_object(p_lang, jsonb_strip_nulls(jsonb_build_object(
           'name', nullif(e->>'name', ''), 'description', nullif(e->>'description', ''))))
    from jsonb_array_elements(p_achievements) e
   where coalesce(e->>'api_name', '') <> ''
  on conflict (app_id, api_name) do update
     set hidden = excluded.hidden,
         icon = coalesce(excluded.icon, a.icon),
         icon_gray = coalesce(excluded.icon_gray, a.icon_gray),
         texts = a.texts || excluded.texts,
         removed_at = null;

  if p_lang = 'english' then
    update steam_achievements a
       set removed_at = coalesce(a.removed_at, now())
     where a.app_id = p_app_id
       and not exists (select 1 from jsonb_array_elements(p_achievements) e
                        where e->>'api_name' = a.api_name);
  end if;
  return v_count;
end $$;

-- Percentagens globais (fonte: Steam, momento: agora). p_percent: {api: pct}.
create function public.steam_save_percentages(p_app_id integer, p_percent jsonb)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  update steam_achievements a
     set global_percent = least(100, greatest(0, (p_percent->>a.api_name)::numeric))
   where a.app_id = p_app_id and p_percent ? a.api_name;
  get diagnostics v_count = row_count;
  update steam_apps set percent_at = now() where app_id = p_app_id;
  return v_count;
end $$;

-- Aplica a resposta de GetPlayerAchievements de um jogo. Idempotente:
-- repetir nao cria nada nem muda first_seen_at; uma data conhecida nunca e
-- trocada por "desconhecida"; o SteamID tem de ser o da conta verificada.
-- p_unlocked: [{api_name, unlocktime}] (so as achieved = 1).
create function public.steam_save_player(
  p_user uuid, p_steam_id text, p_app_id integer,
  p_status text, p_unlocked jsonb, p_hours numeric, p_next_check timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_total integer;
  v_unlocked integer;
  v_new integer := 0;
begin
  if not exists (select 1 from steam_links where user_id = p_user and steam_id = p_steam_id) then
    raise exception 'steam_not_linked' using errcode = 'P0002';
  end if;

  if p_status = 'ok' then
    with incoming as (
      select e->>'api_name' api_name,
             case when (e->>'unlocktime')::bigint > 0
                  then to_timestamp((e->>'unlocktime')::bigint) end unlocked_at
        from jsonb_array_elements(coalesce(p_unlocked, '[]'::jsonb)) e
       where exists (select 1 from steam_achievements a
                      where a.app_id = p_app_id and a.api_name = e->>'api_name')),
    ins as (
      insert into steam_user_achievements as u (user_id, steam_id, app_id, api_name, unlocked_at)
      select p_user, p_steam_id, p_app_id, api_name, unlocked_at from incoming
      on conflict (user_id, app_id, api_name) do update
         set unlocked_at = coalesce(excluded.unlocked_at, u.unlocked_at),
             relocked_at = null
      returning (xmax = 0) inserted)
    select count(*) filter (where inserted) into v_new from ins;

    -- Ja nao vem como desbloqueada: estatisticas repostas na Steam.
    update steam_user_achievements u
       set relocked_at = coalesce(u.relocked_at, now())
     where u.user_id = p_user and u.app_id = p_app_id
       and not exists (select 1 from jsonb_array_elements(coalesce(p_unlocked, '[]'::jsonb)) e
                        where e->>'api_name' = u.api_name);
  end if;

  select count(*) into v_total from steam_achievements
   where app_id = p_app_id and removed_at is null;
  select count(*) into v_unlocked from steam_user_achievements u
    join steam_achievements a using (app_id, api_name)
   where u.user_id = p_user and u.app_id = p_app_id
     and u.relocked_at is null and a.removed_at is null;

  insert into steam_user_games as g (user_id, steam_id, app_id, status, unlocked, total,
                                     hours_seen, checked_at, next_check_at, failures)
  values (p_user, p_steam_id, p_app_id, p_status, v_unlocked, v_total,
          p_hours, now(), p_next_check, case when p_status = 'error' then 1 else 0 end)
  on conflict (user_id, app_id) do update
     set steam_id = excluded.steam_id,
         status = case when excluded.status = 'error' and g.status in ('ok', 'private', 'none')
                       then g.status else excluded.status end,
         unlocked = case when excluded.status = 'ok' then excluded.unlocked else g.unlocked end,
         total = case when excluded.status = 'ok' then excluded.total else g.total end,
         hours_seen = coalesce(excluded.hours_seen, g.hours_seen),
         checked_at = now(),
         next_check_at = excluded.next_check_at,
         failures = case when excluded.status = 'error' then g.failures + 1 else 0 end;

  return jsonb_build_object('unlocked', v_unlocked, 'total', v_total, 'new', v_new);
end $$;

-- Jogos para importar: os jogos Steam da biblioteca Vyllo ainda sem estado.
create function public.steam_enqueue_library(p_user uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_steam text;
  v_count integer;
begin
  select steam_id into v_steam from steam_links where user_id = p_user;
  if v_steam is null then return 0; end if;
  insert into steam_user_games (user_id, steam_id, app_id)
  select distinct p_user, v_steam, i.steam_app_id::integer
    from items i
   where i.user_id = p_user and i.category = 'game'
     and i.steam_app_id is not null and i.steam_app_id > 0
     and (i.game_platform is null or i.game_platform = 'steam')
  on conflict (user_id, app_id) do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end $$;

-- Trabalho do segundo plano (Premium com consentimento): jogos por importar,
-- com horas novas desde a ultima vez (atividade vista pelo steam-cron, sem
-- mais chamadas) ou com a revisao periodica vencida. Nunca contas inteiras.
create function public.steam_due_games(p_limit integer)
returns table (user_id uuid, steam_id text, app_id integer, hours numeric, reason text)
language sql
security definer
set search_path = public
as $$
  select g.user_id, g.steam_id, g.app_id, h.hours,
         case when g.status = 'pending' then 'import'
              when h.hours is distinct from g.hours_seen then 'activity'
              else 'periodic' end
    from steam_user_games g
    join steam_links l on l.user_id = g.user_id and l.steam_id = g.steam_id
    left join lateral (
      select max(round(i.hours_played::numeric, 2)) hours from items i
       where i.user_id = g.user_id and i.category = 'game' and i.steam_app_id = g.app_id
    ) h on true
   where l.auto_sync_consent_at is not null
     and is_premium(g.user_id)
     and (g.status = 'pending'
          -- Jogou desde a ultima vez (as horas do item mudaram). Privado e
          -- erro esperam pelo seu proprio prazo (recuo), nao pela atividade.
          or (g.status in ('ok', 'none') and h.hours is distinct from g.hours_seen
              and (g.checked_at is null or g.checked_at < now() - interval '15 minutes'))
          or g.next_check_at <= now())
   order by (g.status = 'pending') desc, g.next_check_at
   limit greatest(1, least(p_limit, 500));
$$;

-- Limpeza: conquistas repostas ha mais de 30 dias, orcamentos antigos e
-- jogos do catalogo que ninguem tem ha mais de 180 dias.
create function public.steam_cleanup()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_relocked integer;
  v_budget integer;
  v_apps integer;
begin
  delete from steam_user_achievements where relocked_at < now() - interval '30 days';
  get diagnostics v_relocked = row_count;
  delete from steam_api_budget where day < current_date - 30;
  get diagnostics v_budget = row_count;
  delete from steam_apps a
   where a.checked_at < now() - interval '180 days'
     and not exists (select 1 from steam_user_games g where g.app_id = a.app_id);
  get diagnostics v_apps = row_count;
  return jsonb_build_object('relocked', v_relocked, 'budget', v_budget, 'apps', v_apps);
end $$;

revoke all on function public.steam_link_verified(uuid, text),
  public.steam_unlink(uuid), public.steam_set_consent(uuid, boolean, integer),
  public.steam_take_calls(uuid, integer, integer, integer, integer),
  public.steam_pause(timestamptz),
  public.steam_rate_take(uuid, text, integer, integer),
  public.steam_save_schema(integer, text, text, jsonb),
  public.steam_save_percentages(integer, jsonb),
  public.steam_save_player(uuid, text, integer, text, jsonb, numeric, timestamptz),
  public.steam_enqueue_library(uuid), public.steam_due_games(integer),
  public.steam_cleanup()
  from public, anon, authenticated;
grant execute on function public.steam_link_verified(uuid, text),
  public.steam_unlink(uuid), public.steam_set_consent(uuid, boolean, integer),
  public.steam_take_calls(uuid, integer, integer, integer, integer),
  public.steam_pause(timestamptz),
  public.steam_rate_take(uuid, text, integer, integer),
  public.steam_save_schema(integer, text, text, jsonb),
  public.steam_save_percentages(integer, jsonb),
  public.steam_save_player(uuid, text, integer, text, jsonb, numeric, timestamptz),
  public.steam_enqueue_library(uuid), public.steam_due_games(integer),
  public.steam_cleanup()
  to service_role;

-- ── Leitura (cliente) ───────────────────────────────────────────────────────

-- Conquistas de um jogo para o proprio utilizador, na lingua pedida com
-- recurso explicito: lingua -> ingles -> api_name (text_lang diz qual veio).
-- Ocultas por desbloquear: sem nome nem descricao.
create function public.steam_game_achievements(p_app_id integer, p_lang text)
returns table (
  api_name text, name text, description text, text_lang text, hidden boolean,
  icon text, unlocked boolean, unlocked_at timestamptz, global_percent numeric,
  percent_at timestamptz, removed boolean)
language sql
stable
security invoker
set search_path = public
as $$
  with t as (
    select a.*, u.api_name is not null and u.relocked_at is null as got, u.unlocked_at u_at,
           case when a.texts ? p_lang then p_lang
                when a.texts ? 'english' then 'english' end lang
      from steam_achievements a
      left join steam_user_achievements u
        on u.app_id = a.app_id and u.api_name = a.api_name and u.user_id = (select auth.uid())
     where a.app_id = p_app_id and (a.removed_at is null or u.api_name is not null))
  select t.api_name,
         case when t.hidden and not t.got then null
              else coalesce(t.texts -> t.lang ->> 'name', t.api_name) end,
         case when t.hidden and not t.got then null
              else t.texts -> t.lang ->> 'description' end,
         coalesce(t.lang, 'api_name'),
         t.hidden,
         case when t.got then t.icon else coalesce(t.icon_gray, t.icon) end,
         t.got,
         case when t.got then t.u_at end,
         t.global_percent,
         (select percent_at from steam_apps s where s.app_id = t.app_id),
         t.removed_at is not null
    from t
   order by t.got desc, t.u_at desc nulls last, t.global_percent nulls last, t.api_name;
$$;
grant execute on function public.steam_game_achievements(integer, text) to authenticated;

-- Le manual_achievements como lista JSON; texto invalido ou outro formato
-- da uma lista vazia (nunca um erro, nunca altera o texto guardado).
create function public.achievement_marks_json(p_text text)
returns jsonb
language plpgsql
immutable
set search_path = pg_catalog
as $f$
declare
  v jsonb;
begin
  if p_text is null or p_text !~ '^\s*\[' then return '[]'::jsonb; end if;
  v := p_text::jsonb;
  return case when jsonb_typeof(v) = 'array' then v else '[]'::jsonb end;
exception when others then
  return '[]'::jsonb;
end $f$;

-- Marcas antigas (items.manual_achievements) do proprio utilizador, com a
-- origem possivel. Nao muda nada: so le, para a transicao (ver o documento).
--   steam_verified  esta tambem nas conquistas verificadas (conta uma vez)
--   manual          marcada a mao (formato novo: objeto com "src":"manual")
--   rawg_probable   id numerico num jogo sem esse id no catalogo Steam
--   legacy_unknown  id do catalogo Steam marcado antes da verificacao (pode
--                   ter vindo da Steam ou da mao: nao se sabe)
--   unknown         o resto
create function public.achievement_legacy_marks()
returns table (item_id bigint, steam_app_id integer, mark text, origin text)
language sql
stable
security invoker
set search_path = public
as $$
  with entries as (
    select i.id, i.steam_app_id::integer app, e.value v
      from items i
      cross join lateral jsonb_array_elements(
        public.achievement_marks_json(i.manual_achievements)) e
     where i.user_id = (select auth.uid()) and i.category = 'game'
       and coalesce(i.manual_achievements, '') <> ''),
  marks as (
    select id, app,
           case jsonb_typeof(v) when 'string' then v #>> '{}' else v ->> 'id' end mark,
           case when jsonb_typeof(v) = 'object' then v ->> 'src' end src,
           jsonb_typeof(v) = 'string'
             or coalesce((v ->> 'unlocked')::boolean, (v ->> 'achieved')::boolean, false) on_
      from entries)
  select m.id, m.app, m.mark,
         case
           when exists (select 1 from steam_user_achievements u
                         where u.user_id = (select auth.uid()) and u.app_id = m.app
                           and u.api_name = m.mark and u.relocked_at is null) then 'steam_verified'
           when m.src = 'manual' then 'manual'
           when m.app is not null and exists (select 1 from steam_achievements a
                         where a.app_id = m.app and a.api_name = m.mark) then 'legacy_unknown'
           when m.mark ~ '^[0-9]+$' then 'rawg_probable'
           else 'unknown'
         end
    from marks m
   where m.on_ and coalesce(m.mark, '') <> '';
$$;
grant execute on function public.achievement_legacy_marks() to authenticated;
