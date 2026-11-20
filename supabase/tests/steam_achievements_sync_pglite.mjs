// Testes da Fase 2B (supabase/pending/20261120000000_steam_achievements_sync.sql,
// por cima da 2A) num PostgreSQL isolado em memoria (PGlite), nunca numa base real.
//
//   cd <pasta temporaria> && npm i @electric-sql/pglite@0.4.6
//   node <repo>/supabase/tests/steam_achievements_sync_pglite.mjs <pasta temporaria>/node_modules

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(join(process.argv[2] ?? join(here, 'node_modules'), 'x.js'))
const { PGlite } = await import(pathToFileURL(require.resolve('@electric-sql/pglite')).href)

// O mesmo preambulo dos testes da 2A (minimo do Supabase).
const preamble = `
create schema auth;
create table auth.users (id uuid primary key);
create function auth.uid() returns uuid language sql stable
  as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create role anon; create role authenticated; create role service_role;
grant usage on schema public to anon, authenticated, service_role;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  is_premium boolean, google_expires_at timestamptz, apple_expires_at timestamptz,
  steam_id text, steam_synced_at timestamptz);
create function public.is_premium(p_user uuid) returns boolean language sql stable
  security definer set search_path = public as $$
  select coalesce((select p.is_premium is true
      or (p.google_expires_at is not null and p.google_expires_at > now())
      or (p.apple_expires_at is not null and p.apple_expires_at > now())
    from public.profiles p where p.id = p_user), false); $$;
create table public.items (
  id bigserial primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  title text not null default '', category text not null, status text,
  hours_played real default 0, steam_app_id integer, game_platform text,
  ach_unlocked integer, ach_total integer, manual_achievements text);
alter table public.items enable row level security;
create policy "own items" on public.items for select to authenticated using (user_id = auth.uid());
grant select on public.items to authenticated;
`
const m2a = readFileSync(join(here, '../pending/20261119000000_steam_achievements.sql'), 'utf8')
const m2b = readFileSync(join(here, '../pending/20261120000000_steam_achievements_sync.sql'), 'utf8')

const db = new PGlite()
await db.exec(preamble)
await db.exec(m2a)
await db.exec(m2b)

let passed = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok  ${name}`)
  } catch (error) {
    failures.push(name)
    console.log(`  FAIL ${name}\n       ${error.message}`)
  }
}
const eq = (a, b, msg = '') => {
  const [x, y] = [JSON.stringify(a), JSON.stringify(b)]
  if (x !== y) throw new Error(`${msg} esperado ${y}, veio ${x}`)
}
const ok = (v, msg) => { if (!v) throw new Error(msg) }
const q = async (sql, params) => (await db.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
async function as(user, fn) {
  await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${user}', false);`)
  try {
    return await fn()
  } finally {
    await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);`)
  }
}
const throwsLike = async (sql, pattern, params) => {
  try {
    await db.query(sql, params)
  } catch (e) {
    if (pattern.test(e.message)) return
    throw new Error(`erro inesperado: ${e.message}`)
  }
  throw new Error(`devia falhar: ${pattern}`)
}

const A = '00000000-0000-0000-0000-00000000000a' // Premium, consentimento
const B = '00000000-0000-0000-0000-00000000000b' // Free
const SA = '76561198000000001'
const SB = '76561198000000002'
const CELESTE = 504230 // na colecao de A
const PORTAL = 620     // so na biblioteca Steam de A (jogado antes da Vyllo)
const UNPLAYED = 730   // na biblioteca, nunca jogado
const GONE = 999       // pendente que sai de todo o lado

await db.exec(`
insert into auth.users values ('${A}'), ('${B}');
insert into public.profiles (id, is_premium) values ('${A}', true), ('${B}', false);
insert into public.items (user_id, title, category, hours_played, steam_app_id, game_platform, manual_achievements) values
  ('${A}', 'Celeste', 'game', 12.3, ${CELESTE}, 'steam', '["CH1","X"]'),
  ('${A}', 'Gone', 'game', 0, ${GONE}, 'steam', null),
  ('${B}', 'Celeste', 'game', 3, ${CELESTE}, 'steam', null);
