import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isAppId, LIMITS, nextCheck, parsePercentages, parsePlayer, parseSchema, steamLang, syncGame,
  type AppRow, type SyncDeps,
} from '../_shared/steam_achievements.ts'

const NOW = new Date('2026-11-19T12:00:00Z')

test('linguas da app -> Steam, com ingles por omissao', () => {
  assert.equal(steamLang('en'), 'english')
  assert.equal(steamLang('pt'), 'portuguese')
  assert.equal(steamLang('pt_BR'), 'brazilian')
  assert.equal(steamLang('es'), 'spanish')
  assert.equal(steamLang('de'), 'english')
  assert.equal(steamLang(null), 'english')
})

test('AppID: so inteiros positivos de 32 bits', () => {
  for (const ok of [1, 504230, 2 ** 31 - 1]) assert.ok(isAppId(ok))
  for (const bad of [0, -1, 1.5, 2 ** 31, '504230', null, NaN]) assert.ok(!isAppId(bad))
})

test('esquema: ocultas, campos em falta ficam nulos, entradas invalidas saem', () => {
  const s = parseSchema({
    game: {
      gameName: 'Celeste',
      availableGameStats: {
        achievements: [
          { name: 'CH1', displayName: 'Chapter 1', description: 'Done', icon: 'a.jpg', icongray: 'b.jpg', hidden: 0 },
          { name: 'SECRET', displayName: 'Secret', hidden: 1, icon: 'c.jpg' },
          { displayName: 'sem id' },
          { name: '   ' },
        ],
      },
    },
  })
  assert.equal(s.name, 'Celeste')
  assert.deepEqual(s.achievements.map((a) => a.api_name), ['CH1', 'SECRET'])
  assert.equal(s.achievements[1].hidden, true)
  assert.equal(s.achievements[1].description, null)
  assert.equal(s.achievements[1].icon_gray, null)
  assert.deepEqual(parseSchema({ game: {} }).achievements, [])
  assert.deepEqual(parseSchema(null).achievements, [])
})

test('percentagens: texto da Steam -> numero entre 0 e 100', () => {
  assert.deepEqual(
    parsePercentages({ achievementpercentages: { achievements: [
      { name: 'CH1', percent: '70.8' }, { name: 'X', percent: 'abc' }, { name: 'Y', percent: 12.345 },
    ] } }),
    { CH1: 70.8, Y: 12.35 },
  )
})

test('jogador: datas desconhecidas ficam 0 (nunca "agora")', () => {
  const r = parsePlayer(200, { playerstats: { success: true, achievements: [
    { apiname: 'A', achieved: 1, unlocktime: 1_700_000_000 },
    { apiname: 'B', achieved: 1, unlocktime: 0 },
    { apiname: 'C', achieved: 0, unlocktime: 0 },
  ] } })
  assert.deepEqual(r, { status: 'ok', unlocked: [
    { api_name: 'A', unlocktime: 1_700_000_000 }, { api_name: 'B', unlocktime: 0 },
  ] })
})

test('jogador: privado, sem conquistas, limites e falhas', () => {
  assert.deepEqual(parsePlayer(403, { playerstats: { error: 'Profile is not public', success: false } }), { status: 'private' })
  assert.deepEqual(parsePlayer(400, { playerstats: { error: 'Requested app has no stats', success: false } }), { status: 'none' })
  assert.deepEqual(parsePlayer(200, { playerstats: { success: true, gameName: 'X' } }), { status: 'none' })
  assert.deepEqual(parsePlayer(429, null), { status: 'error', rateLimited: true, keyRejected: false })
  assert.deepEqual(parsePlayer(401, null), { status: 'error', rateLimited: false, keyRejected: true })
  assert.deepEqual(parsePlayer(403, null), { status: 'error', rateLimited: false, keyRejected: true })
  assert.deepEqual(parsePlayer(500, null), { status: 'error', rateLimited: false, keyRejected: false })
  assert.deepEqual(parsePlayer(599, null), { status: 'error', rateLimited: false, keyRejected: false })
})

test('proxima verificacao: revisao, privado, sem conquistas e recuo com teto', () => {
  const h = (d: Date) => (d.getTime() - NOW.getTime()) / 3_600_000
  assert.equal(h(nextCheck('ok', 0, NOW)), LIMITS.periodicDays * 24)
  assert.equal(h(nextCheck('none', 0, NOW)), LIMITS.noneRecheckDays * 24)
  assert.equal(h(nextCheck('private', 0, NOW)), 24)
  assert.equal(h(nextCheck('error', 1, NOW)), 0.5)
  assert.equal(h(nextCheck('error', 3, NOW)), 2)
  assert.equal(h(nextCheck('error', 20, NOW)), 24)
})

// ── syncGame com dependencias falsas ─────────────────────────────────────────

type Call = { method: string; params: Record<string, string | number> }

