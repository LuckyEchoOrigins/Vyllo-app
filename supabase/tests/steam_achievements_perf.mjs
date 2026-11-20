// Desempenho da Fase 2B: importacao de bibliotecas com 10, 100, 500 e 1000
// jogos, com a logica real (_shared/steam_achievements.ts) e as funcoes SQL
// reais (2A + 2B) num PostgreSQL em memoria (PGlite). A Steam e simulada:
// nenhuma rede, nenhuma chave.
//
//   cd <pasta temporaria> && npm i @electric-sql/pglite@0.4.6
//   node <repo>/supabase/tests/steam_achievements_perf.mjs <pasta temporaria>/node_modules
//
// Pressupostos (iguais a steam_achievements_cost.mjs): 75 % dos jogos com
// conquistas, 50 por jogo, 35 % desbloqueadas, 10 % sem data (unlocktime 0).
// Mede: chamadas a Steam (catalogo vs jogador), lotes da app, tempo de
// processamento na base, linhas e espaco, e o tempo real imposto pelos
// limites por conta. Os limites sao contados, nao aplicados (para medir tudo).

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(join(process.argv[2] ?? join(here, 'node_modules'), 'x.js'))
const { PGlite } = await import(pathToFileURL(require.resolve('@electric-sql/pglite')).href)
const { LIMITS, refreshLibrary, syncGame } = await import(
  pathToFileURL(join(here, '../functions/_shared/steam_achievements.ts')).href)

const preamble = `
create schema auth;
create table auth.users (id uuid primary key);
create function auth.uid() returns uuid language sql stable
  as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create role anon; create role authenticated; create role service_role;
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
`
const m2a = readFileSync(join(here, '../pending/20261119000000_steam_achievements.sql'), 'utf8')
const m2b = readFileSync(join(here, '../pending/20261120000000_steam_achievements_sync.sql'), 'utf8')

const PER_GAME = 50
// Gerador deterministico (os resultados repetem-se).
let seed = 42
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)

function fakeSteam(games, counter) {
  const withAch = new Map(games.map((id) => [id, rnd() < 0.75]))
  return async (method, params) => {
    counter[method] = (counter[method] ?? 0) + 1
    const id = Number(params.appid ?? params.gameid)
    if (method === 'owned') {
      return { status: 200, json: { response: { game_count: games.length,
        games: games.map((g) => ({ appid: g, playtime_forever: 60 + (g % 900) })) } } }
    }
    if (method === 'schema') {
      const list = withAch.get(id) ? Array.from({ length: PER_GAME }, (_, i) => ({
        name: `ACH_${i}`, displayName: `Achievement ${i} (${params.l})`, description: `Do thing ${i}`,
        hidden: i % 10 === 0 ? 1 : 0,
        icon: `https://cdn.example/${id}/${i}.jpg`, icongray: `https://cdn.example/${id}/${i}g.jpg` })) : []
      return { status: 200, json: { game: { gameName: `Game ${id}`, availableGameStats: list.length ? { achievements: list } : {} } } }
    }
    if (method === 'percentages') {
      return { status: 200, json: { achievementpercentages: { achievements:
        Array.from({ length: PER_GAME }, (_, i) => ({ name: `ACH_${i}`, percent: String(100 / (i + 1)) })) } } }
    }
    // player
    if (!withAch.get(id)) return { status: 200, json: { playerstats: { success: true, gameName: 'x' } } }
    return { status: 200, json: { playerstats: { success: true, achievements: Array.from({ length: PER_GAME }, (_, i) => {
      const got = rnd() < 0.35
      return { apiname: `ACH_${i}`, achieved: got ? 1 : 0, unlocktime: got ? (rnd() < 0.1 ? 0 : 1_500_000_000 + i * 3600) : 0 }
    }) } } }
  }
}

function rpcFor(db, counter) {
  return async (fn, args) => {
    if (fn === 'steam_take_calls') { counter.taken = (counter.taken ?? 0) + Number(args.p_calls); return null }
    if (fn === 'steam_pause') return null
    const keys = Object.keys(args)
    const vals = keys.map((k) => {
      const v = args[k]
      if (v == null) return null
      if (k === 'p_app_ids') return `{${v.join(',')}}`
      return typeof v === 'object' ? JSON.stringify(v) : v
    })
    const t = performance.now()
    const r = await db.query(`select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`, vals)
    counter.dbMs = (counter.dbMs ?? 0) + (performance.now() - t)
    counter.rpc = (counter.rpc ?? 0) + 1
    return r.rows[0]?.r ?? null
  }
}

