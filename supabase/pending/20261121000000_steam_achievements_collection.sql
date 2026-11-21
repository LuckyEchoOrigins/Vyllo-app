-- Achievement Tracker, fase 2C: leituras da interface (colecao global, resumo,
-- jogos) e a escolha dos jogos da importacao/atualizacao manual. Por cima da
-- 2A e da 2B. SO STAGING ate aprovacao.
--
-- Leituras: security invoker (RLS do proprio utilizador, auth.uid()). Pesquisa,
-- filtros, ordenacao e contagens correm sobre o conjunto completo sincronizado
-- no servidor; a app so recebe a pagina pedida (com o total que corresponde).
-- So jogos com dados do jogador (total > 0, gravado numa resposta ok): um jogo
-- ainda por importar nao aparece como "tudo bloqueado".
-- Ocultas por desbloquear: sem nome nem descricao (e a pesquisa nao as
-- encontra pelo nome). Retiradas do jogo: so se desbloqueadas.

-- ── Resumo ──────────────────────────────────────────────────────────────────
-- Conquistas raras: desbloqueadas com <= 15 % na Steam (escalas vyllo_v1
-- ultra_rare + very_rare). Jogos a 100 %: todas as atuais desbloqueadas.
create function public.steam_achievement_summary()
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  with g as (
    select g.app_id, g.status,
           (select count(*) from steam_achievements a
             where a.app_id = g.app_id and a.removed_at is null) total,
           (select count(*) from steam_user_achievements u
              join steam_achievements a using (app_id, api_name)
             where u.user_id = g.user_id and u.app_id = g.app_id
               and u.relocked_at is null and a.removed_at is null) unlocked
      from steam_user_games g
     where g.user_id = (select auth.uid()) and g.total > 0),
  u as (
    select a.global_percent
      from steam_user_achievements u
      join steam_achievements a using (app_id, api_name)
     where u.user_id = (select auth.uid()) and u.relocked_at is null)
  select jsonb_build_object(
    'unlocked', (select count(*) from u),
    'total', (select coalesce(sum(total), 0) from g),
    'rare', (select count(*) from u where global_percent <= 15),
    'perfect_games', (select count(*) from g where total > 0 and unlocked >= total),
    'games', (select count(*) from g),
    'dated', (select count(*) from steam_user_achievements x
               where x.user_id = (select auth.uid()) and x.relocked_at is null and x.unlocked_at is not null));
$$;

-- ── Colecao global (paginada) ───────────────────────────────────────────────
-- p_state: all | unlocked | locked. p_max_percent: 5, 15, 35 (escalas Vyllo,
-- cumulativas) ou null. p_sort: recent | oldest | rarest | common | game.
-- Datas: desbloqueadas com data, depois desbloqueadas sem data, depois
-- bloqueadas. Raridade desconhecida vai sempre para o fim. Desempate estavel
-- (app_id, api_name) para as paginas nunca se baralharem.
create function public.steam_achievement_collection(
  p_lang text,
  p_search text default null,
  p_state text default 'all',
  p_app_id integer default null,
  p_max_percent numeric default null,
  p_sort text default 'recent',
  p_limit integer default 50,
  p_offset integer default 0)
returns table (
  app_id integer, game_name text, api_name text, name text, description text,
  text_lang text, hidden boolean, icon text, unlocked boolean,
  unlocked_at timestamptz, global_percent numeric, vyllo_rarity text,
  total_count bigint)
