-- Reverte 20261108000000_episode_history_rollout.sql (POR APLICAR; testado so no
-- staging). Repoe os corpos de 20261105000000. Nao toca em episode_watches,
-- episode_actions, activity_log nem items. Recusa-se se houver contas autorizadas:
-- o estado delas perdia-se e uma conta ativada voltava ao modelo antigo.
do $guard$
begin
  if exists (select 1 from public.episode_history_accounts) then
    raise exception 'episode_history_rollback_with_accounts' using errcode = '23514';
  end if;
end $guard$;

drop trigger items_episode_position_guard on public.items;
drop function public.items_episode_position_guard();

create or replace function public._episode_claim(
  p_batch_id uuid, p_uid uuid, p_item_id bigint, p_kind text, p_hash text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v public.episode_actions;
begin
  if p_batch_id is null then
    raise exception 'batch_required' using errcode = '22023';
  end if;
  insert into public.episode_actions (batch_id, user_id, item_id, kind, request_hash)
  values (p_batch_id, p_uid, p_item_id, p_kind, p_hash)
  on conflict (batch_id) do nothing;
  if found then
    return null;
  end if;
  select * into v from public.episode_actions where batch_id = p_batch_id;
  if v.user_id is distinct from p_uid or v.item_id is distinct from p_item_id
     or v.kind <> p_kind or v.request_hash <> p_hash or v.result is null then
    raise exception 'batch_conflict' using errcode = 'PT409';
  end if;
  return v.result || jsonb_build_object('replayed', true);
end $$;

create or replace function public.item_update(
  p_item_id     bigint,
  p_fields      jsonb default '{}',
  p_hours_delta numeric default 0,
  p_hours_set   numeric default null,
  p_hours_note  text default null,
  p_at          timestamptz default null,
  p_episodes    int default null,
  p_batch_id    uuid default null,
  p_watched     jsonb default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid     uuid := auth.uid();
  v_prev    public.items;
  v_new     public.items;
  v_allowed text[] := array[
    'status', 'current_page', 'current_season', 'current_episode', 'rating',
    'notes', 'synopsis', 'cover', 'is_series', 'total_episodes',
    'total_seasons', 'episodes_per_season', 'start_date', 'end_date',
    'steam_app_id', 'total_pages', 'ach_unlocked', 'ach_total',
    'manual_achievements', 'hidden_from_home'];
  v_key     text;
  v_cols    text;
  v_hours   numeric;
  v_at      timestamptz := coalesce(p_at, now());
  v_delta   numeric;
  v_logged  int := 0;
  v_left    numeric;
  v_hash    text;
  v_stored  jsonb;
  v_counts  int[];
  v_end     int;
  v_list    jsonb;
  v_when    record;
  v_batch   uuid;
  v_res     jsonb;
  v_out     jsonb;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;
  if p_episodes is not null and p_episodes < 0 then
    raise exception 'episodes_invalid' using errcode = '22023';
  end if;
  select * into v_prev from public.items
   where id = p_item_id and user_id = v_uid
   for update;
  if not found then
    raise exception 'item_not_found' using errcode = 'P0002';
  end if;
  if p_batch_id is not null then
    v_hash := md5(jsonb_build_object('fn', 'item_update', 'item', p_item_id,
      'fields', coalesce(p_fields, '{}'), 'hours_delta', p_hours_delta, 'hours_set', p_hours_set,
      'hours_note', p_hours_note, 'at', p_at, 'episodes', p_episodes, 'watched', p_watched)::text);
    v_stored := public._episode_claim(p_batch_id, v_uid, p_item_id,
      case when coalesce(p_episodes, 0) > 0 then 'mark' else 'move' end, v_hash);
    if v_stored is not null then
      return v_stored;
    end if;
  end if;

  p_fields := coalesce(p_fields, '{}');
  for v_key in select jsonb_object_keys(p_fields) loop
    if not v_key = any(v_allowed) then
      raise exception 'column_not_allowed: %', v_key;
    end if;
  end loop;

  select string_agg(format('%I', k), ', ') into v_cols
    from jsonb_object_keys(p_fields) as k;
  if v_cols is not null then
    execute format(
      'update public.items set (%1$s) = (select %1$s from jsonb_populate_record($1, $2)) where id = $3',
      v_cols)
      using v_prev, p_fields, p_item_id;
  end if;

  v_hours := coalesce(
    p_hours_set,
    case when coalesce(p_hours_delta, 0) <> 0
         then v_prev.hours_played + p_hours_delta end);
  update public.items
     set updated_at = now(),
         hours_played = case when v_hours is null then hours_played
                             else round(greatest(v_hours, 0), 2) end
   where id = p_item_id
  returning * into v_new;

  if v_new.current_page > v_prev.current_page then
    insert into public.activity_log (user_id, item_id, category, title, field, delta, note, created_at)
    values (v_uid, v_new.id, v_new.category, v_new.title,
            case when v_new.book_type = 'audiobook' then 'minutes' else 'pages' end,
            v_new.current_page - v_prev.current_page, null, v_at);
    v_logged := v_logged + 1;
  end if;

  v_delta := round((v_new.hours_played - v_prev.hours_played)::numeric, 2);
  if v_delta > 0 then
    if p_hours_note = 'steam' then
      v_left := public.steam_log_hours(v_new.id, v_delta, 'steam', v_at);
      if v_left > 0 then v_logged := v_logged + 1; end if;
    else
      insert into public.activity_log (user_id, item_id, category, title, field, delta, note, created_at)
      values (v_uid, v_new.id, v_new.category, v_new.title, 'hours', v_delta, p_hours_note, v_at);
      v_logged := v_logged + 1;
    end if;
  end if;

  if p_episodes is null then
    -- Apps publicadas: a diferenca de posicoes, agregada, como ate aqui (o
    -- trigger tira os episodios ja confirmados).
    if v_new.current_season is distinct from v_prev.current_season
       or v_new.current_episode is distinct from v_prev.current_episode then
      v_delta := public.item_absolute_episode(v_new.episodes_per_season, v_new.current_season, v_new.current_episode)
               - public.item_absolute_episode(v_prev.episodes_per_season, v_prev.current_season, v_prev.current_episode);
      if v_delta > 0 then
        insert into public.activity_log (user_id, item_id, category, title, field, delta, note, created_at)
        values (v_uid, v_new.id, v_new.category, v_new.title, 'episodes', v_delta,
                format('T%s E%s', v_new.current_season, v_new.current_episode), v_at);
        if found then v_logged := v_logged + 1; end if;
      end if;
    end if;
  elsif p_episodes > 0 then
    -- Os n episodios que acabam na posicao nova.
    v_counts := public._episode_counts(v_new.episodes_per_season);
    if (v_new.current_season <= coalesce(array_length(v_counts, 1), 0)
          and v_new.current_episode <= v_counts[v_new.current_season])
       or (v_new.current_episode = 0
          and v_new.current_season - 1 <= coalesce(array_length(v_counts, 1), 0)) then
      -- Com as contagens ate a temporada atual: em numeracao absoluta (pode
      -- atravessar temporadas, ex.: "marcar como vistos" ao mudar).
      v_end := public.item_absolute_episode(v_new.episodes_per_season, v_new.current_season,
                                            v_new.current_episode);
      if v_end >= p_episodes then
        select jsonb_agg(jsonb_build_object('s', x.season, 'e', x.episode) order by n)
          into v_list
          from generate_series(v_end - p_episodes + 1, v_end) n,
               lateral public.item_episode_at(v_new.episodes_per_season, n, v_new.current_season) x;
      end if;
    elsif v_new.current_episode >= p_episodes then
      -- Sem contagem da temporada atual: so dentro dela.
      select jsonb_agg(jsonb_build_object('s', v_new.current_season, 'e', n) order by n)
        into v_list
        from generate_series(v_new.current_episode - p_episodes + 1, v_new.current_episode) n;
    end if;
    if v_list is not null then
      v_list := public._episode_list(v_list);
    end if;
    if v_list is not null and jsonb_array_length(v_list) = p_episodes then
      v_batch := coalesce(p_batch_id, gen_random_uuid());
      if p_batch_id is null then
        insert into public.episode_actions (batch_id, user_id, item_id, kind, request_hash)
        values (v_batch, v_uid, p_item_id, 'mark', 'server');
      end if;
      select * into v_when from public._episode_when(
        p_watched, case when p_episodes = 1 then 'marked_at' else 'unknown' end, v_at);
      v_res := public._episode_insert(v_new, v_batch, v_list, false, 'app',
                                      v_when.w_basis, v_when.w_at, v_when.w_on, v_at);
      if (v_res ->> 'inserted')::int > 0 then v_logged := v_logged + 1; end if;
      update public.episode_actions
         set result = coalesce(result, '{}') || v_res,
             position_before = jsonb_build_object('s', v_prev.current_season, 'e', v_prev.current_episode),
             position_after = jsonb_build_object('s', v_new.current_season, 'e', v_new.current_episode)
       where batch_id = v_batch;
    else
      -- Nao se identificam: agregada, como hoje.
      insert into public.activity_log (user_id, item_id, category, title, field, delta, note, created_at)
      values (v_uid, v_new.id, v_new.category, v_new.title, 'episodes', p_episodes,
              format('T%s E%s', v_new.current_season, v_new.current_episode), v_at);
      if found then v_logged := v_logged + 1; end if;
    end if;
  end if;

  if v_new.status is distinct from v_prev.status then
    if v_new.status = 'in_progress' and v_prev.status = 'wishlist' then
      insert into public.activity_log (user_id, item_id, category, title, field, delta, note, created_at)
      values (v_uid, v_new.id, v_new.category, v_new.title, 'status', null, 'started', v_at);
      v_logged := v_logged + 1;
    elsif v_new.status in ('completed', 'abandoned') then
      insert into public.activity_log (user_id, item_id, category, title, field, delta, note, created_at)
      values (v_uid, v_new.id, v_new.category, v_new.title, 'status', null, v_new.status, v_at);
      v_logged := v_logged + 1;
    end if;
  end if;

  v_out := jsonb_build_object('item', to_jsonb(v_new), 'logged', v_logged);
  if v_res is not null then
    v_out := v_out || jsonb_build_object('episodes', v_res, 'batch', v_batch);
  end if;
  if p_batch_id is not null then
    update public.episode_actions
       set result = v_out,
           position_before = coalesce(position_before,
             jsonb_build_object('s', v_prev.current_season, 'e', v_prev.current_episode)),
           position_after = coalesce(position_after,
             jsonb_build_object('s', v_new.current_season, 'e', v_new.current_episode))
     where batch_id = p_batch_id;
  end if;
  return v_out;
end $$;

create or replace function public.history_move_day(
  p_item_id bigint,
  p_log_ids bigint[],
  p_days    int,
  p_from    timestamptz default null,
  p_to      timestamptz default null)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_shift interval := make_interval(days => p_days);
begin
  if auth.uid() is null then
    raise exception 'not_authenticated';
  end if;
  if p_days = 0 then
    return;
  end if;

  update public.episode_watches w
     set watched_at = w.watched_at + v_shift
    from public.activity_log a
   where a.id = any(p_log_ids)
     and a.user_id = auth.uid()
     and a.item_id = p_item_id
     and a.watch_batch = w.batch_id
     and w.rewatch = (a.field = 'episodes_rewatch')
     and w.watched_basis = 'marked_at';

  update public.activity_log
     set created_at = created_at + v_shift
   where id = any(p_log_ids)
     and user_id = auth.uid()
     and item_id = p_item_id;

  if p_from is not null and p_to is not null then
    update public.playtime_sessions
       set started_at = started_at + v_shift,
           ended_at   = ended_at + v_shift
     where user_id = auth.uid()
       and item_id = p_item_id
       and started_at >= p_from
       and started_at < p_to;
  end if;
end $$;

create or replace function public.activity_log_episode_guard()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_client  boolean := current_user in ('authenticated', 'anon');
  v_item    public.items;
  v_counts  int[];
  v_m       text[];
  v_end     int;
  v_dup     int;
begin
  if tg_op = 'UPDATE' then
    if v_client
       and (old.watch_batch is not null or new.watch_batch is not null
            or old.field = 'episodes_rewatch' or new.field = 'episodes_rewatch')
       and (new.watch_batch, new.field, new.delta, new.note, new.created_at, new.user_id)
           is distinct from
           (old.watch_batch, old.field, old.delta, old.note, old.created_at, old.user_id) then
      raise exception 'episode_history_protected' using errcode = '42501';
    end if;
    return new;
  end if;
  -- INSERT
  if v_client and (new.watch_batch is not null or new.field = 'episodes_rewatch') then
    raise exception 'episode_history_protected' using errcode = '42501';
  end if;
  if new.watch_batch is null and new.field = 'episodes'
     and coalesce(new.delta, 0) > 0 and new.item_id is not null then
    -- Como cliente, a RLS so deixa ver as series e os episodios do proprio.
    select * into v_item from public.items where id = new.item_id and user_id = new.user_id;
    v_m := regexp_match(coalesce(new.note, ''), '^T(\d+) E(\d+)$');
    if found and v_m is not null and exists (
         select 1 from public.episode_watches
          where item_id = new.item_id and state = 'active' and not rewatch) then
      v_counts := public._episode_counts(v_item.episodes_per_season);
      -- O intervalo (fim - delta, fim] em numeracao absoluta, se se puder
      -- converter; senao a linha fica como vem.
      if v_m[1]::int = 1 or coalesce(array_length(v_counts, 1), 0) >= v_m[1]::int - 1 then
        v_end := public.item_absolute_episode(v_item.episodes_per_season, v_m[1]::int, v_m[2]::int);
        select count(*) into v_dup
          from public.episode_watches w
         where w.item_id = new.item_id and w.state = 'active' and not w.rewatch and w.season >= 1
           and (w.season = 1 or coalesce(array_length(v_counts, 1), 0) >= w.season - 1)
           and public.item_absolute_episode(v_item.episodes_per_season, w.season, w.episode)
               between v_end - round(new.delta)::int + 1 and v_end;
        new.delta := new.delta - v_dup;
        if new.delta <= 0 then
          return null;
        end if;
      end if;
    end if;
  end if;
  return new;
end $$;

create or replace function public.activity_log_episode_deleted()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if old.watch_batch is not null then
    update public.episode_watches
       set state = 'removed', removed_at = now(), removed_reason = 'deleted'
     where batch_id = old.watch_batch and user_id = old.user_id and state = 'active'
       and rewatch = (old.field = 'episodes_rewatch');
  end if;
  return old;
end $$;

drop function public.episode_history_config();
drop function public._episode_client_state();
drop function public._episode_mutation_blocked(uuid);
drop function public._episode_state(uuid);
drop table public.episode_history_accounts, public.episode_history_switches;
drop function public.episode_history_accounts_guard();