async function scenario(size) {
  const db = new PGlite()
  await db.exec(preamble)
  await db.exec(m2a)
  await db.exec(m2b)
  const U = '00000000-0000-0000-0000-0000000000a1'
  const S = '76561198000000001'
  await db.exec(`insert into auth.users values ('${U}'); insert into profiles (id, is_premium) values ('${U}', true);
                 select steam_link_verified('${U}', '${S}');`)
  // Metade da biblioteca tambem esta na colecao Vyllo.
  const games = Array.from({ length: size }, (_, i) => 10_000 + i * 10)
  await db.exec(`insert into items (user_id, title, category, hours_played, steam_app_id, game_platform)
    select '${U}', 'g' || g, 'game', 1, g, 'steam' from unnest(array[${games.filter((_, i) => i % 2 === 0).join(',')}]::int[]) g`)

  const counter = {}
  const deps = {
    steam: fakeSteam(games, counter),
    rpc: rpcFor(db, counter),
    app: async (id) => (await db.query(`select status, schema_at, percent_at from steam_apps where app_id = $1`, [id])).rows[0] ?? null,
    now: () => new Date(),
  }
  const started = performance.now()
  await deps.rpc('steam_enqueue_library', { p_user: U })
  await refreshLibrary(deps, U, S)
  let batches = 0
  for (;;) {
    const pending = (await db.query(
      `select app_id, failures from steam_user_games where user_id = $1 and status = 'pending' order by next_check_at limit ${LIMITS.importBatch * 2}`, [U])).rows
    if (!pending.length) break
    const mine = new Set(await deps.rpc('steam_claim_games', { p_user: U, p_app_ids: pending.map((g) => g.app_id), p_seconds: 120 }))
    const batch = pending.filter((g) => mine.has(g.app_id)).slice(0, LIMITS.importBatch)
    // Como em steam-achievements: as reservas a mais sao libertadas.
    await deps.rpc('steam_release_games', { p_user: U, p_app_ids: [...mine].filter((id) => !batch.some((g) => g.app_id === id)) })
    batches++
    for (const g of batch) {
      await syncGame(deps, { userId: U, steamId: S, appId: g.app_id, lang: 'portuguese', hours: 1, failures: g.failures })
    }
  }
  const ms = performance.now() - started
  const coldCalls = { ...counter }

  // Segunda passagem: tudo fresco -> nenhuma chamada a Steam sem atividade.
  const due = (await db.query(`select count(*)::int n from steam_due_games(500, 1000)`)).rows[0].n

  // Outra conta com a mesma biblioteca: o catalogo ja esta guardado.
  const U2 = '00000000-0000-0000-0000-0000000000a2'
  await db.exec(`insert into auth.users values ('${U2}'); insert into profiles (id, is_premium) values ('${U2}', true);
                 select steam_link_verified('${U2}', '76561198000000002');`)
  const warm = {}
  const deps2 = { ...deps, steam: fakeSteam(games, warm), rpc: rpcFor(db, warm) }
  await refreshLibrary(deps2, U2, '76561198000000002')
  for (const g of (await db.query(`select app_id from steam_user_games where user_id = $1`, [U2])).rows) {
    await syncGame(deps2, { userId: U2, steamId: '76561198000000002', appId: g.app_id, lang: 'portuguese', hours: null, failures: 0 })
  }

  const size_ = async (t) => Number((await db.query(`select pg_total_relation_size('public.${t}') b`)).rows[0].b)
  const rows = async (t) => (await db.query(`select count(*)::int n from public.${t}`)).rows[0].n
  const player = coldCalls.player ?? 0
  const out = {
    jogos: size,
    lotes: batches,
    'Steam frio (cat/jogador/bib)': `${(coldCalls.schema ?? 0) + (coldCalls.percentages ?? 0)}/${player}/${coldCalls.owned ?? 0}`,
    'Steam 2.a conta (cat/jogador)': `${(warm.schema ?? 0) + (warm.percentages ?? 0)}/${warm.player ?? 0}`,
    'por fazer depois': due,
    'base (ms/jogo)': Math.round((coldCalls.dbMs ?? 0) / size * 10) / 10,
    'total (s)': Math.round(ms / 100) / 10,
    'conquistas pessoais': await rows('steam_user_achievements'),
    'catalogo (linhas)': await rows('steam_achievements'),
    'espaco pessoal (KB)': Math.round((await size_('steam_user_achievements') + await size_('steam_user_games')) / 1024),
    'espaco catalogo (KB)': Math.round((await size_('steam_achievements') + await size_('steam_apps')) / 1024),
    // Limites por conta (chamadas pessoais = jogador + biblioteca).
    'horas c/ app aberta': Math.round(((player + 1) / LIMITS.userPerHour) * 10) / 10,
    'dias no limite diario': Math.ceil((player + 1) / LIMITS.userPerDay),
  }
  await db.close()
  return out
}

const results = []
for (const n of [10, 100, 500, 1000]) {
  process.stdout.write(`a simular ${n} jogos...\n`)
  results.push(await scenario(n))
}
console.table(results)
console.log(`Limites: ${LIMITS.userPerHour}/h e ${LIMITS.userPerDay}/dia por conta; ${LIMITS.globalPerDay}/dia global; lotes de ${LIMITS.importBatch}.`)
