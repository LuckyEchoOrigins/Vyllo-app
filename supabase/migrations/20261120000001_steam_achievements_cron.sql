-- Achievement Tracker, fase 2B: agenda do segundo plano. SO STAGING ate
-- aprovacao (precisa da 20261120000000).
--
-- De 30 em 30 minutos (aos 22 e aos 52, depois do steam-cron das horas, que
-- corre aos 7): chama steam-achievements {action:"cron"}. A funcao so trata
-- contas Premium com consentimento e so jogos com necessidade real
-- (steam_due_games); sem trabalho, nao chama a Steam.
-- Uma vez por dia (4:37): steam_cleanup() (so SQL).
--
-- O URL, a chave publica do projeto e o segredo do cron vem do Vault, nunca
-- deste ficheiro. Antes de aplicar, uma vez por projeto (fora do repositorio):
--   select vault.create_secret('https://<ref>.supabase.co/functions/v1/steam-achievements', 'steam_ach_cron_url');
--   select vault.create_secret('<chave anon/publishable do projeto>', 'steam_ach_cron_apikey');
--   select vault.create_secret('<o mesmo valor de STEAM_ACH_CRON_SECRET>', 'steam_ach_cron_secret');
-- Sem os tres segredos, a tarefa corre e nao faz nada.

select cron.unschedule('steam-achievements-sync')
where exists (select 1 from cron.job where jobname = 'steam-achievements-sync');

select cron.schedule(
  'steam-achievements-sync',
  '22,52 * * * *',
  $$
  with s as (
    select max(decrypted_secret) filter (where name = 'steam_ach_cron_url') url,
           max(decrypted_secret) filter (where name = 'steam_ach_cron_apikey') apikey,
           max(decrypted_secret) filter (where name = 'steam_ach_cron_secret') secret
      from vault.decrypted_secrets
     where name in ('steam_ach_cron_url', 'steam_ach_cron_apikey', 'steam_ach_cron_secret'))
  select net.http_post(
    url := s.url,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', s.apikey,
      'Authorization', 'Bearer ' || s.apikey,
      'x-cron-secret', s.secret),
    body := '{"action": "cron", "limit": 100}'::jsonb,
    timeout_milliseconds := 120000)
    from s
   where s.url is not null and s.apikey is not null and s.secret is not null;
  $$
);

select cron.unschedule('steam-achievements-cleanup')
where exists (select 1 from cron.job where jobname = 'steam-achievements-cleanup');

select cron.schedule('steam-achievements-cleanup', '37 4 * * *', $$ select public.steam_cleanup(); $$);
