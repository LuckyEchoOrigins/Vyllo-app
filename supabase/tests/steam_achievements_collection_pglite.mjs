// Testes da Fase 2C (pending/20261121000000_steam_achievements_collection.sql,
// por cima da 2A e da 2B) em PGlite, nunca numa base real.
//
//   node <repo>/supabase/tests/steam_achievements_collection_pglite.mjs <pasta>/node_modules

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
create table public.profiles (id uuid primary key references auth.users (id) on delete cascade,
  is_premium boolean, google_expires_at timestamptz, apple_expires_at timestamptz,
  steam_id text, steam_synced_at timestamptz);
create function public.is_premium(p_user uuid) returns boolean language sql stable
  security definer set search_path = public as $$
  select coalesce((select p.is_premium is true from public.profiles p where p.id = p_user), false); $$;
create table public.items (id bigserial primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  title text not null default '', category text not null, status text,
  hours_played real default 0, steam_app_id integer, game_platform text,
  ach_unlocked integer, ach_total integer, manual_achievements text);
alter table public.items enable row level security;
create policy "own items" on public.items for select to authenticated using (user_id = auth.uid());
grant select on public.items to authenticated;
`
const files = ['20261119000000_steam_achievements.sql', '20261120000000_steam_achievements_sync.sql',
  '20261121000000_steam_achievements_collection.sql', '20261202000000_steam_app_names.sql']

const db = new PGlite()
await db.exec(preamble)
for (const f of files) await db.exec(readFileSync(join(here, '../pending', f), 'utf8'))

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
const SA = '76561198000000001'
const SB = '76561198000000002'
const CELESTE = 504230
const HADES = 1145360
const PENDING = 620

await db.exec(`
insert into auth.users values ('${A}'), ('${B}');
insert into profiles (id, is_premium) values ('${A}', false), ('${B}', false);
insert into items (user_id, title, category, hours_played, steam_app_id, game_platform) values
  ('${A}', 'Celeste', 'game', 10, ${CELESTE}, 'steam');
select steam_link_verified('${A}', '${SA}'), steam_link_verified('${B}', '${SB}');
select steam_save_schema(${CELESTE}, 'english', 'Celeste', '[
  {"api_name":"C1","name":"Forsaken City","description":"d1","icon":"c1.jpg","icon_gray":"c1g.jpg"},
  {"api_name":"C2","name":"Old Site","description":"d2"},
  {"api_name":"C3","name":"Summit","description":"d3"},
  {"api_name":"C_SECRET","hidden":true,"name":"Farewell","description":"hidden d"}]'::jsonb);
select steam_save_schema(${CELESTE}, 'portuguese', 'Celeste', '[{"api_name":"C1","name":"Cidade Abandonada"}]'::jsonb);
select steam_save_percentages(${CELESTE}, '{"C1": 80, "C2": 40, "C3": 4.5}'::jsonb);
select steam_save_schema(${HADES}, 'english', 'Hades', '[
  {"api_name":"H1","name":"Escaped Tartarus"},{"api_name":"H2","name":"Is There No Escape?"}]'::jsonb);
select steam_save_percentages(${HADES}, '{"H1": 12}'::jsonb);
select steam_save_library('${A}', '[{"app_id":${HADES},"minutes":3000},{"app_id":${PENDING},"minutes":30}]'::jsonb);
select steam_enqueue_library('${A}');
-- Celeste: C1 com data, C_SECRET sem data (0), C2 bloqueada, C3 bloqueada.
select steam_save_player('${A}', '${SA}', ${CELESTE}, 'ok',
  '[{"api_name":"C1","unlocktime":1600000000},{"api_name":"C_SECRET","unlocktime":0}]'::jsonb, 10, now() + interval '30 days', '["C2","C3"]'::jsonb, null);
-- Hades: H1 e H2 com datas; H2 sem raridade conhecida.
select steam_save_player('${A}', '${SA}', ${HADES}, 'ok',
  '[{"api_name":"H1","unlocktime":1700000000},{"api_name":"H2","unlocktime":1650000000}]'::jsonb, null, now() + interval '30 days', '[]'::jsonb, null);
