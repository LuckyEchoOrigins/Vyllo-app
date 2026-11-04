-- TV: historico por episodio (Etapa 2). NAO APLICADA: precisa de aprovacao
-- especifica, e o db push continua bloqueado pela reconciliacao de
-- 20260818000000 / 20261024000000. Substitui docs/tv_episode_p05.sql (que
-- nunca foi aplicada): sem "ponto alto".
--
-- Desenho e regras: docs/tv_episode_history.md. Validada num PostgreSQL
-- isolado com o esquema, as politicas, os grants e as funcoes de producao:
-- docs/tv_episode_history_run.mjs + docs/tv_episode_history_test.sql.
--
-- Corre numa transacao (o supabase db push ja o faz; a validacao tambem).
-- Nao toca em nenhuma linha existente: tabelas e funcoes novas, uma coluna
-- nova (null) no activity_log e um trigger. Uma segunda aplicacao falha
-- sem efeito (create table sem "if not exists").
--
-- Resumo:
-- - episode_actions: uma acao do utilizador (batch_id da app), com o pedido
--   (hash) e o resultado guardado, para reenvios idempotentes;
-- - episode_watches: um episodio marcado por linha; so se acrescenta;
--   corrigir/desfazer marca state = 'removed' (nunca se apaga);
-- - activity_log.watch_batch: a linha de atividade de uma acao nova; o
--   delta e sempre o numero de episodios ativos dessa acao;
-- - as escritas so por funcoes security definer; as apps antigas continuam
--   a escrever o registo agregado como hoje, sem duplicar o que ja esta
--   confirmado e sem poderem escrever no historico novo.

-- 1. Tabelas -------------------------------------------------------------------

create table public.episode_actions (
  batch_id        uuid primary key,
  user_id         uuid not null references auth.users (id) on delete cascade,
  item_id         bigint references public.items (id) on delete cascade,
  kind            text not null check (kind in ('mark', 'unmark', 'move', 'import')),
  -- md5 do pedido normalizado: o mesmo batch_id com outros dados e recusado.
  request_hash    text not null,
  position_before jsonb,
  position_after  jsonb,
  result          jsonb,
  created_at      timestamptz not null default now()
);
create index episode_actions_item on public.episode_actions (item_id);
create index episode_actions_user on public.episode_actions (user_id, created_at);

create table public.episode_watches (
  id             bigint generated always as identity primary key,
  user_id        uuid not null references auth.users (id) on delete cascade,
  item_id        bigint not null references public.items (id) on delete cascade,
  season         smallint not null check (season >= 0),      -- 0 = especiais
  episode        smallint not null check (episode >= 1),
  -- Quando viu: com hora (watched_at) OU so o dia (watched_on), nunca as
  -- duas; nenhuma = nao se sabe. Nunca se inventa uma hora.
  watched_at     timestamptz,
  watched_on     date,
  -- marked_at: a hora da marcacao ("+1" agora); declared: o utilizador
  -- escolheu; imported: veio de outro servico; unknown: nao se sabe.
  watched_basis  text not null
                   check (watched_basis in ('marked_at', 'declared', 'imported', 'unknown')),
  recorded_at    timestamptz not null default now(),         -- quando entrou na Vyllo
  source         text not null check (source in ('app', 'widget', 'web', 'trakt', 'import')),
  source_ref     text,                                       -- ex.: 'trakt:history:123'
  external_ids   jsonb,                                      -- ids do episodio
  rewatch        boolean not null default false,
  batch_id       uuid not null references public.episode_actions (batch_id) on delete cascade,
  -- pending: importado com duvida (ex.: possivel duplicado), fora das contas
  -- ate o utilizador decidir.
  state          text not null default 'active' check (state in ('active', 'removed', 'pending')),
  removed_at     timestamptz,
  removed_reason text check (removed_reason in ('undo', 'deleted', 'correction', 'duplicate')),
  removed_by     uuid,
  constraint episode_watches_one_date check (watched_at is null or watched_on is null),
  constraint episode_watches_basis check (
    case watched_basis
      when 'unknown' then watched_at is null and watched_on is null
      when 'marked_at' then watched_at is not null and watched_on is null
      else watched_at is not null or watched_on is not null
    end),
  constraint episode_watches_removed check (
    (state = 'removed') = (removed_at is not null)
    and (removed_at is null) = (removed_reason is null))
);
-- Uma so primeira visualizacao ativa por episodio (marcar outra vez nao faz
-- nada; dois dispositivos ao mesmo tempo nao duplicam).
create unique index episode_watches_first on public.episode_watches (item_id, season, episode)
  where state = 'active' and not rewatch;
