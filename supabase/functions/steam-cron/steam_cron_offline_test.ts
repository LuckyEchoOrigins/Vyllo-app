// node --test supabase/functions/steam-cron/steam_cron_offline_test.ts  (Node 23.6+)
// O steam-cron sem rede: a Steam e a base de dados simuladas. Nenhuma linha de
// horas jogadas sem horas novas na Steam (atividade fantasma, P0 2026-11-07).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isRoundingOf, steamHours } from '../_shared/steam_hours.ts'

type Game = { id: number; hours_played: number; steam_app_id: number; status?: string }

let handler: (req: Request) => Promise<Response>
;(globalThis as any).Deno = {
  env: {
    get: (name: string) =>
      ({ SUPABASE_URL: 'https://supabase.test', SUPABASE_SERVICE_ROLE_KEY: 'service', STEAM_API_KEY: 'key' } as Record<string, string>)[name],
  },
  serve: (h: typeof handler) => { handler = h },
}

const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } })

/** Uma corrida do steam-cron: devolve o que escreveu nos itens e no registo. */
async function run(games: Game[], minutes: Record<number, number>, syncedHoursAgo = 1) {
  const patches: { id: number; body: Record<string, unknown> }[] = []
  const logged: { item: number; delta: number; note: string }[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes('steampowered.com')) {
      return json({
        response: {
          game_count: Object.keys(minutes).length,
          games: Object.entries(minutes).map(([appid, playtime_forever]) => ({ appid: Number(appid), playtime_forever })),
        },
      })
    }
    const body = init?.body ? JSON.parse(String(init.body)) : null
    if (url.includes('/rest/v1/profiles') && (init?.method ?? 'GET') === 'GET') {
      return json([{
        id: 'u1',
        steam_id: '1',
        is_premium: true,
        google_expires_at: null,
        apple_expires_at: null,
        steam_synced_at: new Date(Date.now() - syncedHoursAgo * 3_600_000).toISOString(),
      }])
    }
    if (url.includes('/rest/v1/items') && (init?.method ?? 'GET') === 'GET') {
      return json(games.map((g) => ({ title: 'G', status: 'in_progress', game_platform: 'steam', start_date: '2026-01-01', ...g })))
    }
    if (url.includes('/rest/v1/items')) {
      patches.push({ id: Number(/id=eq\.(\d+)/.exec(url)![1]), body })
      return json(null)
    }
    if (url.includes('rpc/steam_log_hours')) {
      logged.push({ item: body.p_item_id, delta: body.p_delta, note: body.p_note })
      return json(null)
    }
    if (url.includes('/rest/v1/activity_log')) {
      for (const row of body) if (row.field === 'hours') logged.push({ item: row.item_id, delta: row.delta, note: row.note })
      return json(null)
    }
    return json(null)
  }) as typeof fetch
  if (!handler) await import('./index.ts')
  await handler(new Request('https://x.test'))
  return { patches, logged }
}

test('the real cases: Rocket League and Buckshot Roulette', () => {
  assert.equal(steamHours(54363), 906.1)
  assert.equal(steamHours(69), 1.2)
  assert.ok(isRoundingOf(906.0, 54363))
  assert.ok(isRoundingOf(906.1, 54363))
  assert.ok(isRoundingOf(1.1, 69))
  assert.ok(isRoundingOf(1.2, 69))
})

test('rounding at the limits: ties go up, whatever the float is', () => {
  for (const [minutes, hours] of [[0, 0], [2, 0], [3, 0.1], [9, 0.2], [21, 0.4], [51, 0.9], [57, 1], [60, 1], [54369, 906.2]] as const) {
    assert.equal(steamHours(minutes), hours, `${minutes} min`)
  }
  assert.equal(steamHours(null), 0)
  assert.equal(steamHours(undefined), 0)
})

test('every minute value: one result per value, and it is a rounding of itself', () => {
  const oldCron = (m: number) => Math.round((m / 60) * 10) / 10
  for (let m = 0; m < 600000; m++) {
    const h = steamHours(m)
    assert.equal(h, oldCron(m))
    assert.ok(isRoundingOf(h, m), `${m} min`)
  }
})

test('no new Steam hours: nothing written, nothing logged', async () => {
  const { patches, logged } = await run([{ id: 115, hours_played: 906.1, steam_app_id: 252950 }], { 252950: 54363 })
  assert.deepEqual(patches, [])
  assert.deepEqual(logged, [])
})

test('a low value left by an old app is fixed silently, never logged as played', async () => {
  const { patches, logged } = await run(
    [
      { id: 115, hours_played: 906.0, steam_app_id: 252950 },
      { id: 166, hours_played: 1.1, steam_app_id: 2835570 },
    ],
    { 252950: 54363, 2835570: 69 },
  )
  assert.deepEqual(logged, [])
  assert.deepEqual(patches, [
    { id: 115, body: { hours_played: 906.1 } },
    { id: 166, body: { hours_played: 1.2 } },
  ])
})

test('the old loop is gone: an old app lowering the value again logs nothing', async () => {
  let stored = 906.1
  for (let open = 0; open < 5; open++) {
    stored = 906.0 // uma app antiga com uma resposta em cache
    const { patches, logged } = await run([{ id: 115, hours_played: stored, steam_app_id: 252950 }], { 252950: 54363 })
    assert.deepEqual(logged, [])
    stored = patches[0].body.hours_played as number
    assert.equal(stored, 906.1)
  }
})

test('real new hours are written and logged', async () => {
  const { patches, logged } = await run([{ id: 115, hours_played: 906.1, steam_app_id: 252950 }], { 252950: 54372 })
  assert.equal(patches[0].body.hours_played, 906.2)
  assert.ok(patches[0].body.updated_at)
  assert.deepEqual(logged, [{ item: 115, delta: 0.1, note: 'steam' }])
})

test('a real small correction by Steam is applied, not ignored forever', async () => {
  // 54 372 min = 906,2 h; guardado 906,3: 0,1 h a mais, fora do arredondamento.
  const { patches, logged } = await run([{ id: 115, hours_played: 906.3, steam_app_id: 252950 }], { 252950: 54372 })
  assert.equal(patches[0].body.hours_played, 906.2)
  assert.deepEqual(logged, [])
})

test('Vyllo Playtime: 2-decimal hours within rounding do not become played hours', async () => {
  // 0,5 + 0,67 h das sessoes = 1,17; a Steam diz 69 min (1,15 h).
  const { logged } = await run([{ id: 166, hours_played: 1.17, steam_app_id: 2835570 }], { 2835570: 69 })
  assert.deepEqual(logged, [])
  // Sessao por refletir na Steam (ainda 906,05 h): nao e um registo de horas.
  const lag = await run([{ id: 115, hours_played: 906.9, steam_app_id: 252950 }], { 252950: 54363 })
  assert.deepEqual(lag.logged, [])
})

test('a game without sessions: real hours in the first read go to the import', async () => {
  // Salto maior do que o tempo desde a ultima sincronizacao: historico.
  const { logged } = await run([{ id: 7, hours_played: 0, steam_app_id: 10 }], { 10: 600 })
  assert.deepEqual(logged, [{ item: 7, delta: 10, note: 'steam_import' }])
})

test('a 0 from Steam never erases hours', async () => {
  const { patches, logged } = await run([{ id: 115, hours_played: 906.1, steam_app_id: 252950 }], { 252950: 0 })
  assert.deepEqual(patches, [])
  assert.deepEqual(logged, [])
})