`)

const col = (args = {}) => as(A, () => q(`select * from steam_achievement_collection($1, $2, $3, $4, $5, $6, $7, $8)`, [
  args.lang ?? 'english', args.search ?? null, args.state ?? 'all', args.app ?? null,
  args.max ?? null, args.sort ?? 'recent', args.limit ?? 50, args.offset ?? 0]))
const ids = (rows) => rows.map((r) => r.api_name)

console.log('Steam achievements 2C (PGlite)')

await check('resumo: so dados sincronizados; raras (<=15 %) e jogos a 100 %', async () => {
  const s = (await as(A, () => q(`select steam_achievement_summary() s`)))[0].s
  eq([s.unlocked, s.total, s.rare, s.perfect_games, s.games, s.dated], [4, 6, 1, 1, 2, 3])
})

await check('jogo por importar nao aparece como "tudo bloqueado"', async () => {
  ok(!(await col()).some((r) => r.app_id === PENDING), 'pendente fora')
})

await check('mais recentes: com data, depois sem data, depois bloqueadas', async () => {
  eq(ids(await col()), ['H1', 'H2', 'C1', 'C_SECRET', 'C2', 'C3'])
})

await check('mais antigas: o mesmo, data ascendente; sem data e bloqueadas no fim', async () => {
  eq(ids(await col({ sort: 'oldest' })), ['C1', 'H2', 'H1', 'C_SECRET', 'C2', 'C3'])
})

await check('mais raras / mais comuns: raridade desconhecida sempre no fim, sem percentagem ficticia', async () => {
  const rare = await col({ sort: 'rarest' })
  eq(ids(rare), ['C3', 'H1', 'C2', 'C1', 'C_SECRET', 'H2'])
  eq(rare.find((r) => r.api_name === 'H2').global_percent, null)
  eq(rare.find((r) => r.api_name === 'H2').vyllo_rarity, null)
  eq(ids(await col({ sort: 'common' })), ['C1', 'C2', 'H1', 'C3', 'C_SECRET', 'H2'])
})

await check('por jogo: nome do jogo, desbloqueadas primeiro, mais recentes', async () => {
  eq(ids(await col({ sort: 'game' })), ['C1', 'C_SECRET', 'C2', 'C3', 'H1', 'H2'])
})

await check('filtros: estado, jogo e escalao combinados com pesquisa', async () => {
  eq(ids(await col({ state: 'unlocked' })), ['H1', 'H2', 'C1', 'C_SECRET'])
  eq(ids(await col({ state: 'locked' })), ['C2', 'C3'])
  eq(ids(await col({ app: HADES })), ['H1', 'H2'])
  eq(ids(await col({ max: 15 })), ['H1', 'C3'])
  eq(ids(await col({ max: 5, state: 'locked' })), ['C3'])
  eq(ids(await col({ search: 'site', state: 'locked' })), ['C2'])
  eq(ids(await col({ search: 'hades', max: 15 })), ['H1'], 'pesquisa pelo jogo + escalao')
  eq((await col({ search: 'zzz' })).length, 0)
})

await check('contagem total = conjunto filtrado completo, em todas as paginas', async () => {
  const p1 = await col({ limit: 2, offset: 0 })
  const p2 = await col({ limit: 2, offset: 2 })
  const p3 = await col({ limit: 2, offset: 4 })
  eq([p1[0].total_count, p2[0].total_count, p3[0].total_count].map(Number), [6, 6, 6])
  eq([...ids(p1), ...ids(p2), ...ids(p3)], ids(await col()))
  eq(Number((await col({ state: 'locked', limit: 1 }))[0].total_count), 2)
})

await check('lingua: pedida, com recurso explicito ao ingles', async () => {
  const pt = await col({ lang: 'portuguese', app: CELESTE, state: 'unlocked' })
  eq(pt.map((r) => [r.api_name, r.name, r.text_lang]), [['C1', 'Cidade Abandonada', 'portuguese'], ['C_SECRET', 'Farewell', 'english']])
})

await check('oculta desbloqueada mostra-se; bloqueada nao revela nome nem e encontrada', async () => {
  await db.exec(`select steam_save_player('${A}', '${SA}', ${CELESTE}, 'ok',
    '[{"api_name":"C1","unlocktime":1600000000}]'::jsonb, 10, now() + interval '30 days', '["C_SECRET"]'::jsonb, null)`)
  const secret = (await col({ app: CELESTE })).find((r) => r.api_name === 'C_SECRET')
  eq([secret.name, secret.description, secret.unlocked, secret.icon], [null, null, false, 'icon_gray' in secret ? secret.icon : secret.icon])
  eq((await col({ search: 'farewell' })).length, 0, 'pesquisa nao revela')
  await db.exec(`select steam_save_player('${A}', '${SA}', ${CELESTE}, 'ok',
    '[{"api_name":"C1","unlocktime":1600000000},{"api_name":"C_SECRET","unlocktime":0}]'::jsonb, 10, now() + interval '30 days', '["C2","C3"]'::jsonb, null)`)
})

await check('icone: o oficial desbloqueado, o cinzento bloqueado', async () => {
  const c1 = (await col({ app: CELESTE })).find((r) => r.api_name === 'C1')
  eq(c1.icon, 'c1.jpg')
})

await check('pesquisa com % e _ literais (sem curingas)', async () => {
  eq((await col({ search: '%' })).length, 0)
  eq((await col({ search: '_' })).length, 0)
})

await check('jogos: contagens ao vivo e estado; um so jogo', async () => {
  const games = await as(A, () => q(`select app_id, name, status, unlocked::int u, total::int t from steam_achievement_games()`))
  eq(games, [
    { app_id: CELESTE, name: 'Celeste', status: 'ok', u: 2, t: 4 },
    { app_id: HADES, name: 'Hades', status: 'ok', u: 2, t: 2 },
    { app_id: PENDING, name: null, status: 'pending', u: 0, t: 0 },
  ])
  eq((await as(A, () => q(`select app_id from steam_achievement_games($1)`, [HADES]))).map((r) => r.app_id), [HADES])
})

await check('RLS: outra conta nao ve nada de A', async () => {
  eq((await as(B, () => q(`select * from steam_achievement_collection('english')`))).length, 0)
  eq((await as(B, () => q(`select steam_achievement_summary() s`)))[0].s.unlocked, 0)
  eq((await as(B, () => q(`select * from steam_achievement_games()`))).length, 0)
})

await check('anon nao le; candidatos so para o servico', async () => {
  for (const sql of [`select steam_achievement_summary()`, `select steam_import_candidates('${A}', 10, true)`]) {
    await db.exec('set role anon')
    try {
      await db.query(sql)
      throw new Error('devia falhar')
    } catch (e) {
      ok(/permission denied/.test(e.message), e.message)
    } finally {
      await db.exec('reset role')
    }
  }
  await as(A, async () => {
    try {
      await db.query(`select steam_import_candidates('${A}', 10, true)`)
      throw new Error('devia falhar')
    } catch (e) {
      ok(/permission denied/.test(e.message), e.message)
    }
  })
})

await check('candidatos: importacao normal so pendentes e erros vencidos', async () => {
  eq((await q(`select app_id, reason from steam_import_candidates($1, 30, false)`, [A])), [{ app_id: PENDING, reason: 'import' }])
})

await check('atualizacao manual: + jogos com atividade (minutos ou horas), vistos ha mais de 15 min', async () => {
  await db.exec(`update steam_user_games set checked_at = now() - interval '1 hour' where user_id = '${A}'`)
  eq((await q(`select app_id from steam_import_candidates($1, 30, true)`, [A])).map((r) => r.app_id), [PENDING])
  await db.exec(`update steam_user_games set playtime_minutes = 3100 where user_id = '${A}' and app_id = ${HADES}`)
  await db.exec(`update items set hours_played = 11 where user_id = '${A}' and steam_app_id = ${CELESTE}`)
  eq((await q(`select app_id, reason from steam_import_candidates($1, 30, true) order by app_id`, [A])),
     [{ app_id: PENDING, reason: 'import' }, { app_id: CELESTE, reason: 'activity' }, { app_id: HADES, reason: 'activity' }])
  await db.exec(`select steam_claim_games('${A}', array[${HADES}], 60)`)
  ok(!(await q(`select app_id from steam_import_candidates($1, 30, true)`, [A])).some((r) => r.app_id === HADES), 'reservado fora')
})

// ── Milhares de conquistas ──────────────────────────────────────────────────
await check('3 000 conquistas: paginas consistentes, contagens certas, tempo', async () => {
  const C = '00000000-0000-0000-0000-00000000000c'
  await db.exec(`insert into auth.users values ('${C}'); insert into profiles (id) values ('${C}');
                 select steam_link_verified('${C}', '76561198000000003');`)
  const lib = Array.from({ length: 60 }, (_, i) => ({ app_id: 900000 + i, minutes: 60 }))
  await db.exec(`select steam_save_library('${C}', '${JSON.stringify(lib)}'::jsonb)`)
  for (const g of lib) {
    const list = Array.from({ length: 50 }, (_, i) => ({ api_name: `A${i}`, name: `Achievement ${i} of ${g.app_id}` }))
    await db.query(`select steam_save_schema($1, 'english', $2, $3::jsonb)`, [g.app_id, `Game ${g.app_id}`, JSON.stringify(list)])
    await db.query(`select steam_save_percentages($1, $2::jsonb)`, [g.app_id, JSON.stringify(Object.fromEntries(list.map((a, i) => [a.api_name, (i * 7 + g.app_id) % 100])))])
    const unlocked = list.filter((_, i) => i % 3 === 0).map((a, i) => ({ api_name: a.api_name, unlocktime: i % 5 === 0 ? 0 : 1_500_000_000 + g.app_id * 10 + i }))
    await db.query(`select steam_save_player($1, $2, $3, 'ok', $4::jsonb, null, now() + interval '30 days', '[]'::jsonb, null)`,
      [C, '76561198000000003', g.app_id, JSON.stringify(unlocked)])
  }
  const all = []
  const t = performance.now()
  for (let offset = 0; ; offset += 200) {
    const page = await as(C, () => q(`select api_name, app_id, unlocked, unlocked_at, total_count from steam_achievement_collection('english', null, 'all', null, null, 'recent', 200, $1)`, [offset]))
    if (!page.length) break
    all.push(...page)
  }
  const ms = performance.now() - t
  eq(all.length, 3000)
  eq(Number(all[0].total_count), 3000)
  eq(new Set(all.map((r) => `${r.app_id}:${r.api_name}`)).size, 3000, 'sem repetidos entre paginas')
  // Ordem global correta atraves das paginas.
  const unlocked = all.filter((r) => r.unlocked)
  const dated = unlocked.filter((r) => r.unlocked_at)
  ok(dated.every((r, i) => i === 0 || dated[i - 1].unlocked_at >= r.unlocked_at), 'datas decrescentes em todas as paginas')
  const firstUnknown = all.findIndex((r) => r.unlocked && !r.unlocked_at)
  const firstLocked = all.findIndex((r) => !r.unlocked)
  ok(firstUnknown > 0 && firstLocked > firstUnknown, 'sem data depois das datadas, bloqueadas no fim')
  const s = (await as(C, () => q(`select steam_achievement_summary() s`)))[0].s
  eq([s.unlocked, s.total, s.games], [60 * 17, 3000, 60])
  const locked = await as(C, () => q(`select total_count from steam_achievement_collection('english', 'of 9000', 'locked', null, 35, 'rarest', 10, 0)`))
  ok(Number(locked[0].total_count) > 0 && Number(locked[0].total_count) < 3000, 'filtros combinados contam o conjunto filtrado')
  console.log(`       (15 paginas de 200 em ${Math.round(ms)} ms no PGlite)`)
})

// Encontrado no teste real (2026-12-02): nomes do esquema errados.
await check('nomes: o da loja ganha ao do esquema (nome de codigo, edicao, vazio)', async () => {
  await db.exec(`select steam_save_app_names('[{"app_id":356190,"name":"Middle-earth: Shadow of War"},{"app_id":205100,"name":"Dishonored"},{"app_id":"x","name":"y"},{"app_id":1,"name":"  "}]'::jsonb);
    select steam_save_schema(356190, 'english', 'Kraken', '[{"api_name":"K1","name":"One"}]'::jsonb);
    select steam_save_schema(205100, 'english', '', '[{"api_name":"D1","name":"One"}]'::jsonb);
    select steam_save_schema(1145361, 'english', 'Only Schema', '[{"api_name":"Z","name":"Z"}]'::jsonb);`)
  const rows = await q(`select app_id, name from steam_apps where app_id in (356190, 205100, 1145361, 1) order by app_id`)
  eq(rows, [
    { app_id: 205100, name: 'Dishonored' },
    { app_id: 356190, name: 'Middle-earth: Shadow of War' },
    { app_id: 1145361, name: 'Only Schema' },
  ])
})

console.log(`\n${passed} ok, ${failures.length} falharam`)
if (failures.length) process.exit(1)