-- Importar duas vezes nao duplica (tambem as removidas: a decisao fica).
create unique index episode_watches_source_ref on public.episode_watches (user_id, source, source_ref)
  where source_ref is not null;
create index episode_watches_item on public.episode_watches (item_id, season, episode);
create index episode_watches_batch on public.episode_watches (batch_id);
create index episode_watches_user_at on public.episode_watches (user_id, watched_at) where watched_at is not null;
create index episode_watches_user_on on public.episode_watches (user_id, watched_on) where watched_on is not null;

-- A linha de atividade de uma acao nova. Sem chave estrangeira: o
-- activity_log e escrito e apagado por apps antigas, e uma acao de
-- referencia nunca pode bloquear isso.
alter table public.activity_log add column watch_batch uuid;
create unique index activity_log_watch_batch on public.activity_log (watch_batch, field)
  where watch_batch is not null;
create index if not exists activity_log_item_field on public.activity_log (item_id, field);

-- 2. RLS e permissoes ----------------------------------------------------------

alter table public.episode_actions enable row level security;
alter table public.episode_watches enable row level security;
create policy "Utilizador le as suas acoes de episodios" on public.episode_actions
  for select to authenticated using (auth.uid() = user_id);
create policy "Utilizador le os seus episodios" on public.episode_watches
  for select to authenticated using (auth.uid() = user_id);
-- Sem politicas de escrita: so as funcoes abaixo escrevem. Os grants por
-- omissao do Supabase dao tudo a anon e authenticated: tiram-se.
revoke all on table public.episode_actions, public.episode_watches from public, anon, authenticated;
grant select on table public.episode_actions, public.episode_watches to authenticated;
grant all on table public.episode_actions, public.episode_watches to service_role;

-- 3. Ajudas internas -----------------------------------------------------------

-- O inverso de item_absolute_episode, agora tambem com 0 (nenhum visto):
-- desfazer o primeiro episodio de uma serie nova volta a T1 E0.
create or replace function public.item_episode_at(
  p_per_season text, p_absolute int, p_season int)
returns table (season int, episode int)
language plpgsql
immutable
as $$
declare
  v_counts int[];
  v_left   int := greatest(p_absolute, 0);
  v_i      int;
begin
  begin
    select array_agg(value::int order by n) into v_counts
      from jsonb_array_elements_text(nullif(p_per_season, '')::jsonb)
           with ordinality as t(value, n);
  exception when others then
    v_counts := null;
  end;
  if v_counts is null or array_length(v_counts, 1) is null then
    season := greatest(coalesce(p_season, 1), 1);
    episode := v_left;
    return next;
    return;
  end if;
  for v_i in 1 .. array_length(v_counts, 1) loop
    if v_left <= v_counts[v_i] or v_i = array_length(v_counts, 1) then
      season := v_i;
      episode := least(v_left, greatest(v_counts[v_i], 1));
      return next;
      return;
    end if;
    v_left := v_left - v_counts[v_i];
  end loop;
end $$;

-- As contagens por temporada (null se nao houver ou nao forem validas).
create or replace function public._episode_counts(p_per_season text)
returns int[]
language plpgsql
immutable
as $$
declare
  v int[];
begin
  select array_agg(value::int order by n) into v
    from jsonb_array_elements_text(nullif(p_per_season, '')::jsonb)
         with ordinality as t(value, n);
  return v;
exception when others then
  return null;
end $$;

-- Os episodios de um pedido: [{"s":1,"e":4}, ...] sem repetidos, por ordem.
-- Recusa listas vazias, com mais de 500, ou episodios invalidos.
create or replace function public._episode_list(p_episodes jsonb, p_min_season int default 1)
returns jsonb
language plpgsql
immutable
as $$
declare
  v_out jsonb;
  v_n   int;
