-- Achievement Tracker, fase 2B: sincronizacao (importacao, a pedido, segundo
-- plano). Por cima da 2A (20261119000000). SO STAGING ate aprovacao.
--
-- O que muda:
--   - Biblioteca Steam da conta verificada (GetOwnedGames): os jogos jogados
--     entram na importacao mesmo fora da colecao Vyllo (jogos de antes da
--     Vyllo). Os minutos de jogo servem para detetar atividade sem mais
--     chamadas.
--   - Reservas por jogo (lock_until): duas sincronizacoes do mesmo jogo nunca
--     correm ao mesmo tempo (app + segundo plano, dois telemoveis).
--   - Importacao com progresso, pausa e retoma.
--   - Conquistas: fonte e ultima confirmacao pela Steam (synced_at).
--   - "Reposta" so com evidencia: a Steam lista a conquista com achieved = 0.
--     Uma resposta incompleta nunca apaga nem bloqueia nada.
--   - Raridade: a percentagem da Steam (com a data) e a escala da Vyllo,
--     identificada como tal (vyllo_v1).
-- Nada aqui toca em items, activity_log, horas, estatisticas, Heatmap,
-- Timeline, sequencias, Wrapped ou manual_achievements.

-- ── Colunas novas ───────────────────────────────────────────────────────────
alter table public.steam_links
  add column library_at        timestamptz,  -- ultima leitura da biblioteca Steam
  add column import_paused_at  timestamptz;  -- importacao em pausa (pelo utilizador)

alter table public.steam_user_games
  -- Na biblioteca Steam na ultima leitura (null = nunca lida ou so na colecao).
  add column owned             boolean,
  add column playtime_minutes  integer check (playtime_minutes >= 0),
  -- Minutos quando foi sincronizado: se a Steam der outros, houve atividade.
  add column minutes_seen      integer,
  -- Reserva: ate esta hora so quem a tem sincroniza este jogo.
  add column lock_until        timestamptz,
  -- Ultima resposta util da Steam (ok, privado ou sem conquistas).
  add column last_ok_at        timestamptz,
  -- Ultimo erro (codigo curto, sem dados pessoais) ou null.
  add column last_error        text check (char_length(last_error) <= 40);

alter table public.steam_user_achievements
  add column source     text not null default 'steam_api' check (source in ('steam_api')),
  -- Ultima vez que a Steam a confirmou desbloqueada (nao e a data do desbloqueio).
  add column synced_at  timestamptz not null default now();

-- ── Gravar a resposta do jogador (substitui a da 2A) ────────────────────────
drop function public.steam_save_player(uuid, text, integer, text, jsonb, numeric, timestamptz);

-- p_unlocked: [{api_name, unlocktime}] com achieved = 1.
-- p_locked:   [api_name] que a Steam listou com achieved = 0 (evidencia de
--             reposicao). Null ou ausente: nada fica reposto.
-- p_error:    codigo curto quando p_status = 'error'.
create function public.steam_save_player(
  p_user uuid, p_steam_id text, p_app_id integer,
  p_status text, p_unlocked jsonb, p_hours numeric, p_next_check timestamptz,
  p_locked jsonb default null, p_error text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_total integer;
  v_unlocked integer;
  v_new integer := 0;
  v_relocked integer := 0;
begin
  if p_status not in ('ok', 'private', 'none', 'error') then
    raise exception 'invalid_status' using errcode = '22023';
  end if;
  if not exists (select 1 from steam_links where user_id = p_user and steam_id = p_steam_id) then
    raise exception 'steam_not_linked' using errcode = 'P0002';
  end if;
  -- Duas gravacoes do mesmo jogo nunca se misturam.
  perform pg_advisory_xact_lock(hashtext('steam_game:' || p_user || ':' || p_app_id));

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
         -- Uma data da Steam substitui; "desconhecida" nunca apaga uma conhecida.
         set unlocked_at = coalesce(excluded.unlocked_at, u.unlocked_at),
             relocked_at = null,
             synced_at = now()
      returning (xmax = 0) inserted)
    select count(*) filter (where inserted) into v_new from ins;

    -- Reposta so com evidencia explicita (achieved = 0 na resposta).
    if p_locked is not null and jsonb_typeof(p_locked) = 'array' then
      update steam_user_achievements u
         set relocked_at = coalesce(u.relocked_at, now())
       where u.user_id = p_user and u.app_id = p_app_id and u.relocked_at is null
         and u.api_name in (select jsonb_array_elements_text(p_locked));
      get diagnostics v_relocked = row_count;
    end if;
  end if;

  select count(*) into v_total from steam_achievements
   where app_id = p_app_id and removed_at is null;
  select count(*) into v_unlocked from steam_user_achievements u
    join steam_achievements a using (app_id, api_name)
   where u.user_id = p_user and u.app_id = p_app_id
     and u.relocked_at is null and a.removed_at is null;

  insert into steam_user_games as g (user_id, steam_id, app_id, status, unlocked, total,
                                     hours_seen, checked_at, next_check_at, failures,
                                     last_ok_at, last_error)
  values (p_user, p_steam_id, p_app_id, p_status, v_unlocked, v_total,
          p_hours, now(), p_next_check, case when p_status = 'error' then 1 else 0 end,
          case when p_status <> 'error' then now() end,
          case when p_status = 'error' then left(coalesce(p_error, 'error'), 40) end)
  on conflict (user_id, app_id) do update
     set steam_id = excluded.steam_id,
         -- Um erro depois de dados bons nao apaga o estado (nem os dados).
         status = case when excluded.status = 'error' and g.status in ('ok', 'private', 'none')
                       then g.status else excluded.status end,
         unlocked = case when excluded.status = 'ok' then excluded.unlocked else g.unlocked end,
         total = case when excluded.status = 'ok' then excluded.total else g.total end,
         hours_seen = case when excluded.status = 'error' then g.hours_seen
                           else coalesce(excluded.hours_seen, g.hours_seen) end,
         minutes_seen = case when excluded.status = 'error' then g.minutes_seen
                             else g.playtime_minutes end,
         checked_at = now(),
         next_check_at = excluded.next_check_at,
         failures = case when excluded.status = 'error' then g.failures + 1 else 0 end,
         last_ok_at = coalesce(excluded.last_ok_at, g.last_ok_at),
         last_error = excluded.last_error,
         lock_until = null;

  return jsonb_build_object('unlocked', v_unlocked, 'total', v_total,
                            'new', v_new, 'relocked', v_relocked);