select steam_link_verified('${A}', '${SA}'), steam_link_verified('${B}', '${SB}');
select steam_set_consent('${A}', true, 1);
select steam_save_schema(${CELESTE}, 'english', 'Celeste', '[
  {"api_name":"CH1","hidden":false,"icon":"1.jpg","icon_gray":"1g.jpg","name":"Chapter 1","description":"d1"},
  {"api_name":"CH2","hidden":false,"icon":"2.jpg","icon_gray":"2g.jpg","name":"Chapter 2","description":"d2"},
  {"api_name":"SECRET","hidden":true,"icon":"s.jpg","icon_gray":"sg.jpg","name":"Secret","description":null}]'::jsonb);
select steam_save_percentages(${CELESTE}, '{"CH1": 70.5, "CH2": 12.0, "SECRET": 3.1}'::jsonb);
`)
const legacyBefore = await q(`select id, manual_achievements from items order by id`)

const save = (user, steam, app, status, unlocked, locked = null, error = null, hours = 12.3) => one(
  `select steam_save_player($1, $2, $3, $4, $5::jsonb, $6, now() + interval '30 days', $7::jsonb, $8) r`,
  [user, steam, app, status, unlocked == null ? null : JSON.stringify(unlocked), hours,
   locked == null ? null : JSON.stringify(locked), error])

console.log('Steam achievements 2B (PGlite)')

// ── Importacao inicial ──────────────────────────────────────────────────────
await check('colecao -> por importar; biblioteca Steam: jogados entram, nao jogados nao', async () => {
  eq((await one(`select steam_enqueue_library($1) n`, [A])).n, 2)
  const r = (await one(`select steam_save_library($1, $2::jsonb) r`, [A, JSON.stringify([
    { app_id: CELESTE, minutes: 740 }, { app_id: PORTAL, minutes: 600 }, { app_id: UNPLAYED, minutes: 0 },
    { app_id: PORTAL, minutes: 610 }, { app_id: 'x' }, { app_id: -3, minutes: 5 },
  ])])).r
  eq(r.games, 3, 'ids validos e sem repetidos')
  eq(r.added, 1, 'so Portal (jogado) entra')
  eq(r.updated, 1, 'Celeste ganha owned e minutos')
  const rows = await q(`select app_id, status, owned, playtime_minutes from steam_user_games where user_id = $1 order by app_id`, [A])
  eq(rows, [
    { app_id: PORTAL, status: 'pending', owned: true, playtime_minutes: 610 },
    { app_id: GONE, status: 'pending', owned: null, playtime_minutes: null },
    { app_id: CELESTE, status: 'pending', owned: true, playtime_minutes: 740 },
  ])
  ok((await one(`select library_at is not null b from steam_links where user_id = $1`, [A])).b, 'library_at')
})

await check('biblioteca de outra conta ou sem ligacao: recusa', async () => {
  await throwsLike(`select steam_save_library('00000000-0000-0000-0000-0000000000ff', '[]'::jsonb)`, /steam_not_linked/)
})

await check('jogo que sai da colecao e nao esta na biblioteca: o pendente sai (nao tinha dados)', async () => {
  await db.exec(`delete from items where steam_app_id = ${GONE}`)
  await one(`select steam_enqueue_library($1)`, [A])
  eq((await one(`select count(*)::int n from steam_user_games where user_id = $1 and app_id = $2`, [A, GONE])).n, 0)
})

await check('progresso da importacao', async () => {
  const p = (await one(`select steam_import_progress($1) p`, [A])).p
  eq([p.games, p.pending, p.ok, p.paused, p.in_progress], [2, 2, 0, false, 0])
})

// ── Reservas: sincronizacoes simultaneas ────────────────────────────────────
await check('reserva: o segundo pedido do mesmo jogo fica de fora; a gravacao liberta', async () => {
  eq((await one(`select steam_claim_games($1, $2, 120) r`, [A, [CELESTE, PORTAL]])).r, [PORTAL, CELESTE])
  eq((await one(`select steam_claim_games($1, $2, 120) r`, [A, [CELESTE]])).r, [], 'ja reservado')
  eq((await one(`select steam_import_progress($1) p`, [A])).p.in_progress, 2)
  await save(A, SA, CELESTE, 'ok', [{ api_name: 'CH1', unlocktime: 1_600_000_000 }, { api_name: 'SECRET', unlocktime: 0 }], ['CH2'])
  eq((await one(`select lock_until from steam_user_games where user_id = $1 and app_id = $2`, [A, CELESTE])).lock_until, null)
  eq((await one(`select steam_claim_games($1, $2, 120) r`, [A, [CELESTE]])).r, [CELESTE], 'libertado pela gravacao')
  await one(`select steam_release_games($1, $2)`, [A, [CELESTE, PORTAL]])
})

await check('reserva esquecida expira sozinha; duracao limitada (10..600 s)', async () => {
  await db.exec(`update steam_user_games set lock_until = now() - interval '1 second' where user_id = '${A}' and app_id = ${PORTAL}`)
  eq((await one(`select steam_claim_games($1, $2, 99999) r`, [A, [PORTAL]])).r, [PORTAL])
  const s = (await one(`select extract(epoch from lock_until - now())::int s from steam_user_games where user_id = $1 and app_id = $2`, [A, PORTAL])).s
  ok(s <= 600 && s >= 590, `600 s no maximo (${s})`)
  await one(`select steam_release_games($1, $2)`, [A, [PORTAL]])
})

await check('reservas de outra conta nao tocam nas minhas', async () => {
  eq((await one(`select steam_claim_games($1, $2, 60) r`, [B, [CELESTE, PORTAL]])).r, [], 'B ainda nao tem linhas')
})

// ── Dados individuais ───────────────────────────────────────────────────────
await check('conquistas: data real, desconhecida = null, fonte e ultima confirmacao', async () => {
  const rows = await q(`select api_name, unlocked_at, source, synced_at is not null s, first_seen_at is not null f
                          from steam_user_achievements where user_id = $1 order by api_name`, [A])
  eq(rows.map((r) => [r.api_name, r.unlocked_at?.toISOString() ?? null, r.source, r.s, r.f]), [
    ['CH1', '2020-09-13T12:26:40.000Z', 'steam_api', true, true],
    ['SECRET', null, 'steam_api', true, true],
  ])
})

await check('jogo: last_ok_at, minutos vistos, sem erro', async () => {
  const g = await one(`select status, unlocked, total, minutes_seen, last_ok_at is not null ok, last_error from steam_user_games where user_id = $1 and app_id = $2`, [A, CELESTE])
  eq([g.status, g.unlocked, g.total, g.minutes_seen, g.ok, g.last_error], ['ok', 2, 3, 740, true, null])
})

await check('repetir a mesma resposta: idempotente (sem duplicados, datas iguais)', async () => {
  const before = await q(`select api_name, unlocked_at, first_seen_at from steam_user_achievements where user_id = $1 order by 1`, [A])
  const r = (await save(A, SA, CELESTE, 'ok', [{ api_name: 'CH1', unlocktime: 1_600_000_000 }, { api_name: 'SECRET', unlocktime: 0 }], ['CH2'])).r
  eq([r.new, r.relocked], [0, 0])
  eq(await q(`select api_name, unlocked_at, first_seen_at from steam_user_achievements where user_id = $1 order by 1`, [A]), before)
})

await check('data conhecida nunca volta a desconhecida; uma data da Steam mais tarde fica', async () => {
  await save(A, SA, CELESTE, 'ok', [{ api_name: 'CH1', unlocktime: 0 }, { api_name: 'SECRET', unlocktime: 1_700_000_000 }], [])
  const rows = await q(`select api_name, unlocked_at from steam_user_achievements where user_id = $1 order by 1`, [A])
  eq(rows.map((r) => r.unlocked_at?.toISOString()), ['2020-09-13T12:26:40.000Z', '2023-11-14T22:13:20.000Z'])
})

await check('resposta incompleta (sem listar CH1): nada reposto nem apagado', async () => {
  const r = (await save(A, SA, CELESTE, 'ok', [], [])).r
  eq([r.unlocked, r.relocked], [2, 0])
  eq((await one(`select count(*)::int n from steam_user_achievements where user_id = $1 and relocked_at is null`, [A])).n, 2)
})

await check('reposicao so com evidencia (achieved = 0 listado); volta se a Steam a der de novo', async () => {
  let r = (await save(A, SA, CELESTE, 'ok', [{ api_name: 'SECRET', unlocktime: 1_700_000_000 }], ['CH1', 'CH2'])).r
  eq([r.unlocked, r.relocked], [1, 1])
  r = (await save(A, SA, CELESTE, 'ok', [{ api_name: 'CH1', unlocktime: 1_600_000_000 }, { api_name: 'SECRET', unlocktime: 1_700_000_000 }], ['CH2'])).r
  eq([r.unlocked, r.relocked], [2, 0])
})

await check('erro depois de dados bons: estado, dados e minutos vistos ficam; codigo do erro', async () => {
  await db.exec(`update steam_user_games set playtime_minutes = 800 where user_id = '${A}' and app_id = ${CELESTE}`)
  await save(A, SA, CELESTE, 'error', null, null, 'http_503')
  const g = await one(`select status, unlocked, failures, minutes_seen, last_error from steam_user_games where user_id = $1 and app_id = $2`, [A, CELESTE])
  eq([g.status, g.unlocked, g.failures, g.minutes_seen, g.last_error], ['ok', 2, 1, 740, 'http_503'])
  eq((await one(`select count(*)::int n from steam_user_achievements where user_id = $1 and relocked_at is null`, [A])).n, 2)
})

await check('estado invalido e SteamID de outra conta: recusa', async () => {
  await throwsLike(`select steam_save_player($1, $2, ${CELESTE}, 'weird', null, null, now())`, /invalid_status/, [A, SA])
  await throwsLike(`select steam_save_player($1, $2, ${CELESTE}, 'ok', '[]', null, now())`, /steam_not_linked/, [A, SB])
})

await check('perfil privado e jogo sem conquistas: nada apagado', async () => {
  await save(A, SA, CELESTE, 'private', null)
  eq((await one(`select count(*)::int n from steam_user_achievements where user_id = $1`, [A])).n, 2)
  await save(A, SA, PORTAL, 'none', null, null, null, null)
  eq((await one(`select status from steam_user_games where user_id = $1 and app_id = $2`, [A, PORTAL])).status, 'none')
  await save(A, SA, CELESTE, 'ok', [{ api_name: 'CH1', unlocktime: 1_600_000_000 }, { api_name: 'SECRET', unlocktime: 1_700_000_000 }], ['CH2'])
})

// ── Segundo plano ───────────────────────────────────────────────────────────
const due = async (perUser = 25) =>
  (await q(`select user_id, app_id, reason from steam_due_games(100, $1) order by app_id`, [perUser]))
    .map((r) => `${r.user_id === A ? 'A' : 'B'}:${r.app_id}:${r.reason}`)

await check('acabado de sincronizar: nada a fazer (sem percorrer tudo)', async () => {
  await db.exec(`update steam_user_games set checked_at = now(), hours_seen = 12.3, minutes_seen = playtime_minutes where user_id = '${A}'`)
  eq(await due(), [])
})

await check('atividade pelas horas da colecao (steam-cron) e pelos minutos da Steam', async () => {
  await db.exec(`update steam_user_games set checked_at = now() - interval '1 hour' where user_id = '${A}'`)
  await db.exec(`update items set hours_played = 13 where user_id = '${A}' and steam_app_id = ${CELESTE}`)
  await db.exec(`update steam_user_games set playtime_minutes = 700 where user_id = '${A}' and app_id = ${PORTAL}`)
  eq(await due(), [`A:${PORTAL}:activity`, `A:${CELESTE}:activity`])
})

await check('jogo reservado nao entra; erro com recuo vencido entra como retry', async () => {
  await one(`select steam_claim_games($1, $2, 120)`, [A, [CELESTE]])
  eq(await due(), [`A:${PORTAL}:activity`])
  await one(`select steam_release_games($1, $2)`, [A, [CELESTE]])
  await db.exec(`update steam_user_games set status = 'error', next_check_at = now() - interval '1 minute',
                 hours_seen = 13, playtime_minutes = 700, minutes_seen = 700 where user_id = '${A}' and app_id = ${PORTAL}`)
  eq(await due(), [`A:${PORTAL}:retry`, `A:${CELESTE}:activity`])
})

await check('por conta, no maximo p_per_user (uma biblioteca grande nao tapa as outras)', async () => {
  eq((await due(1)).length, 1)
})

await check('importacao em pausa: pendentes esperam; retomar volta a por na fila', async () => {
  await db.exec(`insert into steam_user_games (user_id, steam_id, app_id, owned, playtime_minutes) values ('${A}', '${SA}', 440, true, 30)`)
  ok((await due()).includes('A:440:import'), 'pendente na fila')
  await one(`select steam_set_import_paused($1, true)`, [A])
  ok(!(await due()).includes('A:440:import'), 'em pausa')
  eq((await one(`select steam_import_progress($1) p`, [A])).p.paused, true)
  await one(`select steam_set_import_paused($1, false)`, [A])
  ok((await due()).includes('A:440:import'), 'retomado')
})

await check('jogo que saiu da biblioteca Steam e da colecao: dados ficam, sem sincronizacao', async () => {
  const r = (await one(`select steam_save_library($1, $2::jsonb) r`, [A, JSON.stringify([{ app_id: CELESTE, minutes: 800 }, { app_id: 440, minutes: 30 }])])).r
  eq([r.gone, r.dropped], [1, 0])
  eq((await one(`select owned, status from steam_user_games where user_id = $1 and app_id = $2`, [A, PORTAL])), { owned: false, status: 'error' })
  ok(!(await due()).some((d) => d.includes(`:${PORTAL}:`)), 'Portal fora da fila')
})

await check('Free (B) e consentimento retirado: fora do segundo plano, sem apagar nada', async () => {
  await one(`select steam_enqueue_library($1)`, [B])
  ok(!(await due()).some((d) => d.startsWith('B:')), 'Free fora')
  const before = (await one(`select count(*)::int n from steam_user_achievements where user_id = $1`, [A])).n
  await one(`select steam_set_consent($1, false, null)`, [A])
  eq(await due(), [])
  eq((await one(`select count(*)::int n from steam_user_achievements where user_id = $1`, [A])).n, before)
  await one(`select steam_set_consent($1, true, 1)`, [A])
})

await check('perda do Premium: fora do segundo plano, conquistas ficam', async () => {
  await db.exec(`update profiles set is_premium = false where id = '${A}'`)
  eq(await due(), [])
  eq((await q(`select steam_library_due(10)`)).length, 0)
  ok((await one(`select count(*)::int n from steam_user_achievements where user_id = $1`, [A])).n > 0, 'ficam')
  await db.exec(`update profiles set is_premium = true where id = '${A}'`)
})

await check('bibliotecas a reler: so Premium com consentimento e com mais de um dia', async () => {
  eq((await q(`select * from steam_library_due(10)`)).length, 0, 'lida agora')
  await db.exec(`update steam_links set library_at = now() - interval '25 hours' where user_id = '${A}'`)
  eq((await q(`select user_id from steam_library_due(10)`)).map((r) => r.user_id), [A])
})

await check('enqueue das contas com consentimento (so SQL)', async () => {
  await db.exec(`insert into items (user_id, title, category, steam_app_id, game_platform) values ('${A}', 'Hades', 'game', 1145360, 'steam')`)
  eq((await one(`select steam_enqueue_consented(100) n`)).n, 1)
})

// ── Leitura, raridade e catalogo ────────────────────────────────────────────
await check('leitura: raridade da Steam com data + escala da Vyllo identificada; fonte; ocultas', async () => {
  const rows = await as(A, () => q(`select api_name, name, unlocked, unlocked_at is not null d, global_percent::float p,
                                           percent_at is not null pa, vyllo_rarity, rarity_scale, source, synced_at is not null s
                                      from steam_game_achievements(${CELESTE}, 'portuguese') order by api_name`))
  eq(rows.map((r) => [r.api_name, r.name, r.unlocked, r.p, r.pa, r.vyllo_rarity, r.rarity_scale, r.source, r.s]), [
    ['CH1', 'Chapter 1', true, 70.5, true, 'common', 'vyllo_v1', 'steam_api', true],
    ['CH2', 'Chapter 2', false, 12, true, 'very_rare', 'vyllo_v1', null, false],
    ['SECRET', 'Secret', true, 3.1, true, 'ultra_rare', 'vyllo_v1', 'steam_api', true],
  ])
  const theirs = await as(B, () => q(`select api_name, name, unlocked from steam_game_achievements(${CELESTE}, 'english') where api_name = 'SECRET'`))
  eq(theirs, [{ api_name: 'SECRET', name: null, unlocked: false }], 'oculta tapada para quem nao a tem')
})

await check('raridade atualizada nao mexe nas datas de desbloqueio', async () => {
  const before = await q(`select api_name, unlocked_at from steam_user_achievements where user_id = $1 order by 1`, [A])
  await one(`select steam_save_percentages(${CELESTE}, '{"CH1": 4.0}'::jsonb)`)
  eq(await q(`select api_name, unlocked_at from steam_user_achievements where user_id = $1 order by 1`, [A]), before)
  eq((await as(A, () => one(`select vyllo_rarity from steam_game_achievements(${CELESTE}, 'english') where api_name = 'CH1'`))).vyllo_rarity, 'ultra_rare')
})

await check('catalogo unico: nomes e imagens nao se repetem por utilizador', async () => {
  await save(B, SB, CELESTE, 'ok', [{ api_name: 'CH1', unlocktime: 1_650_000_000 }], [])
  eq((await one(`select count(*)::int n from steam_achievements where app_id = $1`, [CELESTE])).n, 3)
  const cols = (await q(`select column_name from information_schema.columns where table_name = 'steam_user_achievements'`)).map((r) => r.column_name)
  ok(!cols.some((c) => /name$|icon|description|texts/.test(c) && c !== 'api_name'), `sem textos por utilizador: ${cols}`)
})

// ── Seguranca ───────────────────────────────────────────────────────────────
await check('clientes nao executam nenhuma funcao de escrita nova', async () => {
  for (const sql of [
    `select steam_claim_games('${A}', array[${CELESTE}], 60)`,
    `select steam_save_library('${A}', '[]'::jsonb)`,
    `select steam_set_import_paused('${A}', true)`,
    `select steam_import_progress('${A}')`,
    `select * from steam_due_games(10, 10)`,
    `select steam_save_player('${A}', '${SA}', ${CELESTE}, 'ok', '[]', null, now(), '[]', null)`,
  ]) {
    await as(A, () => throwsLike(sql, /permission denied/))
  }
})

await check('RLS: cada um so ve os seus jogos e conquistas', async () => {
  const mine = await as(B, () => q(`select distinct user_id from steam_user_games`))
  eq(mine.map((r) => r.user_id), [B])
  const ach = await as(B, () => q(`select distinct user_id from steam_user_achievements`))
  eq(ach.map((r) => r.user_id), [B])
})

// ── Conta desligada / trocada ───────────────────────────────────────────────
await check('conta trocada: dados da anterior saem; catalogo fica', async () => {
  eq((await one(`select steam_link_verified($1, '76561198000000009') r`, [B])).r, 'replaced')
  eq((await one(`select count(*)::int n from steam_user_achievements where user_id = $1`, [B])).n, 0)
  eq((await one(`select count(*)::int n from steam_achievements where app_id = $1`, [CELESTE])).n, 3)
})

await check('conta desligada: jogos, conquistas e reservas saem; os de A ficam', async () => {
  eq((await one(`select steam_unlink($1) r`, [B])).r, true)
  eq((await one(`select count(*)::int n from steam_user_games where user_id = $1`, [B])).n, 0)
  ok((await one(`select count(*)::int n from steam_user_achievements where user_id = $1`, [A])).n > 0, 'A intacta')
})

await check('correspondencia antigo/novo: marca antiga confirmada pela Steam conta uma vez; o resto fica como estava', async () => {
  const marks = await as(A, () => q(`select mark, origin from achievement_legacy_marks() order by mark`))
  eq(marks, [{ mark: 'CH1', origin: 'steam_verified' }, { mark: 'X', origin: 'unknown' }])
  // Os totais publicados (ach_unlocked/ach_total, manual_achievements) nao mudam.
  eq((await one(`select ach_unlocked, ach_total from items where user_id = $1 and steam_app_id = $2`, [A, CELESTE])),
     { ach_unlocked: null, ach_total: null })
})

await check('manual_achievements intacto depois de tudo', async () => {
  // (o item "Gone" foi apagado pelo proprio teste, de proposito)
  const now = await q(`select id, manual_achievements from items where id in (${legacyBefore.map((r) => r.id).join(',')}) order by id`)
  eq(now, legacyBefore.filter((r) => now.some((x) => x.id === r.id)))
  eq(now.length, legacyBefore.length - 1)
})

console.log(`\n${passed} ok, ${failures.length} falharam`)
if (failures.length) process.exit(1)