language sql
stable
security invoker
set search_path = public
as $$
  with base as (
    select a.app_id, s.name game_name, a.api_name, a.hidden, a.icon, a.icon_gray,
           a.global_percent,
           (u.api_name is not null and u.relocked_at is null) got,
           u.unlocked_at u_at,
           case when a.texts ? p_lang then p_lang
                when a.texts ? 'english' then 'english' end lang,
           a.texts
      from steam_user_games g
      join steam_achievements a on a.app_id = g.app_id
      left join steam_apps s on s.app_id = g.app_id
      left join steam_user_achievements u
        on u.user_id = g.user_id and u.app_id = a.app_id and u.api_name = a.api_name
     where g.user_id = (select auth.uid()) and g.total > 0
       and (a.removed_at is null or (u.api_name is not null and u.relocked_at is null))),
  shown as (
    select b.*,
           case when b.hidden and not b.got then null
                else coalesce(b.texts -> b.lang ->> 'name', b.api_name) end v_name,
           case when b.hidden and not b.got then null
                else b.texts -> b.lang ->> 'description' end v_desc
      from base b),
  hit as (
    select s.*, count(*) over () n
      from shown s
     where (p_state is null or p_state = 'all'
            or (p_state = 'unlocked' and s.got)
            or (p_state = 'locked' and not s.got))
       and (p_app_id is null or s.app_id = p_app_id)
       and (p_max_percent is null or s.global_percent <= p_max_percent)
       and (coalesce(btrim(p_search), '') = ''
            or s.v_name ilike '%' || replace(replace(replace(btrim(p_search), '\', '\\'), '%', '\%'), '_', '\_') || '%'
            or s.game_name ilike '%' || replace(replace(replace(btrim(p_search), '\', '\\'), '%', '\%'), '_', '\_') || '%'))
  select h.app_id, h.game_name, h.api_name, h.v_name, h.v_desc,
         coalesce(h.lang, 'api_name'), h.hidden,
         case when h.got then h.icon else coalesce(h.icon_gray, h.icon) end,
         h.got, case when h.got then h.u_at end, h.global_percent,
         case when h.global_percent is null then null
              when h.global_percent <= 5 then 'ultra_rare'
              when h.global_percent <= 15 then 'very_rare'
              when h.global_percent <= 35 then 'rare'
              when h.global_percent <= 65 then 'uncommon'
              else 'common' end,
         h.n
    from hit h
   order by
     case when p_sort in ('recent', 'oldest') then not h.got end,
     case when p_sort in ('recent', 'oldest') then h.u_at is null end,
     case when p_sort = 'recent' then h.u_at end desc,
     case when p_sort = 'oldest' then h.u_at end asc,
     case when p_sort = 'rarest' then h.global_percent end asc nulls last,
     case when p_sort = 'common' then h.global_percent end desc nulls last,
     case when p_sort = 'game' then lower(h.game_name) end asc nulls last,
     case when p_sort = 'game' then not h.got end,
     case when p_sort = 'game' then h.u_at end desc nulls last,
     h.app_id, h.api_name
   limit greatest(1, least(p_limit, 200))
  offset greatest(0, p_offset);
$$;

-- ── Jogos (filtro, detalhe, estado por jogo) ────────────────────────────────
-- Contagens ao vivo (conquistas retiradas nao contam). p_app_id: so esse.
create function public.steam_achievement_games(p_app_id integer default null)
returns table (
  app_id integer, name text, status text, unlocked bigint, total bigint,
  checked_at timestamptz, last_ok_at timestamptz, next_check_at timestamptz,
  last_error text, owned boolean)
language sql
stable
security invoker
set search_path = public
as $$
  select g.app_id, s.name, g.status,
         (select count(*) from steam_user_achievements u
            join steam_achievements a using (app_id, api_name)
           where u.user_id = g.user_id and u.app_id = g.app_id
             and u.relocked_at is null and a.removed_at is null),
         case when g.total > 0 then
           (select count(*) from steam_achievements a where a.app_id = g.app_id and a.removed_at is null)
         else 0 end,
         g.checked_at, g.last_ok_at, g.next_check_at, g.last_error, g.owned
    from steam_user_games g
    left join steam_apps s on s.app_id = g.app_id
   where g.user_id = (select auth.uid())
     and (p_app_id is null or g.app_id = p_app_id)
   order by lower(s.name) nulls last, g.app_id;
$$;

grant execute on function public.steam_achievement_summary(),
  public.steam_achievement_collection(text, text, text, integer, numeric, text, integer, integer),
  public.steam_achievement_games(integer)
  to authenticated;
revoke execute on function public.steam_achievement_summary(),
  public.steam_achievement_collection(text, text, text, integer, numeric, text, integer, integer),
  public.steam_achievement_games(integer)
  from public, anon;

-- ── Importacao / atualizacao manual: que jogos ──────────────────────────────
-- Por ordem: por importar, erro com o recuo vencido, e (com p_refresh, a
-- "atualizacao manual") jogos com atividade desde a ultima vez (minutos da
-- Steam ou horas da colecao mudaram), vistos ha mais de 15 min. Nunca
-- reservados, nem fora da colecao e da biblioteca Steam.
create function public.steam_import_candidates(p_user uuid, p_limit integer, p_refresh boolean)
returns table (app_id integer, failures integer, reason text)
language sql
stable
security definer
set search_path = public
as $$
  with c as (
    select g.app_id, g.failures, g.next_check_at,
           case
             when g.status = 'pending' then 'import'
             when g.status = 'error' and g.next_check_at <= now() then 'retry'
             when p_refresh and g.status in ('ok', 'none', 'private')
                  and (g.checked_at is null or g.checked_at < now() - interval '15 minutes')
                  and ((g.playtime_minutes is not null and g.playtime_minutes is distinct from g.minutes_seen)
                       or (h.in_collection and h.hours is distinct from g.hours_seen))
               then 'activity'
           end reason
      from steam_user_games g
      left join lateral (
        select max(round(i.hours_played::numeric, 2)) hours, count(*) > 0 in_collection
          from items i
         where i.user_id = g.user_id and i.category = 'game' and i.steam_app_id = g.app_id
      ) h on true
     where g.user_id = p_user
       and (g.lock_until is null or g.lock_until < now())
       and (h.in_collection or g.owned is not false))
  select c.app_id, c.failures, c.reason
    from c
   where c.reason is not null
   order by (c.reason = 'import') desc, (c.reason = 'retry') desc, c.next_check_at, c.app_id
   limit greatest(1, least(p_limit, 100));
$$;
revoke all on function public.steam_import_candidates(uuid, integer, boolean) from public, anon, authenticated;
grant execute on function public.steam_import_candidates(uuid, integer, boolean) to service_role;
-- (Sem indices novos: as chaves primarias (user_id, app_id[, api_name]) servem
-- todas as leituras por utilizador.)