function world(opts: {
  app?: AppRow
  player?: { status: number; json: unknown }
  schema?: Record<string, unknown>
  limit?: (user: string | null) => string | null
} = {}) {
  let app: AppRow = opts.app ?? null
  const steamCalls: Call[] = []
  const rpcCalls: { fn: string; args: Record<string, unknown> }[] = []
  const deps: SyncDeps = {
    now: () => NOW,
    app: async () => app,
    steam: async (method, params) => {
      steamCalls.push({ method, params })
      if (method === 'schema') {
        return { status: 200, json: opts.schema ?? { game: { gameName: 'G', availableGameStats: { achievements: [
          { name: 'A', displayName: `A-${params.l}` }, { name: 'B', displayName: `B-${params.l}`, hidden: 1 },
        ] } } } }
      }
      if (method === 'percentages') {
        return { status: 200, json: { achievementpercentages: { achievements: [{ name: 'A', percent: '3.2' }] } } }
      }
      return opts.player ?? { status: 200, json: { playerstats: { success: true, achievements: [
        { apiname: 'A', achieved: 1, unlocktime: 1_700_000_000 }, { apiname: 'B', achieved: 0, unlocktime: 0 },
      ] } } }
    },
    rpc: async (fn, args) => {
      rpcCalls.push({ fn, args })
      if (fn === 'steam_take_calls') return opts.limit?.(args.p_user as string | null) ?? null
      if (fn === 'steam_save_schema') {
        const count = (args.p_achievements as unknown[]).length
        app = {
          status: count > 0 ? 'ok' : (args.p_lang === 'english' ? 'none' : app?.status ?? 'none'),
          schema_at: { ...(app?.schema_at ?? {}), [args.p_lang as string]: NOW.toISOString() },
          percent_at: app?.percent_at ?? null,
        }
      }
      if (fn === 'steam_save_percentages') app = { ...app!, percent_at: NOW.toISOString() }
      if (fn === 'steam_save_player') return { unlocked: 1, total: 2, new: 1 }
      return null
    },
  }
  return { deps, steamCalls, rpcCalls }
}

const input = { userId: 'u1', steamId: '76561198000000001', appId: 504230, lang: 'english', hours: 12.5, failures: 0 }

test('primeira vez: esquema, percentagens e jogador; grava so as desbloqueadas', async () => {
  const w = world()
  const out = await syncGame(w.deps, input)
  assert.equal(out.result, 'saved')
  assert.deepEqual(w.steamCalls.map((c) => c.method), ['schema', 'percentages', 'player'])
  // O jogador vem da conta verificada e sem lingua (so ids e datas).
  assert.deepEqual(w.steamCalls[2].params, { appid: 504230, steamid: '76561198000000001' })
  const save = w.rpcCalls.find((c) => c.fn === 'steam_save_player')!
  assert.deepEqual(save.args.p_unlocked, [{ api_name: 'A', unlocktime: 1_700_000_000 }])
  assert.equal(save.args.p_status, 'ok')
  assert.equal(save.args.p_steam_id, '76561198000000001')
})

test('catalogo fresco: a segunda vez so chama o jogador', async () => {
  const w = world()
  await syncGame(w.deps, input)
  w.steamCalls.length = 0
  await syncGame(w.deps, input)
  assert.deepEqual(w.steamCalls.map((c) => c.method), ['player'])
})

test('outra lingua: so os textos dessa lingua sao pedidos, uma vez', async () => {
  const w = world()
  await syncGame(w.deps, input)
  w.steamCalls.length = 0
  await syncGame(w.deps, { ...input, lang: 'portuguese' })
  assert.deepEqual(w.steamCalls.map((c) => `${c.method}:${c.params.l ?? ''}`), ['schema:portuguese', 'player:'])
  const saves = w.rpcCalls.filter((c) => c.fn === 'steam_save_schema').map((c) => c.args.p_lang)
  assert.deepEqual(saves, ['english', 'portuguese'])
})

test('jogo sem conquistas: nao chama o jogador', async () => {
  const w = world({ schema: { game: { gameName: 'G', availableGameStats: {} } } })
  const out = await syncGame(w.deps, { ...input, lang: 'spanish' })
  assert.deepEqual(w.steamCalls.map((c) => c.method), ['schema'])
  assert.equal(out.result, 'saved')
  assert.equal(w.rpcCalls.find((c) => c.fn === 'steam_save_player')!.args.p_status, 'none')
})

test('limite do utilizador: sem chamada ao jogador e sem gravar', async () => {
  const w = world({ limit: (user) => (user ? 'user_hour' : null) })
  const out = await syncGame(w.deps, input)
  assert.deepEqual(out, { result: 'limited', reason: 'user_hour' })
  assert.ok(!w.steamCalls.some((c) => c.method === 'player'))
  assert.ok(!w.rpcCalls.some((c) => c.fn === 'steam_save_player'))
})

test('orcamento global esgotado: nem o catalogo e pedido', async () => {
  const w = world({ limit: () => 'global' })
  assert.deepEqual(await syncGame(w.deps, input), { result: 'limited', reason: 'global' })
  assert.equal(w.steamCalls.length, 0)
})

test('429 da Steam: pausa global e erro com recuo', async () => {
  const w = world({ player: { status: 429, json: null } })
  const out = await syncGame(w.deps, { ...input, failures: 2 })
  assert.equal(out.result, 'saved')
  assert.ok(w.rpcCalls.some((c) => c.fn === 'steam_pause'))
  const save = w.rpcCalls.find((c) => c.fn === 'steam_save_player')!
  assert.equal(save.args.p_status, 'error')
  assert.equal(save.args.p_next_check, new Date(NOW.getTime() + 15 * 8 * 60_000).toISOString())
})

test('perfil privado: estado privado, nada apagado (sem lista enviada)', async () => {
  const w = world({ player: { status: 403, json: { playerstats: { error: 'Profile is not public', success: false } } } })
  await syncGame(w.deps, input)
  const save = w.rpcCalls.find((c) => c.fn === 'steam_save_player')!
  assert.equal(save.args.p_status, 'private')
  assert.equal(save.args.p_unlocked, null)
})

test('nos registos nao vai a chave nem o SteamID', async () => {
  const logs: string[] = []
  const w = world({ player: { status: 500, json: null } })
  w.deps.log = (event, detail) => logs.push(`${event} ${JSON.stringify(detail)}`)
  await syncGame(w.deps, input)
  assert.equal(logs.length, 1)
  assert.ok(!logs[0].includes('76561198000000001'))
  assert.ok(!/key/i.test(logs[0].replace('keyRejected', '')))
})
