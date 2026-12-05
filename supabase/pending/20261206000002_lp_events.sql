-- Vyllo × Life Patterns (contrato vyllo.activity.v1, revisão 1.0): acontecimentos.
--
-- lp_events_raw lê, para uma ligação, os acontecimentos autorizados de um
-- intervalo de dias locais (fuso IANA). Só a Edge Function lp-feed (service
-- role) a chama; os ids opacos (HMAC) e o version são calculados lá.
--
-- Só lê: não muda items, activity_log, episode_watches nem playtime_sessions.
-- Depende de 20261206000000_lp_connections.sql (e dos índices de
-- 20261206000001_lp_indexes.sql para ser rápida).
-- Reverter: 20261206000002_lp_events_rollback.sql
--
-- Regras (contrato, secções 4 e 7):
--   game.session   playtime_sessions com duração >= 300 s; dia = dia local do início.
--   show.episode   episode_watches ativos, base marked_at/declared, origem app/widget/web.
--   show.episodes  activity_log episodes/episodes_rewatch SEM watch_batch (as linhas com
--                  watch_batch espelham um lote de episode_watches e nunca saem), delta >= 1.
--   film/book.completed  activity_log status 'completed'; a conclusão mais recente de um
--                  item ainda concluído com end_date válida usa essa data (declared).
--   Nunca: field = 'hours' (Steam, importadas, Playtime, manuais), progresso, notas, capas.

-- 'AAAA-MM-DD' válido → date; tudo o resto → null (nunca lança).
create function public.lp_safe_date(p_text text)
returns date
language plpgsql
immutable
set search_path = public
as $$
begin
  if p_text is null or p_text !~ '^\d{4}-\d{2}-\d{2}$' then
    return null;
  end if;
  return p_text::date;
exception when others then
  return null;
end $$;