end $$;

-- ── Biblioteca Steam ────────────────────────────────────────────────────────
-- p_games: [{app_id, minutes}] de GetOwnedGames (a lista inteira). Jogos
-- jogados (minutes > 0) entram como "por importar"; os que ja estao ficam com
-- os minutos novos; os que deixaram de vir ficam owned = false (os dados
-- ficam). Pendentes que ja nao estao em lado nenhum saem (nao tinham dados).
create function public.steam_save_library(p_user uuid, p_games jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_steam text;
  v_lib jsonb;
  v_added integer;
  v_seen integer;
  v_gone integer;
  v_dropped integer;
begin
  select steam_id into v_steam from steam_links where user_id = p_user for update;
  if v_steam is null then
    raise exception 'steam_not_linked' using errcode = 'P0002';
  end if;

  -- Lista limpa: ids validos, sem repetidos, minutos >= 0.
  select coalesce(jsonb_agg(jsonb_build_object('app_id', app_id, 'minutes', minutes)), '[]'::jsonb)
    into v_lib
    from (select (e->>'app_id')::integer app_id,
                 max(greatest(0, coalesce((e->>'minutes')::integer, 0))) minutes
            from jsonb_array_elements(coalesce(p_games, '[]'::jsonb)) e
           where (e->>'app_id') ~ '^[0-9]{1,9}$' and (e->>'app_id')::integer > 0
           group by 1) s;

  update steam_user_games g
     set owned = true, playtime_minutes = l.minutes
    from jsonb_to_recordset(v_lib) l(app_id integer, minutes integer)
   where g.user_id = p_user and g.app_id = l.app_id;
  get diagnostics v_seen = row_count;

  insert into steam_user_games (user_id, steam_id, app_id, owned, playtime_minutes)
  select p_user, v_steam, l.app_id, true, l.minutes
    from jsonb_to_recordset(v_lib) l(app_id integer, minutes integer)
   where l.minutes > 0
  on conflict (user_id, app_id) do nothing;
  get diagnostics v_added = row_count;

  update steam_user_games g
     set owned = false
   where g.user_id = p_user and g.owned is true
     and not exists (select 1 from jsonb_to_recordset(v_lib) l(app_id integer, minutes integer)
                      where l.app_id = g.app_id);
  get diagnostics v_gone = row_count;

  delete from steam_user_games g
   where g.user_id = p_user and g.status = 'pending' and g.owned is false
     and not exists (select 1 from items i where i.user_id = p_user and i.category = 'game'
                      and i.steam_app_id = g.app_id);
  get diagnostics v_dropped = row_count;

  update steam_links set library_at = now() where user_id = p_user;
  return jsonb_build_object('games', jsonb_array_length(v_lib),
                            'added', v_added, 'updated', v_seen,
                            'gone', v_gone, 'dropped', v_dropped);
end $$;

-- Colecao Vyllo -> por importar (substitui a da 2A: tambem tira os pendentes
-- de jogos que sairam da colecao e nao estao na biblioteca Steam).
create or replace function public.steam_enqueue_library(p_user uuid)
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
  delete from steam_user_games g
   where g.user_id = p_user and g.status = 'pending' and g.owned is not true
     and not exists (select 1 from items i where i.user_id = p_user and i.category = 'game'
                      and i.steam_app_id = g.app_id);
  return v_count;
end $$;

-- ── Reservas ────────────────────────────────────────────────────────────────
-- Reserva os jogos livres de [p_app_ids] por p_seconds (10 a 600). Devolve os
-- reservados; os que outro pedido ja tem ficam de fora. A gravacao
-- (steam_save_player) liberta; uma reserva esquecida expira sozinha.
create function public.steam_claim_games(p_user uuid, p_app_ids integer[], p_seconds integer)
returns integer[]
language sql
security definer
set search_path = public
as $$
  with c as (
    update steam_user_games
       set lock_until = now() + make_interval(secs => greatest(10, least(p_seconds, 600)))
     where user_id = p_user and app_id = any(p_app_ids)
       and (lock_until is null or lock_until < now())
    returning app_id)
  select coalesce(array_agg(app_id order by app_id), '{}') from c;
$$;

create function public.steam_release_games(p_user uuid, p_app_ids integer[])
returns void
language sql
security definer
set search_path = public
as $$
  update steam_user_games set lock_until = null
   where user_id = p_user and app_id = any(p_app_ids);
$$;

-- ── Importacao: progresso, pausa ────────────────────────────────────────────
create function public.steam_set_import_paused(p_user uuid, p_paused boolean)
returns boolean
language sql
security definer
set search_path = public
as $$
  with u as (
    update steam_links set import_paused_at = case when p_paused then now() end
     where user_id = p_user
    returning 1)
  select exists (select 1 from u);
$$;

create function public.steam_import_progress(p_user uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'paused', l.import_paused_at is not null,
    'library_at', l.library_at,
    'games', count(g.app_id),
    'pending', count(g.app_id) filter (where g.status = 'pending'),
    'ok', count(g.app_id) filter (where g.status = 'ok'),
    'none', count(g.app_id) filter (where g.status = 'none'),
    'private', count(g.app_id) filter (where g.status = 'private'),
    'error', count(g.app_id) filter (where g.status = 'error'),
    'in_progress', count(g.app_id) filter (where g.lock_until > now()),
    'unlocked', coalesce(sum(g.unlocked) filter (where g.status = 'ok'), 0),
    'total', coalesce(sum(g.total) filter (where g.status = 'ok'), 0),
    'last_ok_at', max(g.last_ok_at))
    from steam_links l
    left join steam_user_games g on g.user_id = l.user_id
   where l.user_id = p_user
   group by l.user_id, l.import_paused_at, l.library_at;
$$;

-- ── Segundo plano (Premium com consentimento) ───────────────────────────────
-- Contas cuja biblioteca Steam tem mais de um dia (uma chamada por conta).
create function public.steam_library_due(p_limit integer)
returns table (user_id uuid, steam_id text)
language sql
stable
security definer
set search_path = public
as $$
  select l.user_id, l.steam_id
    from steam_links l
   where l.auto_sync_consent_at is not null
     and is_premium(l.user_id)
     and (l.library_at is null or l.library_at < now() - interval '1 day')
   order by l.library_at nulls first
   limit greatest(1, least(p_limit, 200));
$$;

-- Colecoes Vyllo das contas com consentimento -> por importar (so SQL).
create function public.steam_enqueue_consented(p_limit integer)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid;
  v_total integer := 0;
begin
  for v_user in
    select l.user_id from steam_links l
     where l.auto_sync_consent_at is not null and is_premium(l.user_id)
     order by l.user_id
     limit greatest(1, least(p_limit, 1000))
  loop
    v_total := v_total + steam_enqueue_library(v_user);
  end loop;
  return v_total;
end $$;

-- Jogos com trabalho, por necessidade real (substitui a da 2A):
--   import    por importar (salvo importacao em pausa)
--   activity  as horas da colecao (steam-cron) ou os minutos da Steam mudaram
--   retry     erro com o recuo vencido
--   periodic  revisao vencida (30 dias)
-- Nunca jogos reservados, nem fora da colecao e da biblioteca Steam. No
-- maximo p_per_user por conta, para uma biblioteca grande nao tapar as outras.
drop function public.steam_due_games(integer);
create function public.steam_due_games(p_limit integer, p_per_user integer default 25)
returns table (user_id uuid, steam_id text, app_id integer, hours numeric, reason text)
language sql
security definer
set search_path = public
as $$
  with c as (
    select g.user_id, g.steam_id, g.app_id, h.hours, g.next_check_at, g.status,
           case
             when g.status = 'pending' then
               case when l.import_paused_at is null then 'import' end
             when g.status in ('ok', 'none')
                  and ((h.in_collection and h.hours is distinct from g.hours_seen)
                       or (g.playtime_minutes is not null
                           and g.playtime_minutes is distinct from g.minutes_seen))
                  and (g.checked_at is null or g.checked_at < now() - interval '15 minutes')
               then 'activity'
             when g.next_check_at <= now() then
               case when g.status = 'error' then 'retry' else 'periodic' end
           end reason
      from steam_user_games g
      join steam_links l on l.user_id = g.user_id and l.steam_id = g.steam_id
      left join lateral (
        select max(round(i.hours_played::numeric, 2)) hours, count(*) > 0 in_collection
          from items i
         where i.user_id = g.user_id and i.category = 'game' and i.steam_app_id = g.app_id
      ) h on true
     where l.auto_sync_consent_at is not null
       and is_premium(g.user_id)
       and (g.lock_until is null or g.lock_until < now())
       and (h.in_collection or g.owned is true)),
  r as (
    select c.*, row_number() over (
             partition by c.user_id
             order by (c.reason = 'activity') desc, (c.reason = 'import') desc, c.next_check_at) n
      from c
     where c.reason is not null)
  select r.user_id, r.steam_id, r.app_id, r.hours, r.reason
    from r
   where r.n <= greatest(1, least(p_per_user, 100))
   order by (r.reason = 'activity') desc, (r.reason = 'import') desc, r.next_check_at
   limit greatest(1, least(p_limit, 500));
$$;

revoke all on function
  public.steam_save_player(uuid, text, integer, text, jsonb, numeric, timestamptz, jsonb, text),
  public.steam_save_library(uuid, jsonb),
  public.steam_enqueue_library(uuid),
  public.steam_claim_games(uuid, integer[], integer),
  public.steam_release_games(uuid, integer[]),
  public.steam_set_import_paused(uuid, boolean),
  public.steam_import_progress(uuid),
  public.steam_library_due(integer),
  public.steam_enqueue_consented(integer),
  public.steam_due_games(integer, integer)
  from public, anon, authenticated;
grant execute on function
  public.steam_save_player(uuid, text, integer, text, jsonb, numeric, timestamptz, jsonb, text),
  public.steam_save_library(uuid, jsonb),
  public.steam_enqueue_library(uuid),
  public.steam_claim_games(uuid, integer[], integer),
  public.steam_release_games(uuid, integer[]),
  public.steam_set_import_paused(uuid, boolean),
  public.steam_import_progress(uuid),
  public.steam_library_due(integer),
  public.steam_enqueue_consented(integer),
  public.steam_due_games(integer, integer)
  to service_role;

-- ── Leitura (substitui a da 2A) ─────────────────────────────────────────────
-- Acrescenta a fonte, a ultima confirmacao e a raridade em duas camadas:
--   global_percent + percent_at  a percentagem da Steam e quando foi lida
--                                (muda com o tempo: nunca e fixa)
--   vyllo_rarity + rarity_scale  a classificacao da Vyllo sobre essa
--                                percentagem (escala vyllo_v1: <=5 ultra_rare,
--                                <=15 very_rare, <=35 rare, <=65 uncommon,
--                                resto common), os mesmos limites da app
drop function public.steam_game_achievements(integer, text);
create function public.steam_game_achievements(p_app_id integer, p_lang text)
returns table (
  api_name text, name text, description text, text_lang text, hidden boolean,
  icon text, unlocked boolean, unlocked_at timestamptz, global_percent numeric,
  percent_at timestamptz, vyllo_rarity text, rarity_scale text, removed boolean,
  source text, synced_at timestamptz)
language sql
stable
security invoker
set search_path = public
as $$
  with t as (
    select a.*, u.api_name is not null and u.relocked_at is null as got, u.unlocked_at u_at,
           u.source u_source, u.synced_at u_synced,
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
         case when t.global_percent is null then null
              when t.global_percent <= 5 then 'ultra_rare'
              when t.global_percent <= 15 then 'very_rare'
              when t.global_percent <= 35 then 'rare'
              when t.global_percent <= 65 then 'uncommon'
              else 'common' end,
         case when t.global_percent is null then null else 'vyllo_v1' end,
         t.removed_at is not null,
         case when t.got then t.u_source end,
         case when t.got then t.u_synced end
    from t
   order by t.got desc, t.u_at desc nulls last, t.global_percent nulls last, t.api_name;
$$;
revoke all on function public.steam_game_achievements(integer, text) from public, anon;
grant execute on function public.steam_game_achievements(integer, text) to authenticated;
