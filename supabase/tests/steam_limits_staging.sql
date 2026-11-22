-- Limites reais do Achievement Tracker no Postgres do STAGING, numa transacao
-- que nunca e confirmada (sem "commit": ao fechar a ligacao, tudo volta atras;
-- nada fica gravado, nem a conta de teste nem o orcamento do dia).
-- Correr so numa pasta ligada ao staging:
--   supabase db query --linked --workdir <pasta-staging> -f supabase/tests/steam_limits_staging.sql -o json
-- Limites em _shared/steam_achievements.ts: 120/h e 1000/dia por conta (so o
-- jogador e a biblioteca), 50 000/dia global (o catalogo so conta aqui).
begin;

create temporary table limit_results (step int, what text, got text) on commit drop;

insert into auth.users (id, aud, role, email)
values ('00000000-0000-4000-8000-00000000c0de', 'authenticated', 'authenticated',
        'vyllo-staging-limits@example.com');
select steam_link_verified('00000000-0000-4000-8000-00000000c0de', '76561190000000777');

do $$
declare
  u uuid := '00000000-0000-4000-8000-00000000c0de';
  r text;
  ok int := 0;
begin
  -- 1. 120 chamadas na hora passam; a 121.a nao.
  for i in 1..120 loop
    r := steam_take_calls(u, 1, 120, 1000, 50000);
    if r is null then ok := ok + 1; end if;
  end loop;
  insert into limit_results values (1, '120 chamadas na hora', ok::text);
  insert into limit_results values (2, 'chamada 121', coalesce(steam_take_calls(u, 1, 120, 1000, 50000), 'null'));

  -- 2. Tudo ou nada: um pedido de 2 com 119 usadas e recusado e nao conta.
  update steam_links set hour_calls = 119 where user_id = u;
  insert into limit_results values (3, '2 chamadas com 119 usadas', coalesce(steam_take_calls(u, 2, 120, 1000, 50000), 'null'));
  insert into limit_results values (4, 'contador depois da recusa', (select hour_calls::text from steam_links where user_id = u));

  -- 3. A janela de uma hora recomeca (janela fixa desde hour_start).
  update steam_links set hour_start = now() - interval '61 minutes', hour_calls = 120 where user_id = u;
  insert into limit_results values (5, 'depois de 61 min', coalesce(steam_take_calls(u, 1, 120, 1000, 50000), 'null'));
  insert into limit_results values (6, 'contador da hora nova', (select hour_calls::text from steam_links where user_id = u));

  -- 4. Limite do dia (1000), mesmo com a hora livre.
  update steam_links set hour_calls = 0, day_calls = 1000 where user_id = u;
  insert into limit_results values (7, 'com 1000 no dia', coalesce(steam_take_calls(u, 1, 120, 1000, 50000), 'null'));
  update steam_links set day_start = current_date - 1 where user_id = u;
  insert into limit_results values (8, 'no dia seguinte', coalesce(steam_take_calls(u, 1, 120, 1000, 50000), 'null'));

  -- 5. Orcamento global (conta tambem o catalogo, p_user null).
  update steam_api_budget set calls = 50000 where day = current_date;
  insert into limit_results values (9, 'global esgotado (conta)', coalesce(steam_take_calls(u, 1, 120, 1000, 50000), 'null'));
  insert into limit_results values (10, 'global esgotado (catalogo)', coalesce(steam_take_calls(null, 1, 120, 1000, 50000), 'null'));
  update steam_api_budget set calls = 0 where day = current_date;

  -- 6. Pausa global depois de um 429 da Steam.
  perform steam_pause(now() + interval '15 minutes');
  insert into limit_results values (11, 'em pausa (429)', coalesce(steam_take_calls(u, 1, 120, 1000, 50000), 'null'));
  update steam_api_budget set paused_until = now() - interval '1 second' where day = current_date;
  insert into limit_results values (12, 'pausa acabada', coalesce(steam_take_calls(u, 1, 120, 1000, 50000), 'null'));
end $$;

select json_agg(json_build_object('step', step, 'what', what, 'got', got) order by step) results
  from limit_results;
-- (sem commit: a transacao volta atras ao fechar)