create function public.lp_events_raw(
  p_connection uuid,
  p_from date,
  p_to date,
  p_tz text,
  p_max integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_conn public.lp_connections;
  v_uid uuid;
  v_eff date;
  v_start timestamptz;
  v_end timestamptz;
  v_titles boolean;
  v_count integer;
  v_events jsonb;
  v_removed jsonb;
begin
  -- Relê a ligação: uma revogação entre a autenticação e esta leitura conta.
  select * into v_conn from public.lp_connections where id = p_connection;
  if not found or v_conn.revoked_at is not null then
    return jsonb_build_object('status', 'connection_revoked');
  end if;
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 30 then
    return jsonb_build_object('status', 'invalid_window');
  end if;
  begin
    v_start := p_from::timestamp at time zone p_tz;
  exception when others then
    return jsonb_build_object('status', 'invalid_tz');
  end;

  v_uid := v_conn.user_id;
  v_titles := v_conn.detail = 'titles';
  v_eff := greatest(p_from, v_conn.history_from);
  v_start := v_eff::timestamp at time zone p_tz;
  v_end := (p_to + 1)::timestamp at time zone p_tz;

  if v_eff > p_to then
    return jsonb_build_object(
      'status', 'ok', 'grant', public.lp_grant_json(v_conn),
      'effective_from', to_char(v_eff, 'YYYY-MM-DD'),
      'events', '[]'::jsonb, 'removed', '[]'::jsonb);
  end if;

  with
  ev_games as (
    select 'pt'::text as src, s.id::text as src_id, 'game.session'::text as type,
           i.id as item_id, 'game'::text as category,
           case when v_titles then coalesce(i.title, g.title) end as title,
           s.started_at as occurred_at, s.ended_at as ended_at, null::date as occurred_on,
           'measured'::text as date_basis, 'second'::text as date_precision,
           s.received_at as recorded_at, null::uuid as grp,
           jsonb_build_object('duration_seconds', d.dur) as details,
           'playtime'::text as source, 'high'::text as confidence
      from public.playtime_sessions s
      cross join lateral (
        select coalesce(s.duration_seconds, floor(extract(epoch from s.ended_at - s.started_at))::integer) as dur) d
      left join public.items i on i.id = s.item_id and i.user_id = s.user_id and i.category = 'game'
      left join public.games g on g.id = s.game_id
     where 'games' = any (v_conn.scopes)
       and s.user_id = v_uid
       and s.started_at >= v_start and s.started_at < v_end
       and d.dur >= 300
  ),
  ev_episode as (
    select 'ew', w.id::text, 'show.episode', i.id, 'show',
           case when v_titles then i.title end,
           w.watched_at, null::timestamptz, w.watched_on,
           w.watched_basis,
           case when w.watched_on is not null then 'day'
                when w.watched_basis = 'marked_at' then 'action'
                else 'second' end,
           w.recorded_at, w.batch_id,
           case when v_titles
                then jsonb_build_object('season', w.season, 'episode', w.episode, 'rewatch', w.rewatch)
                else jsonb_build_object('rewatch', w.rewatch) end,
           'app', case when w.watched_basis = 'marked_at' then 'high' else 'medium' end
      from public.episode_watches w
      join public.items i on i.id = w.item_id and i.user_id = w.user_id and i.category = 'show'
     where 'episodes' = any (v_conn.scopes)
       and w.user_id = v_uid
       and w.state = 'active'
       and w.watched_basis in ('marked_at', 'declared')
       and w.source in ('app', 'widget', 'web')
       and ((w.watched_at >= v_start and w.watched_at < v_end)
            or (w.watched_on between v_eff and p_to))
  ),
  ev_aggregate as (
    select 'al', a.id::text, 'show.episodes', i.id, 'show',
           case when v_titles then i.title end,
           a.created_at, null::timestamptz, null::date,
           'marked_at', 'action',
           a.created_at, null::uuid,
           jsonb_strip_nulls(jsonb_build_object(
             'episode_count', floor(a.delta)::integer,
             'last_label', case when v_titles and a.note ~ '^T[0-9]{1,3} E[0-9]{1,4}$' then a.note end,
             'rewatch', a.field = 'episodes_rewatch')),
           'app', 'medium'
      from public.activity_log a
      join public.items i on i.id = a.item_id and i.user_id = a.user_id and i.category = 'show'
     where 'episodes' = any (v_conn.scopes)
       and a.user_id = v_uid
       and a.field in ('episodes', 'episodes_rewatch')
       and a.watch_batch is null
       and a.delta >= 1
       and a.created_at >= v_start and a.created_at < v_end
  ),
  done as (
    select a.id, a.created_at, i.id as item_id, i.category, i.title, i.status, i.end_date,
           row_number() over (partition by a.item_id order by a.created_at desc, a.id desc) as rn
      from public.activity_log a
      join public.items i on i.id = a.item_id and i.user_id = a.user_id
     where a.user_id = v_uid
       and a.field = 'status'
       and a.note = 'completed'
       and ((i.category = 'film' and 'films' = any (v_conn.scopes))
            or (i.category = 'book' and 'books' = any (v_conn.scopes)))
  ),
  done_dated as (
    select d.*,
           case when d.rn = 1 and d.status = 'completed' then public.lp_safe_date(d.end_date) end as declared
      from done d
  ),
  ev_done as (
    select 'al', d.id::text, d.category || '.completed', d.item_id, d.category,
           case when v_titles then d.title end,
           case when d.declared is null then d.created_at end, null::timestamptz, d.declared,
           case when d.declared is null then 'marked_at' else 'declared' end,
           case when d.declared is null then 'action' else 'day' end,
           d.created_at, null::uuid, '{}'::jsonb,
           'app', 'medium'
      from done_dated d
     where (d.declared is null and d.created_at >= v_start and d.created_at < v_end)
        or (d.declared between v_eff and p_to)
  ),
  all_events as (
    select * from ev_games
    union all select * from ev_episode
    union all select * from ev_aggregate
    union all select * from ev_done
  )
  select count(*),
         coalesce(jsonb_agg(to_jsonb(e) order by
           coalesce(e.occurred_at, e.occurred_on::timestamp at time zone p_tz), e.src, e.src_id), '[]'::jsonb)
    into v_count, v_events
    from all_events e;

  if v_count > p_max then
    return jsonb_build_object('status', 'too_many', 'count', v_count);
  end if;

  -- Episódios individuais desmarcados cujo dia está no intervalo.
  select coalesce(jsonb_agg(jsonb_build_object('src_id', w.id::text, 'removed_at', w.removed_at)
                            order by w.removed_at, w.id), '[]'::jsonb)
    into v_removed
    from public.episode_watches w
   where 'episodes' = any (v_conn.scopes)
     and w.user_id = v_uid
     and w.state = 'removed'
     and w.watched_basis in ('marked_at', 'declared')
     and w.source in ('app', 'widget', 'web')
     and ((w.watched_at >= v_start and w.watched_at < v_end)
          or (w.watched_on between v_eff and p_to));

  return jsonb_build_object(
    'status', 'ok',
    'grant', public.lp_grant_json(v_conn),
    'effective_from', to_char(v_eff, 'YYYY-MM-DD'),
    'events', v_events,
    'removed', v_removed);
end $$;

revoke all on function public.lp_safe_date(text) from public, anon, authenticated;
revoke all on function public.lp_events_raw(uuid, date, date, text, integer) from public, anon, authenticated;
