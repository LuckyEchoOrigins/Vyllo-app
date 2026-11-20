// Testes da migracao supabase/pending/20261119000000_steam_achievements.sql
// num PostgreSQL isolado em memoria (PGlite), nunca numa base real.
//
//   cd <pasta temporaria> && npm i @electric-sql/pglite@0.4.6
//   node <repo>/supabase/tests/steam_achievements_pglite.mjs <pasta temporaria>/node_modules
//
// O preambulo imita o minimo do Supabase (auth.users, auth.uid(), papeis,
// profiles, is_premium, items com as colunas e tipos de producao usados aqui).

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(join(process.argv[2] ?? join(here, 'node_modules'), 'x.js'))
const { PGlite } = await import(pathToFileURL(require.resolve('@electric-sql/pglite')).href)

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

const migration = readFileSync(join(here, '../pending/20261119000000_steam_achievements.sql'), 'utf8')

const db = new PGlite()
await db.exec(preamble)
await db.exec(migration)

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
const q = async (sql, params) => (await db.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
const throwsLike = async (sql, pattern, params) => {
  try {
    await db.query(sql, params)
  } catch (e) {
    if (pattern.test(e.message)) return
    throw new Error(`erro inesperado: ${e.message}`)
  }
  throw new Error(`devia falhar: ${pattern}`)
}
/** Corre [fn] como o utilizador [user] (papel authenticated, com RLS). */
async function as(user, fn) {
  await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${user}', false);`)
  try {
    return await fn()
  } finally {
    await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);`)
  }
}

const A = '00000000-0000-0000-0000-00000000000a'
const B = '00000000-0000-0000-0000-00000000000b'
const C = '00000000-0000-0000-0000-00000000000c'
const SA = '76561198000000001'
const SB = '76561198000000002'
const SA2 = '76561198000000003'
const GAME = 504230
const OTHER_GAME = 620

await db.exec(`
insert into auth.users values ('${A}'), ('${B}'), ('${C}');
insert into public.profiles (id, is_premium, steam_id) values
  ('${A}', true, '76561190000000099'), ('${B}', false, null), ('${C}', true, null);
-- A: Celeste (Steam) com marcas antigas misturadas; Portal 2 (Steam); um
-- jogo sem Steam com ids RAWG; um com JSON invalido.
insert into public.items (user_id, title, category, hours_played, steam_app_id, game_platform, ach_unlocked, ach_total, manual_achievements) values
  ('${A}', 'Celeste', 'game', 12.3, ${GAME}, 'steam', 3, 3, '["CH1","CH2","MANUAL_ONLY"]'),
  ('${A}', 'Portal 2', 'game', 5, ${OTHER_GAME}, null, null, null, null),
  ('${A}', 'Outro', 'game', 0, null, 'switch', 2, 10, '["12345","67890"]'),
  ('${A}', 'Partido', 'game', 0, null, null, 1, 5, '[not json'),
  ('${A}', 'Livro', 'book', 0, null, null, null, null, null),
  ('${B}', 'Celeste', 'game', 3, ${GAME}, 'steam', null, null, null);
`)
const legacyBefore = await q(`select id, manual_achievements, ach_unlocked, ach_total from items order by id`)

const schemaEn = JSON.stringify([
  { api_name: 'CH1', hidden: false, icon: 'ch1.jpg', icon_gray: 'ch1g.jpg', name: 'Chapter 1', description: 'Finish chapter 1' },
  { api_name: 'CH2', hidden: false, icon: 'ch2.jpg', icon_gray: 'ch2g.jpg', name: 'Chapter 2', description: 'Finish chapter 2' },
  { api_name: 'SECRET', hidden: true, icon: 's.jpg', icon_gray: 'sg.jpg', name: 'Secret', description: null },
])
const svc = async (sql, params) => { await db.exec('set local role service_role'); return q(sql, params) }

console.log('Steam achievements (PGlite)')

// ── Ligacao verificada ───────────────────────────────────────────────────────
await check('ligar: linked, same, e SteamID invalido recusado', async () => {
  eq((await one(`select steam_link_verified($1, $2) r`, [A, SA])).r, 'linked')
  eq((await one(`select steam_link_verified($1, $2) r`, [A, SA])).r, 'same')
  await throwsLike(`select steam_link_verified($1, '123')`, /invalid_steam_id/, [A])
})

await check('SteamID ja ligado a outra conta Vyllo: in_use, nada muda', async () => {
  eq((await one(`select steam_link_verified($1, $2) r`, [B, SA])).r, 'in_use')
  eq((await one(`select count(*)::int n from steam_links where user_id = $1`, [B])).n, 0)
  eq((await one(`select steam_link_verified($1, $2) r`, [B, SB])).r, 'linked')
})

await check('profiles.steam_id antigo nao e tocado nem conta como verificado', async () => {
  eq((await one(`select steam_id from profiles where id = $1`, [A])).steam_id, '76561190000000099')
  eq((await one(`select count(*)::int n from steam_links where user_id = $1`, [C])).n, 0)
})

// ── Catalogo e linguas ───────────────────────────────────────────────────────
await check('esquema em ingles e depois em portugues: textos por lingua, sem substituir', async () => {
  eq((await one(`select steam_save_schema($1, 'english', 'Celeste', $2::jsonb) n`, [GAME, schemaEn])).n, 3)
  const pt = JSON.stringify([{ api_name: 'CH1', hidden: false, icon: 'ch1.jpg', name: 'Capitulo 1', description: 'Acaba o capitulo 1' }])
  await q(`select steam_save_schema($1, 'portuguese', 'Celeste PT', $2::jsonb)`, [GAME, pt])
  const row = await one(`select texts from steam_achievements where app_id = $1 and api_name = 'CH1'`, [GAME])
  eq(row.texts.english.name, 'Chapter 1')
  eq(row.texts.portuguese.name, 'Capitulo 1')
  // Voltar a gravar o ingles nao apaga o portugues.
  await q(`select steam_save_schema($1, 'english', 'Celeste', $2::jsonb)`, [GAME, schemaEn])
  const again = await one(`select texts from steam_achievements where app_id = $1 and api_name = 'CH1'`, [GAME])
  eq(again.texts.portuguese.name, 'Capitulo 1')
  eq((await one(`select name, status from steam_apps where app_id = $1`, [GAME])), { name: 'Celeste', status: 'ok' })
  eq((await one(`select count(*)::int n from steam_achievements where app_id = $1`, [GAME])).n, 3)
})

await check('lingua invalida recusada', async () => {
  await throwsLike(`select steam_save_schema($1, 'klingon', '', '[]'::jsonb)`, /invalid_lang/, [GAME])
})

await check('percentagens globais com o momento da consulta', async () => {
  eq((await one(`select steam_save_percentages($1, '{"CH1": 70.8, "CH2": 61.7, "SECRET": 2.5, "NOPE": 9}'::jsonb) n`, [GAME])).n, 3)
  const r = await one(`select global_percent::float p from steam_achievements where app_id = $1 and api_name = 'SECRET'`, [GAME])
  eq(r.p, 2.5)
  eq((await one(`select percent_at is not null ok from steam_apps where app_id = $1`, [GAME])).ok, true)
})

await check('jogo sem conquistas fica "none"', async () => {
  await q(`select steam_save_schema($1, 'english', 'Portal 2', '[]'::jsonb)`, [OTHER_GAME])
  eq((await one(`select status from steam_apps where app_id = $1`, [OTHER_GAME])).status, 'none')
})

// ── Conquistas do jogador ────────────────────────────────────────────────────
const unlocked = JSON.stringify([
  { api_name: 'CH1', unlocktime: 1_600_000_000 },
  { api_name: 'CH2', unlocktime: 0 },
  { api_name: 'NOT_IN_SCHEMA', unlocktime: 1_600_000_100 },
])
const future = `now() + interval '30 days'`

await check('gravar: data real, data desconhecida nula, nada fora do esquema', async () => {
  const r = await one(`select steam_save_player($1, $2, $3, 'ok', $4::jsonb, 12.3, ${future}) r`, [A, SA, GAME, unlocked])
  eq(r.r, { new: 2, total: 3, unlocked: 2 })
  const rows = await q(`select api_name, extract(epoch from unlocked_at)::bigint::text t from steam_user_achievements where user_id = $1 order by api_name`, [A])
  eq(rows, [{ api_name: 'CH1', t: '1600000000' }, { api_name: 'CH2', t: null }])
})

await check('repetir a sincronizacao: sem duplicados, first_seen_at e datas iguais', async () => {
  const before = await q(`select api_name, unlocked_at, first_seen_at from steam_user_achievements where user_id = $1 order by 1`, [A])
  const r = await one(`select steam_save_player($1, $2, $3, 'ok', $4::jsonb, 12.3, ${future}) r`, [A, SA, GAME, unlocked])
  eq(r.r.new, 0)
  const after = await q(`select api_name, unlocked_at, first_seen_at from steam_user_achievements where user_id = $1 order by 1`, [A])
  eq(after, before)
})

await check('data conhecida nunca volta a desconhecida; desconhecida pode ficar conhecida', async () => {
  await q(`select steam_save_player($1, $2, $3, 'ok', '[{"api_name":"CH1","unlocktime":0},{"api_name":"CH2","unlocktime":1650000000}]'::jsonb, 12.3, ${future})`, [A, SA, GAME])
  const rows = await q(`select api_name, extract(epoch from unlocked_at)::bigint::text t from steam_user_achievements where user_id = $1 order by 1`, [A])
  eq(rows, [{ api_name: 'CH1', t: '1600000000' }, { api_name: 'CH2', t: '1650000000' }])
})

await check('perfil privado: estado privado, conquistas guardadas mantidas', async () => {
  await q(`select steam_save_player($1, $2, $3, 'private', null, 12.3, now() + interval '1 day')`, [A, SA, GAME])
  eq((await one(`select status, unlocked from steam_user_games where user_id = $1 and app_id = $2`, [A, GAME])), { status: 'private', unlocked: 2 })
  eq((await one(`select count(*)::int n from steam_user_achievements where user_id = $1 and relocked_at is null`, [A])).n, 2)
})

await check('erro depois de ok: o estado bom fica, as falhas contam', async () => {
  await q(`select steam_save_player($1, $2, $3, 'ok', $4::jsonb, 12.3, ${future})`, [A, SA, GAME, unlocked])
  await q(`select steam_save_player($1, $2, $3, 'error', null, null, now() + interval '15 minutes')`, [A, SA, GAME])
  await q(`select steam_save_player($1, $2, $3, 'error', null, null, now() + interval '30 minutes')`, [A, SA, GAME])
  eq((await one(`select status, failures, unlocked from steam_user_games where user_id = $1 and app_id = $2`, [A, GAME])), { status: 'ok', failures: 2, unlocked: 2 })
})

await check('SteamID que nao e o da conta verificada: recusado', async () => {
  await throwsLike(`select steam_save_player($1, $2, $3, 'ok', '[]'::jsonb, null, now())`, /steam_not_linked/, [A, SB, GAME])
})

await check('estatisticas repostas na Steam: relocked, fora das contagens', async () => {
  await q(`select steam_save_player($1, $2, $3, 'ok', '[{"api_name":"CH1","unlocktime":1600000000}]'::jsonb, 12.3, ${future})`, [A, SA, GAME])
  eq((await one(`select unlocked from steam_user_games where user_id = $1 and app_id = $2`, [A, GAME])).unlocked, 1)
  eq((await one(`select relocked_at is not null r from steam_user_achievements where user_id = $1 and api_name = 'CH2'`, [A])).r, true)
  // Volta a vir: deixa de estar reposta, com a data que ja tinha.
  await q(`select steam_save_player($1, $2, $3, 'ok', $4::jsonb, 12.3, ${future})`, [A, SA, GAME, unlocked])
  eq((await one(`select relocked_at is null r, extract(epoch from unlocked_at)::bigint::text t from steam_user_achievements where user_id = $1 and api_name = 'CH2'`, [A])), { r: true, t: '1650000000' })
})

await check('dois utilizadores com o mesmo jogo: catalogo unico, dados separados', async () => {
  await q(`select steam_save_player($1, $2, $3, 'ok', '[{"api_name":"SECRET","unlocktime":1700000000}]'::jsonb, 3, ${future})`, [B, SB, GAME])
  eq((await one(`select count(*)::int n from steam_achievements where app_id = $1`, [GAME])).n, 3)
  eq((await q(`select user_id, api_name from steam_user_achievements order by user_id, api_name`)).map((r) => `${r.user_id.slice(-1)}:${r.api_name}`), ['a:CH1', 'a:CH2', 'b:SECRET'])
})

// ── RLS e permissoes ─────────────────────────────────────────────────────────
await check('RLS: cada um so ve as suas conquistas, jogos e conta', async () => {
  const mine = await as(A, () => q(`select api_name from steam_user_achievements order by 1`))
  eq(mine.map((r) => r.api_name), ['CH1', 'CH2'])
  const links = await as(B, () => q(`select steam_id from steam_links`))
  eq(links, [{ steam_id: SB }])
  const games = await as(B, () => q(`select app_id from steam_user_games`))
  eq(games, [{ app_id: GAME }])
  // Catalogo: publico para quem tem sessao.
  eq((await as(B, () => one(`select count(*)::int n from steam_achievements`))).n, 3)
})

await check('cliente nao escreve nem chama funcoes de escrita', async () => {
  await as(A, async () => {
    await throwsLike(`insert into steam_user_achievements (user_id, steam_id, app_id, api_name) values ('${A}', '${SA}', ${GAME}, 'SECRET')`, /permission denied/)
    await throwsLike(`update steam_achievements set global_percent = 1`, /permission denied/)
    await throwsLike(`delete from steam_links`, /permission denied/)
    await throwsLike(`select steam_link_verified('${A}', '${SB}')`, /permission denied/)
    await throwsLike(`select steam_save_player('${A}', '${SA}', ${GAME}, 'ok', '[]'::jsonb, null, now())`, /permission denied/)
    await throwsLike(`select steam_take_calls('${A}', 1, 1, 1, 1)`, /permission denied/)
    await throwsLike(`select * from steam_api_budget`, /permission denied/)
  })
  await db.exec(`set role anon`)
  try {
    await throwsLike(`select * from steam_achievements`, /permission denied/)
  } finally {
    await db.exec(`reset role`)
  }
})

await check('servico (service_role) pode chamar as funcoes de escrita', async () => {
  await db.exec('begin')
  try {
    const r = await svc(`select steam_take_calls(null, 1, 10, 10, 100) r`)
    eq(r.length > 0, true)
  } finally {
    await db.exec('rollback')
  }
})

// ── Leitura para a app ───────────────────────────────────────────────────────
await check('leitura: lingua pedida, recurso ao ingles, oculta tapada por desbloquear', async () => {
  const pt = await as(A, () => q(`select api_name, name, description, text_lang, unlocked from steam_game_achievements($1, 'portuguese')`, [GAME]))
  const byId = Object.fromEntries(pt.map((r) => [r.api_name, r]))
  eq(byId.CH1.name, 'Capitulo 1')
  eq(byId.CH1.text_lang, 'portuguese')
  eq(byId.CH2.name, 'Chapter 2')
  eq(byId.CH2.text_lang, 'english')
  eq([byId.SECRET.name, byId.SECRET.description, byId.SECRET.unlocked], [null, null, false])
  // B desbloqueou a oculta: ve o nome; a data e a de B.
  const b = await as(B, () => q(`select api_name, name, unlocked, extract(epoch from unlocked_at)::bigint::text t from steam_game_achievements($1, 'spanish')`, [GAME]))
  const s = b.find((r) => r.api_name === 'SECRET')
  eq([s.name, s.unlocked, s.t], ['Secret', true, '1700000000'])
  eq(b.filter((r) => r.unlocked).length, 1)
})

await check('conquista retirada pelo jogo: fora do total, visivel so para quem a tem', async () => {
  const smaller = JSON.stringify(JSON.parse(schemaEn).filter((a) => a.api_name !== 'CH2'))
  await q(`select steam_save_schema($1, 'english', 'Celeste', $2::jsonb)`, [GAME, smaller])
  const r = await one(`select steam_save_player($1, $2, $3, 'ok', $4::jsonb, 12.3, ${future}) r`, [A, SA, GAME, unlocked])
  eq([r.r.total, r.r.unlocked], [2, 1])
  const rows = await as(A, () => q(`select api_name, removed from steam_game_achievements($1, 'english')`, [GAME]))
  eq(rows.find((x) => x.api_name === 'CH2').removed, true)
  const forB = await as(B, () => q(`select api_name from steam_game_achievements($1, 'english')`, [GAME]))
  eq(forB.some((x) => x.api_name === 'CH2'), false)
  // Volta no esquema seguinte: deixa de estar retirada.
  await q(`select steam_save_schema($1, 'english', 'Celeste', $2::jsonb)`, [GAME, schemaEn])
  eq((await one(`select removed_at is null r from steam_achievements where app_id = $1 and api_name = 'CH2'`, [GAME])).r, true)
})

// ── Limites ──────────────────────────────────────────────────────────────────
await check('limites: por hora, por dia, global e pausa', async () => {
  await db.exec(`update steam_links set hour_calls = 0, day_calls = 0; delete from steam_api_budget;`)
  eq((await one(`select steam_take_calls($1, 2, 3, 5, 100) r`, [A])).r, null)
  eq((await one(`select steam_take_calls($1, 2, 3, 5, 100) r`, [A])).r, 'user_hour')
  // Hora seguinte: a hora recomeca, o dia nao.
  await db.exec(`update steam_links set hour_start = now() - interval '2 hours' where user_id = '${A}'`)
  eq((await one(`select steam_take_calls($1, 2, 3, 5, 100) r`, [A])).r, null)
  await db.exec(`update steam_links set hour_start = now() - interval '2 hours' where user_id = '${A}'`)
  eq((await one(`select steam_take_calls($1, 2, 3, 5, 100) r`, [A])).r, 'user_day')
  eq((await one(`select steam_take_calls(null, 96, 0, 0, 100) r`)).r, null)
  eq((await one(`select steam_take_calls($1, 1, 3, 50, 100) r`, [B])).r, 'global')
  await q(`select steam_pause(now() + interval '10 minutes')`)
  eq((await one(`select steam_take_calls(null, 1, 0, 0, 1000) r`)).r, 'paused')
  eq((await one(`select steam_take_calls($1, 1, 3, 5, 100) r`, [C])).r, 'paused')
  await db.exec(`delete from steam_api_budget`)
  eq((await one(`select steam_take_calls($1, 1, 3, 5, 100) r`, [C])).r, 'not_linked')
})

await check('limites da funcao antiga: por balde, hora e dia', async () => {
  const take = async () => (await one(`select steam_rate_take($1, 'legacy_profile', 2, 3) r`, [C])).r
  eq([await take(), await take(), await take()], [true, true, false])
  await db.exec(`update steam_rate_limits set hour_start = now() - interval '2 hours' where user_id = '${C}'`)
  eq([await take(), await take()], [true, false])
  eq((await one(`select (steam_rate_take($1, 'legacy_player', 2, 3)) r`, [C])).r, true)
  await as(C, () => throwsLike(`select steam_rate_take('${C}', 'x', 9, 9)`, /permission denied/))
  await as(C, () => throwsLike(`select * from steam_rate_limits`, /permission denied/))
})

// ── Fila ─────────────────────────────────────────────────────────────────────
await check('importar: so os jogos Steam do proprio utilizador', async () => {
  eq((await one(`select steam_enqueue_library($1) n`, [A])).n, 1) // Portal 2 (Celeste ja existe)
  eq((await q(`select app_id, status from steam_user_games where user_id = $1 order by app_id`, [A])),
    [{ app_id: OTHER_GAME, status: 'pending' }, { app_id: GAME, status: 'ok' }])
  eq((await one(`select steam_enqueue_library($1) n`, [C])).n, 0) // sem conta verificada
})

await check('segundo plano: so Premium com consentimento, por necessidade', async () => {
  // A e Premium mas sem consentimento: nada.
  eq((await q(`select * from steam_due_games(50)`)).length, 0)
  await q(`select steam_set_consent($1, true, 1)`, [A])
  let due = await q(`select app_id, reason from steam_due_games(50)`)
  eq(due, [{ app_id: OTHER_GAME, reason: 'import' }])
  // Celeste foi vista com 12.3 h; o steam-cron muda as horas -> atividade.
  await db.exec(`update steam_user_games set checked_at = now() - interval '1 hour' where app_id = ${GAME} and user_id = '${A}'`)
  await db.exec(`update items set hours_played = 13.1 where user_id = '${A}' and steam_app_id = ${GAME}`)
  due = await q(`select app_id, reason from steam_due_games(50) order by app_id`)
  eq(due, [{ app_id: OTHER_GAME, reason: 'import' }, { app_id: GAME, reason: 'activity' }])
  // Visto ha menos de 15 min: espera.
  await db.exec(`update steam_user_games set checked_at = now() where app_id = ${GAME} and user_id = '${A}'`)
  eq((await q(`select app_id from steam_due_games(50)`)).length, 1)
  // B (Free) com consentimento: nada em segundo plano.
  await q(`select steam_set_consent($1, true, 1)`, [B])
  eq((await q(`select user_id from steam_due_games(50) where user_id = $1`, [B])).length, 0)
  // Sem consentimento outra vez: nada.
  await q(`select steam_set_consent($1, false, null)`, [A])
  eq((await q(`select * from steam_due_games(50)`)).length, 0)
})

await check('horas reais: 12.3 em real vs numeric nao parece atividade', async () => {
  await db.exec(`update items set hours_played = 12.3 where user_id = '${A}' and steam_app_id = ${GAME}`)
  await q(`select steam_set_consent($1, true, 1)`, [A])
  await q(`select steam_save_player($1, $2, $3, 'ok', $4::jsonb, 12.3, ${future})`, [A, SA, GAME, unlocked])
  await db.exec(`update steam_user_games set checked_at = now() - interval '1 hour' where app_id = ${GAME} and user_id = '${A}'`)
  eq((await q(`select app_id from steam_due_games(50) where app_id = $1`, [GAME])).length, 0)
})

// ── Marcas antigas ───────────────────────────────────────────────────────────
await check('marcas antigas: origem sem converter nem duplicar', async () => {
  const rows = await as(A, () => q(`select steam_app_id, mark, origin from achievement_legacy_marks() order by item_id, mark`))
  eq(rows, [
    { steam_app_id: GAME, mark: 'CH1', origin: 'steam_verified' },
    { steam_app_id: GAME, mark: 'CH2', origin: 'steam_verified' },
    { steam_app_id: GAME, mark: 'MANUAL_ONLY', origin: 'unknown' },
    { steam_app_id: null, mark: '12345', origin: 'rawg_probable' },
    { steam_app_id: null, mark: '67890', origin: 'rawg_probable' },
  ])
  // B so ve as suas (nenhuma).
  eq((await as(B, () => q(`select * from achievement_legacy_marks()`))).length, 0)
})

await check('marcas antigas antes da verificacao: legacy_unknown; formato novo manual', async () => {
  await db.exec(`update items set manual_achievements = '["SECRET","CH1",{"id":"CH2","unlocked":true,"src":"manual"},{"id":"X9","unlocked":false}]' where user_id = '${B}'`)
  const rows = await as(B, () => q(`select mark, origin from achievement_legacy_marks() order by mark`))
  eq(rows, [{ mark: 'CH1', origin: 'legacy_unknown' }, { mark: 'CH2', origin: 'manual' }, { mark: 'SECRET', origin: 'steam_verified' }])
  await db.exec(`update items set manual_achievements = null where user_id = '${B}'`)
})

await check('manual_achievements e contagens antigas: intactos depois de tudo', async () => {
  const now = await q(`select id, manual_achievements, ach_unlocked, ach_total from items where user_id = $1 order by id`, [A])
  eq(now, legacyBefore.filter((r) => now.some((n) => n.id === r.id)))
})

// ── Desligar, trocar de conta, limpeza e eliminacao ──────────────────────────
await check('trocar de conta Steam: apaga os dados da anterior, catalogo fica', async () => {
  eq((await one(`select steam_link_verified($1, $2) r`, [A, SA2])).r, 'replaced')
  eq((await one(`select count(*)::int n from steam_user_achievements where user_id = $1`, [A])).n, 0)
  eq((await one(`select count(*)::int n from steam_user_games where user_id = $1`, [A])).n, 0)
  eq((await one(`select auto_sync_consent_at is null c from steam_links where user_id = $1`, [A])).c, true)
  eq((await one(`select count(*)::int n from steam_achievements`)).n, 3)
  // A conta antiga fica livre para quem a provar.
  eq((await one(`select steam_link_verified($1, $2) r`, [C, SA])).r, 'linked')
})

await check('desligar: apaga so os dados pessoais desse utilizador', async () => {
  eq((await one(`select steam_unlink($1) r`, [B])).r, true)
  eq((await one(`select steam_unlink($1) r`, [B])).r, false)
  eq((await one(`select count(*)::int n from steam_user_achievements where user_id = $1`, [B])).n, 0)
  eq((await one(`select count(*)::int n from steam_achievements`)).n, 3)
  eq((await one(`select count(*)::int n from items where user_id = $1`, [B])).n, 1)
})

await check('limpeza: repostas antigas, orcamentos antigos, jogos sem ninguem', async () => {
  await q(`select steam_link_verified($1, $2)`, [B, SB])
  await q(`select steam_save_player($1, $2, $3, 'ok', '[{"api_name":"CH1","unlocktime":0}]'::jsonb, 3, ${future})`, [B, SB, GAME])
  await db.exec(`update steam_user_achievements set relocked_at = now() - interval '31 days' where user_id = '${B}'`)
  await db.exec(`insert into steam_api_budget (day, calls) values (current_date - 40, 5)`)
  await db.exec(`update steam_apps set checked_at = now() - interval '200 days' where app_id = ${OTHER_GAME}`)
  await db.exec(`delete from steam_user_games where app_id = ${OTHER_GAME}`)
  const r = await one(`select steam_cleanup() r`)
  eq(r.r, { apps: 1, budget: 1, relocked: 1 })
  eq((await one(`select count(*)::int n from steam_apps where app_id = $1`, [GAME])).n, 1)
})

await check('apagar a conta Vyllo: tudo o que e pessoal vai em cascata', async () => {
  await db.exec(`delete from auth.users where id = '${B}'`)
  for (const t of ['steam_links', 'steam_user_games', 'steam_user_achievements']) {
    eq((await one(`select count(*)::int n from ${t} where user_id = $1`, [B])).n, 0, t)
  }
})

console.log(`\n${passed} ok, ${failures.length} falharam`)
if (failures.length) process.exit(1)