begin
  if p_episodes is null or jsonb_typeof(p_episodes) <> 'array' then
    raise exception 'episodes_invalid' using errcode = '22023';
  end if;
  v_n := jsonb_array_length(p_episodes);
  if v_n < 1 or v_n > 500 then
    raise exception 'episodes_invalid' using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_episodes) x
     where not case
             when jsonb_typeof(x) = 'object' and jsonb_typeof(x -> 's') = 'number'
                  and jsonb_typeof(x -> 'e') = 'number' then
               (x ->> 's')::numeric = trunc((x ->> 's')::numeric)
               and (x ->> 'e')::numeric = trunc((x ->> 'e')::numeric)
               and (x ->> 's')::numeric between p_min_season and 999
               and (x ->> 'e')::numeric between 1 and 9999
             else false
           end) then
    raise exception 'episodes_invalid' using errcode = '22023';
  end if;
  select jsonb_agg(jsonb_build_object('s', s, 'e', e) order by s, e) into v_out
    from (select distinct (x ->> 's')::int as s, (x ->> 'e')::int as e
            from jsonb_array_elements(p_episodes) x) d;
  return v_out;
end $$;

-- Reclama um batch_id para uma acao. Devolve null se e novo (a linha fica
-- criada e o resultado e guardado no fim da mesma transacao), ou o
-- resultado guardado se e um reenvio do mesmo pedido. O mesmo batch_id com
-- outro utilizador, item, tipo ou pedido: erro PT409 (o PostgREST responde
-- 409), nunca um resultado errado em silencio. Duas sessoes com o mesmo
-- batch_id: a segunda espera pelo fim da primeira (chave primaria) e
-- recebe o resultado dela.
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

