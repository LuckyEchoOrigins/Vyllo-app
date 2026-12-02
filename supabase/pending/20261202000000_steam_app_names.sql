-- Achievement Tracker: nomes dos jogos. SO STAGING ate aprovacao (por cima de
-- 2A, 2B e 2C).
--
-- Encontrado no teste real (2026-12-02): o nome que vem no esquema de
-- conquistas (GetSchemaForGame.gameName) pode ser um nome de codigo
-- ("Kraken" no Shadow of War), de outra edicao ("Rocket League BETA") ou
-- vazio (Dishonored). O nome da loja vem na biblioteca (GetOwnedGames com
-- include_appinfo) e passa a ter prioridade; o do esquema so entra quando o
-- jogo ainda nao tem nome.

-- Nomes da loja: [{app_id, name}]. Cria o jogo no catalogo se ainda nao
-- existe (o esquema e lido depois, como sempre). Devolve quantos mudaram.
create function public.steam_save_app_names(p_names jsonb)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  insert into steam_apps as s (app_id, name)
  select distinct on ((e->>'app_id')::integer) (e->>'app_id')::integer, left(btrim(e->>'name'), 200)
    from jsonb_array_elements(coalesce(p_names, '[]'::jsonb)) e
   where (e->>'app_id') ~ '^[0-9]{1,9}$' and (e->>'app_id')::integer > 0
     and coalesce(btrim(e->>'name'), '') <> ''
  on conflict (app_id) do update
     set name = excluded.name
   where s.name is distinct from excluded.name;
  get diagnostics v_count = row_count;
  return v_count;
end $$;

revoke all on function public.steam_save_app_names(jsonb) from public, anon, authenticated;
grant execute on function public.steam_save_app_names(jsonb) to service_role;

-- O esquema ja nao substitui um nome que exista (o da loja).
create or replace function public.steam_save_schema(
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
  values (p_app_id, nullif(btrim(p_name), ''), case when v_count > 0 then 'ok' else 'none' end,
          jsonb_build_object(p_lang, now()), now())
  on conflict (app_id) do update
     set name = case when coalesce(steam_apps.name, '') = '' and p_lang = 'english'
                          and coalesce(btrim(excluded.name), '') <> ''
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
