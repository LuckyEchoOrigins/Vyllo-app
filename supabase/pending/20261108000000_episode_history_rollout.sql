-- Historico individual: interruptor remoto (POR APLICAR em producao; testado
-- so no staging). Depende de 20261105000000_episode_history.sql.
--
-- Separa o que a build pode fazer (VYLLO_EPISODE_HISTORY, na compilacao) do
-- que o servidor autoriza:
-- - episode_history_accounts: as contas autorizadas no rollout (uma linha por
--   conta, estavel entre sessoes e dispositivos). So o service_role (SQL
--   Editor / scripts de operacao) escreve: o cliente nao consegue
--   autorizar-se. writes = false pausa as escritas novas dessa conta sem lhe
--   esconder o que ja esta confirmado;
-- - episode_history_switches (uma linha): writes_enabled = bloqueio de
--   emergencia das escritas novas (todas as contas); replays_enabled =
--   reenvios das acoes ja guardadas nos telemoveis. Com replays_enabled =
--   false o servidor recusa QUALQUER acao com lote (episode_mark,
--   episode_unmark, item_update com p_batch_id) com 'episode_history_paused'
--   (PT503, HTTP 503): a app guarda-a na fila e tenta mais tarde (as builds
--   anteriores tambem: um codigo desconhecido fica pendente). Nada e
--   apagado nem convertido em registo agregado;
-- - episode_history_config(): o que a app le ao abrir (so a linha da propria
--   conta; nunca a lista).
--
-- Nao muda: as apps publicadas (item_update sem lote) continuam como desde
-- 20261105, incluindo a identificacao no servidor quando mandam p_episodes.
--
-- Reverter (sem perder dados de episodios): ver o fim do ficheiro.

-- 1. Tabelas ------------------------------------------------------------------

create table public.episode_history_accounts (
  user_id  uuid primary key references auth.users (id) on delete cascade,
  writes   boolean not null default true,
  -- internal | closed | gradual: so para as consultas de monitorizacao.
  cohort   text not null default 'internal' check (cohort in ('internal', 'closed', 'gradual')),
  added_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.episode_history_switches (
  id              boolean primary key default true check (id),
  writes_enabled  boolean not null default true,
  replays_enabled boolean not null default true,
  reason          text,
  updated_at      timestamptz not null default now()
);
insert into public.episode_history_switches default values;

alter table public.episode_history_accounts enable row level security;
alter table public.episode_history_switches enable row level security;
-- Sem politicas: nenhum cliente le ou escreve as tabelas (so pela funcao).
revoke all on table public.episode_history_accounts, public.episode_history_switches
  from public, anon, authenticated;
grant all on table public.episode_history_accounts, public.episode_history_switches
  to service_role;

-- 2. A configuracao da conta -----------------------------------------------------

create or replace function public.episode_history_config()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'v', 1,
    'enrolled', a.user_id is not null,
    'writes', a.user_id is not null and a.writes and s.writes_enabled and s.replays_enabled,
    'replays', s.replays_enabled)
    from public.episode_history_switches s
    left join public.episode_history_accounts a
      on a.user_id = auth.uid()
   where s.id;
$$;

create or replace function public._episode_replays_enabled()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce((select replays_enabled from public.episode_history_switches where id), true);
$$;

-- 3. A pausa dos reenvios no servidor (todas as acoes com lote passam aqui) ----
-- O corpo e o de 20261105000000, com a verificacao no inicio.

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
  if not public._episode_replays_enabled() then
    raise exception 'episode_history_paused' using errcode = 'PT503';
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

revoke all on function public.episode_history_config() from public, anon;
grant execute on function public.episode_history_config() to authenticated;
revoke all on function public._episode_replays_enabled() from public, anon, authenticated;
revoke all on function public._episode_claim(uuid, uuid, bigint, text, text) from public, anon, authenticated;

-- Operacao (service_role, SQL Editor). Nunca apagar linhas para "desligar":
--   pausa de emergencia das escritas novas:
--     update public.episode_history_switches set writes_enabled = false,
--            reason = '...', updated_at = now();
--   suspender tambem os reenvios (risco de corromper dados):
--     update public.episode_history_switches set replays_enabled = false,
--            reason = '...', updated_at = now();
--   pausar uma conta: update public.episode_history_accounts
--            set writes = false, updated_at = now() where user_id = '...';
--   autorizar uma fatia estavel (ex.: 5%) sem as contas de teste:
--     insert into public.episode_history_accounts (user_id, cohort)
--     select id, 'gradual' from auth.users
--      where abs(hashtext(id::text)) % 100 < 5
--     on conflict (user_id) do nothing;
--
-- Reverter (as tabelas de episodios nao mudam):
--   create or replace function public._episode_claim(...)  -- o corpo de 20261105, sem a verificacao
--   drop function public.episode_history_config();
--   drop function public._episode_replays_enabled();
--   drop table public.episode_history_switches, public.episode_history_accounts;
-- Uma build com o interruptor que ja nao encontra a funcao (PGRST202) fica
-- no modo publicado: nenhuma escrita nova, a fila guardada.