-- O delta das linhas de atividade de uma acao = os episodios ativos dela.
-- Sem nenhum, a linha sai. Corre depois de qualquer remocao.
create or replace function public._episode_batch_sync(p_batch_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_first   int;
  v_rewatch int;
begin
  select count(*) filter (where not rewatch), count(*) filter (where rewatch)
    into v_first, v_rewatch
    from public.episode_watches
   where batch_id = p_batch_id and state = 'active';
  if v_first = 0 then
    delete from public.activity_log where watch_batch = p_batch_id and field = 'episodes';
  else
    update public.activity_log set delta = v_first
     where watch_batch = p_batch_id and field = 'episodes' and delta is distinct from v_first;
  end if;
  if v_rewatch = 0 then
    delete from public.activity_log where watch_batch = p_batch_id and field = 'episodes_rewatch';
  else
    update public.activity_log set delta = v_rewatch
     where watch_batch = p_batch_id and field = 'episodes_rewatch' and delta is distinct from v_rewatch;
  end if;
end $$;

-- Insere os episodios de uma acao e as linhas de atividade dela. A data:
-- p_basis 'marked_at' (p_at), 'declared' (p_at com hora ou p_on so o dia),
-- 'unknown' (nenhuma). Com p_rewatch, um episodio sem primeira
-- visualizacao entra como primeira (e conta em "promoted").
create or replace function public._episode_insert(
  p_item public.items, p_batch_id uuid, p_list jsonb, p_rewatch boolean,
  p_source text, p_basis text, p_at timestamptz, p_on date, p_logged_at timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_x        jsonb;
  v_s        int;
  v_e        int;
  v_first    boolean;
  v_inserted int := 0;
  v_rewatch  int := 0;
  v_already  int := 0;
  v_promoted int := 0;
  v_last_s   int;
  v_last_e   int;
  v_rw_s     int;
  v_rw_e     int;
  v_wat      timestamptz := case when p_basis in ('marked_at', 'declared') then p_at end;
  v_won      date := case when p_basis = 'declared' and p_at is null then p_on end;
begin
  for v_x in select * from jsonb_array_elements(p_list) loop
    v_s := (v_x ->> 's')::int;
    v_e := (v_x ->> 'e')::int;
    v_first := not exists (
      select 1 from public.episode_watches
       where item_id = p_item.id and season = v_s and episode = v_e
         and state = 'active' and not rewatch);
    if p_rewatch and not v_first then
      insert into public.episode_watches
        (user_id, item_id, season, episode, watched_at, watched_on, watched_basis,
         source, rewatch, batch_id)
      values (p_item.user_id, p_item.id, v_s, v_e, v_wat, v_won, p_basis,
              p_source, true, p_batch_id);
      v_rewatch := v_rewatch + 1;
      v_rw_s := v_s; v_rw_e := v_e;
    else
      insert into public.episode_watches
        (user_id, item_id, season, episode, watched_at, watched_on, watched_basis,
         source, rewatch, batch_id)
      values (p_item.user_id, p_item.id, v_s, v_e, v_wat, v_won, p_basis,
              p_source, false, p_batch_id)
      on conflict (item_id, season, episode) where state = 'active' and not rewatch
      do nothing;
      if found then
        v_inserted := v_inserted + 1;
        v_last_s := v_s; v_last_e := v_e;
        if p_rewatch then v_promoted := v_promoted + 1; end if;
      else
        v_already := v_already + 1;
      end if;
    end if;
  end loop;

  if v_inserted > 0 then
    insert into public.activity_log
      (user_id, item_id, category, title, field, delta, note, created_at, watch_batch)
    values (p_item.user_id, p_item.id, p_item.category, p_item.title, 'episodes',
            v_inserted, format('T%s E%s', v_last_s, v_last_e), p_logged_at, p_batch_id);
  end if;
  if v_rewatch > 0 then
    insert into public.activity_log
      (user_id, item_id, category, title, field, delta, note, created_at, watch_batch)
    values (p_item.user_id, p_item.id, p_item.category, p_item.title, 'episodes_rewatch',
            v_rewatch, format('T%s E%s', v_rw_s, v_rw_e), p_logged_at, p_batch_id);
  end if;
  return jsonb_build_object('inserted', v_inserted, 'rewatches', v_rewatch,
                            'already', v_already, 'promoted', v_promoted);
end $$;

-- A data declarada de um pedido: {"basis":"marked_at"} | {"basis":"unknown"}
-- | {"basis":"declared","at":"2026-11-01T21:30:00Z"} | {"basis":"declared",
-- "on":"2026-11-01"}. Devolve (basis, at, on); recusa o resto e o futuro.
create or replace function public._episode_when(p_watched jsonb, p_default text, p_at timestamptz)
returns table (w_basis text, w_at timestamptz, w_on date)
language plpgsql
stable
as $$
begin
  w_basis := coalesce(p_watched ->> 'basis', p_default);
  if w_basis = 'marked_at' then
    w_at := p_at;
  elsif w_basis = 'unknown' then
    null;
  elsif w_basis = 'declared' then
    if (p_watched ? 'at') = (p_watched ? 'on') then
      raise exception 'watched_invalid' using errcode = '22023';
    end if;
    begin
      w_at := (p_watched ->> 'at')::timestamptz;
      w_on := (p_watched ->> 'on')::date;
    exception when others then
      raise exception 'watched_invalid' using errcode = '22023';
    end;
    if w_at > now() + interval '1 day' or w_on > current_date + 1 then
      raise exception 'watched_in_future' using errcode = '22023';
    end if;
  else
    raise exception 'watched_invalid' using errcode = '22023';
  end if;
  return next;
end $$;

-- 4. O activity_log: protecao e apps antigas -----------------------------------
--
-- A politica do activity_log ("for all", auth.uid() = user_id) deixa o dono
-- inserir, mudar e apagar as suas linhas diretamente (PostgREST, GraphQL).
-- A confianca vem do PAPEL que executa, que um cliente nao muda: um pedido
-- de uma app corre como 'authenticated' (ou 'anon'); dentro das funcoes
-- security definer deste ficheiro, como o dono delas (postgres). Nao ha
-- variaveis de sessao nem outra "autorizacao" que se possa falsificar.
--
-- Um cliente (authenticated/anon):
-- - nao insere linhas ligadas (watch_batch) nem 'episodes_rewatch';
-- - nao muda, numa linha ligada ou de revisualizacao, watch_batch, field,
--   delta, note, created_at nem user_id (o item_id e o title sim: o
--   ON DELETE SET NULL de items e a juncao de jogos do Playtime);
-- - nao transforma uma linha qualquer em ligada ou em 'episodes_rewatch'.
-- Toda a gente (clientes e funcoes): um INSERT de episodios agregados (apps
-- antigas, item_update sem p_episodes) perde os episodios do intervalo da
-- nota ja confirmados; se nao sobrar nenhum, a linha nao entra.
-- DELETE de uma linha ligada (pelo dono, por uma funcao ou por uma app
-- antiga): os episodios ativos dela saem ('deleted'), noutro trigger.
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

-- Depois de apagar uma linha ligada: os episodios dela saem. So corre como
-- trigger (uma funcao de trigger nao se chama diretamente), e so mexe na
-- acao da linha que a RLS ja deixou apagar.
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

drop trigger if exists activity_log_episode_guard on public.activity_log;
create trigger activity_log_episode_guard
  before insert or update on public.activity_log
  for each row execute function public.activity_log_episode_guard();
drop trigger if exists activity_log_episode_deleted on public.activity_log;
create trigger activity_log_episode_deleted
  after delete on public.activity_log
  for each row execute function public.activity_log_episode_deleted();

-- 5. Funcoes publicas ----------------------------------------------------------

-- Marcar episodios explicitos (a app nova: "+1", "marcar estes", "Revi").
-- p_fields: o que muda no item ao mesmo tempo (posicao, estado, datas), pelo
-- item_update (sem registo de posicao). Devolve {inserted, rewatches,
-- already, promoted, batch, item}; um reenvio devolve o mesmo, com
-- replayed = true.
create or replace function public.episode_mark(
  p_item_id  bigint,
  p_batch_id uuid,
  p_episodes jsonb,
  p_watched  jsonb default null,
  p_rewatch  boolean default false,
  p_source   text default 'app',
  p_fields   jsonb default '{}',
  p_at       timestamptz default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid    uuid := auth.uid();
  v_item   public.items;
  v_list   jsonb;
  v_hash   text;
  v_stored jsonb;
  v_when   record;
  v_at     timestamptz := coalesce(p_at, now());
  v_res    jsonb;
  v_before jsonb;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;
  if p_source not in ('app', 'widget', 'web') then
    raise exception 'source_invalid' using errcode = '22023';
  end if;
  v_list := public._episode_list(p_episodes);
  select * into v_when from public._episode_when(
    p_watched, case when jsonb_array_length(v_list) = 1 then 'marked_at' else 'unknown' end, v_at);
  v_hash := md5(jsonb_build_object(
    'fn', 'episode_mark', 'item', p_item_id, 'episodes', v_list,
    'watched', coalesce(p_watched, '{}'), 'at', p_at,
    'rewatch', coalesce(p_rewatch, false), 'source', p_source,
    'fields', coalesce(p_fields, '{}'))::text);

  select * into v_item from public.items
   where id = p_item_id and user_id = v_uid
   for update;
  if not found then
    raise exception 'item_not_found' using errcode = 'P0002';
  end if;
  if v_item.category <> 'film' or not coalesce(v_item.is_series, false) then
    raise exception 'not_a_series' using errcode = '22023';
  end if;
  v_stored := public._episode_claim(p_batch_id, v_uid, p_item_id, 'mark', v_hash);
  if v_stored is not null then
    return v_stored;
  end if;

  v_before := jsonb_build_object('s', v_item.current_season, 'e', v_item.current_episode);
  v_res := public._episode_insert(v_item, p_batch_id, v_list, coalesce(p_rewatch, false),
                                  p_source, v_when.w_basis, v_when.w_at, v_when.w_on, v_at);
  if coalesce(p_fields, '{}') <> '{}' then
    perform public.item_update(p_item_id, p_fields, 0, null, null, v_at, 0);
  end if;
  select * into v_item from public.items where id = p_item_id;
  v_res := v_res || jsonb_build_object('batch', p_batch_id, 'item', to_jsonb(v_item));
  update public.episode_actions
     set result = v_res, position_before = v_before,
         position_after = jsonb_build_object('s', v_item.current_season, 'e', v_item.current_episode)
   where batch_id = p_batch_id;
  return v_res;
end $$;

-- Desmarcar episodios (correcao). Sai a primeira visualizacao ativa de cada
-- um (ou, com p_rewatch, a revisualizacao ativa mais recente); as linhas de
-- atividade das acoes afetadas ficam com o delta certo (ou saem). A posicao
-- nao muda.
create or replace function public.episode_unmark(
  p_item_id  bigint,
  p_batch_id uuid,
  p_episodes jsonb,
  p_rewatch  boolean default false,
  p_reason   text default 'correction')
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid     uuid := auth.uid();
  v_item    public.items;
  v_list    jsonb;
  v_hash    text;
  v_stored  jsonb;
  v_x       jsonb;
  v_id      bigint;
  v_batch   uuid;
  v_batches uuid[] := '{}';
  v_removed int := 0;
  v_missing int := 0;
  v_res     jsonb;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;
  if p_reason not in ('correction', 'duplicate') then
    raise exception 'reason_invalid' using errcode = '22023';
  end if;
  v_list := public._episode_list(p_episodes, 0);
  v_hash := md5(jsonb_build_object('fn', 'episode_unmark', 'item', p_item_id,
    'episodes', v_list, 'rewatch', coalesce(p_rewatch, false), 'reason', p_reason)::text);
  select * into v_item from public.items
   where id = p_item_id and user_id = v_uid
   for update;
  if not found then
    raise exception 'item_not_found' using errcode = 'P0002';
  end if;
  v_stored := public._episode_claim(p_batch_id, v_uid, p_item_id, 'unmark', v_hash);
  if v_stored is not null then
    return v_stored;
  end if;

  for v_x in select * from jsonb_array_elements(v_list) loop
    select id, batch_id into v_id, v_batch
      from public.episode_watches
     where item_id = p_item_id and season = (v_x ->> 's')::int and episode = (v_x ->> 'e')::int
       and state = 'active' and rewatch = coalesce(p_rewatch, false)
     order by recorded_at desc, id desc
     limit 1;
    if v_id is null then
      v_missing := v_missing + 1;
      continue;
    end if;
    update public.episode_watches
       set state = 'removed', removed_at = now(), removed_reason = p_reason,
           removed_by = p_batch_id
     where id = v_id;
    v_removed := v_removed + 1;
    if not v_batch = any(v_batches) then
      v_batches := v_batches || v_batch;
    end if;
    v_id := null;
  end loop;
  foreach v_batch in array v_batches loop
    perform public._episode_batch_sync(v_batch);
  end loop;
  v_res := jsonb_build_object('removed', v_removed, 'not_marked', v_missing, 'batch', p_batch_id);
  update public.episode_actions set result = v_res where batch_id = p_batch_id;
  return v_res;
end $$;

-- item_update: o mesmo de 20261017000000 (apps publicadas: chamadas sem os
-- parametros novos resolvem para esta, com p_episodes null), mais:
-- - p_episodes null: como hoje (a diferenca de posicoes, agregada); o
--   trigger tira o que ja esta confirmado;
-- - p_episodes = 0: so a posicao, nada no registo (navegar, corrigir,
--   metadados, "So mudar de temporada"); com p_batch_id fica a acao 'move'
--   (o salto fica registado: de onde para onde);
-- - p_episodes = n > 0: os n episodios que acabam na posicao nova (numa
--   posicao E0, no fim da temporada anterior) sao identificados e marcados
--   como no episode_mark; se as contagens nao permitirem identifica-los,
--   fica uma linha agregada, como hoje.
-- - p_watched: a data (ver _episode_when); por omissao a hora da marcacao
--   com 1 episodio, desconhecida com varios.
drop function if exists public.item_update(bigint, jsonb, numeric, numeric, text, timestamptz);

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

-- Desfazer (historico do item, heatmap): o de 20261018000000, mais as
-- linhas ligadas a episodios: os episodios ativos dessa acao saem
-- (removed_reason 'undo'), a linha sai, e a posicao volta a de antes da
-- acao so se nao mudou desde ela. As linhas agregadas recuam a posicao como
-- ate aqui.
create or replace function public.activity_revert(p_log_ids bigint[])
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid      uuid := auth.uid();
  v_item_id  bigint;
  v_item     public.items;
  v_pages    numeric;
  v_hours    numeric;
  v_episodes numeric;
  v_notes    text[];
  v_page     int;
  v_status   text;
  v_start    text;
  v_end      text;
  v_abs      int;
  v_season   int;
  v_episode  int;
  v_total    int;
  v_result   jsonb := '[]';
  v_link     record;
  v_action   public.episode_actions;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;

  for v_item_id in
    select distinct item_id from public.activity_log
     where id = any(coalesce(p_log_ids, '{}')) and user_id = v_uid and item_id is not null
  loop
    select * into v_item from public.items
     where id = v_item_id and user_id = v_uid
     for update;
    if not found then continue; end if;

    select coalesce(sum(delta) filter (where field in ('pages', 'minutes') and delta > 0), 0),
           coalesce(sum(delta) filter (where field = 'hours' and note is null and delta > 0), 0),
           coalesce(sum(delta) filter (where field = 'episodes' and delta > 0 and watch_batch is null), 0),
           coalesce(array_agg(note) filter (where field = 'status'), '{}')
      into v_pages, v_hours, v_episodes, v_notes
      from public.activity_log
     where id = any(p_log_ids) and user_id = v_uid and item_id = v_item_id;

    v_page := greatest(v_item.current_page - round(v_pages)::int, 0);
    v_status := v_item.status;
    v_start := v_item.start_date;
    v_end := v_item.end_date;
    v_season := v_item.current_season;
    v_episode := v_item.current_episode;

    if v_episodes > 0 then
      v_abs := public.item_absolute_episode(v_item.episodes_per_season, v_item.current_season, v_item.current_episode)
             - round(v_episodes)::int;
      select e.season, e.episode into v_season, v_episode
        from public.item_episode_at(v_item.episodes_per_season, v_abs, v_item.current_season) as e;
    end if;

    -- As acoes de episodios: os episodios saem e, se a posicao for ainda a
    -- que a acao deixou, volta a de antes.
    for v_link in
      select distinct watch_batch, field from public.activity_log
       where id = any(p_log_ids) and user_id = v_uid and item_id = v_item_id
         and watch_batch is not null
    loop
      update public.episode_watches
         set state = 'removed', removed_at = now(), removed_reason = 'undo'
       where batch_id = v_link.watch_batch and state = 'active'
         and rewatch = (v_link.field = 'episodes_rewatch');
      if v_link.field = 'episodes' then
        select * into v_action from public.episode_actions where batch_id = v_link.watch_batch;
        if v_action.position_before is not null
           and v_action.position_after = jsonb_build_object('s', v_season, 'e', v_episode) then
          v_season := (v_action.position_before ->> 's')::int;
          v_episode := (v_action.position_before ->> 'e')::int;
        end if;
      end if;
    end loop;

    if 'completed' = any(v_notes) and v_status = 'completed' then
      v_status := 'in_progress';
      v_end := null;
    end if;
    if 'abandoned' = any(v_notes) and v_status = 'abandoned' then
      v_status := 'in_progress';
    end if;
    if 'started' = any(v_notes) and v_status = 'in_progress' then
      v_status := 'wishlist';
      v_start := null;
    end if;

    if v_item.category = 'book' and v_pages > 0 then
      v_total := case when v_item.book_type = 'audiobook' then v_item.audio_duration_minutes else v_item.total_pages end;
      if v_page <= 0 then
        v_status := 'wishlist';
      elsif v_status = 'completed' and v_total is not null and v_page < v_total then
        v_status := 'in_progress';
        v_end := null;
      end if;
    end if;

    update public.items
       set current_page = v_page,
           hours_played = round(greatest(hours_played - v_hours, 0)::numeric, 2),
           current_season = v_season,
           current_episode = v_episode,
           status = v_status,
           start_date = v_start,
           end_date = v_end,
           updated_at = now()
     where id = v_item_id
    returning * into v_item;

    -- As linhas desfeitas saem do registo; as da Steam e do PC ficam.
    delete from public.activity_log
     where id = any(p_log_ids) and user_id = v_uid and item_id = v_item_id
       and not (field = 'hours' and coalesce(note, '') in ('steam', 'steam_import', 'playtime'));

    v_result := v_result || jsonb_build_array(to_jsonb(v_item));
  end loop;

  return v_result;
end $$;

-- Mudar o dia de uma linha do historico: o de 20261015000000, mais os
-- episodios ligados. So muda a data que veio da propria marcacao
-- (watched_basis 'marked_at'); uma data declarada, importada (Trakt) ou
-- desconhecida nunca e reescrita, e o recorded_at nunca muda.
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

-- activity_delete (20261016000000) fica igual: o trigger tira os episodios
-- das linhas ligadas que apaga ('deleted'); a posicao nao muda.

-- 6. Permissoes das funcoes ----------------------------------------------------

revoke all on function public._episode_counts(text) from public, anon;
grant execute on function public._episode_counts(text) to authenticated;
revoke all on function public._episode_list(jsonb, int) from public, anon, authenticated;
revoke all on function public._episode_claim(uuid, uuid, bigint, text, text) from public, anon, authenticated;
revoke all on function public._episode_batch_sync(uuid) from public, anon, authenticated;
revoke all on function public._episode_insert(public.items, uuid, jsonb, boolean, text, text, timestamptz, date, timestamptz) from public, anon, authenticated;
revoke all on function public._episode_when(jsonb, text, timestamptz) from public, anon, authenticated;
revoke all on function public.activity_log_episode_guard() from public, anon, authenticated;
revoke all on function public.activity_log_episode_deleted() from public, anon, authenticated;
revoke all on function public.item_episode_at(text, int, int) from public, anon;
grant execute on function public.item_episode_at(text, int, int) to authenticated;
revoke all on function public.episode_mark(bigint, uuid, jsonb, jsonb, boolean, text, jsonb, timestamptz) from public, anon;
grant execute on function public.episode_mark(bigint, uuid, jsonb, jsonb, boolean, text, jsonb, timestamptz) to authenticated;
revoke all on function public.episode_unmark(bigint, uuid, jsonb, boolean, text) from public, anon;
grant execute on function public.episode_unmark(bigint, uuid, jsonb, boolean, text) to authenticated;
revoke all on function public.item_update(bigint, jsonb, numeric, numeric, text, timestamptz, int, uuid, jsonb) from public, anon;
grant execute on function public.item_update(bigint, jsonb, numeric, numeric, text, timestamptz, int, uuid, jsonb) to authenticated;
revoke all on function public.activity_revert(bigint[]) from public, anon;
grant execute on function public.activity_revert(bigint[]) to authenticated;
revoke all on function public.history_move_day(bigint, bigint[], int, timestamptz, timestamptz) from public, anon;
grant execute on function public.history_move_day(bigint, bigint[], int, timestamptz, timestamptz) to authenticated;

-- Reverter (numa transacao). As linhas do activity_log escritas pelo
-- caminho novo tem o formato antigo ('episodes', delta, nota "T{s} E{e}"):
-- Estatisticas, Wrapped, heatmap e website continuam certos. As
-- 'episodes_rewatch' saem (os leitores antigos ja as ignoravam). O detalhe
-- por episodio (as duas tabelas) perde-se: so se apaga com decisao
-- explicita.
-- drop trigger if exists activity_log_episode_guard on public.activity_log;
-- drop trigger if exists activity_log_episode_deleted on public.activity_log;
-- drop function if exists public.activity_log_episode_guard();
-- drop function if exists public.activity_log_episode_deleted();
-- delete from public.activity_log where field = 'episodes_rewatch';
-- drop function if exists public.episode_mark(bigint, uuid, jsonb, jsonb, boolean, text, jsonb, timestamptz);
-- drop function if exists public.episode_unmark(bigint, uuid, jsonb, boolean, text);
-- drop function if exists public.item_update(bigint, jsonb, numeric, numeric, text, timestamptz, int, uuid, jsonb);
-- drop function if exists public._episode_insert(public.items, uuid, jsonb, boolean, text, text, timestamptz, date, timestamptz);
-- drop function if exists public._episode_when(jsonb, text, timestamptz);
-- drop function if exists public._episode_batch_sync(uuid);
-- drop function if exists public._episode_claim(uuid, uuid, bigint, text, text);
-- drop function if exists public._episode_list(jsonb, int);
-- drop function if exists public._episode_counts(text);
-- drop index if exists public.activity_log_watch_batch;
-- alter table public.activity_log drop column if exists watch_batch;
-- drop table if exists public.episode_watches;
-- drop table if exists public.episode_actions;
-- e voltar a correr item_update (20261017000000), activity_revert e
-- item_episode_at (20261018000000) e history_move_day (20261015000000).
