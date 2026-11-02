// node --test supabase/functions/tv/tv_offline_test.ts  (Node 23.6+)
// A funcao tv sem rede: o TVmaze simulado devolve outra serie no singlesearch.
import { test } from 'node:test'
import assert from 'node:assert/strict'

let handler: (req: Request) => Promise<Response>
;(globalThis as any).Deno = {
  env: { get: (name: string) => ({ SUPABASE_URL: 'https://supabase.test', SUPABASE_ANON_KEY: 'anon' } as Record<string, string>)[name] },
  serve: (h: typeof handler) => { handler = h },
}
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } })
const nextEp = { season: 3, number: 1, name: 'Ep', airdate: '2026-12-01' }
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  if (url.host === 'supabase.test') return json({ id: 'user' })
  const q = (url.searchParams.get('q') ?? '').toLowerCase()
  // Pesquisa por "Dark": o TVmaze devolve a serie certa; por "Money Heist", outra.
  if (q === 'dark') return json({ name: 'Dark', premiered: '2017-12-01', status: 'Ended', _embedded: { nextepisode: nextEp } })
  if (q === 'money heist') return json({ name: 'La Casa de Papel', premiered: '2017-05-02', status: 'Ended', _embedded: { nextepisode: nextEp } })
  return json(null)
}) as typeof fetch

const { sameShow } = await import('./index.ts')

async function next(title: string, year?: number) {
  const res = await handler(new Request('https://fn.test/tv', {
    method: 'POST',
    headers: { Authorization: 'Bearer x', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'next', title, year }),
  }))
  return res.json()
}

test('o proximo episodio e o da serie certa', async () => {
  assert.equal((await next('Dark', 2017)).airDate, '2026-12-01')
  assert.equal((await next('Dark')).airDate, '2026-12-01') // apps antigas, sem ano
})

test('outra serie no singlesearch: sem episodio nem estado', async () => {
  assert.deepEqual(await next('Money Heist', 2017), { status: null })
})

test('o ano, quando a app o manda, tem de estar perto', async () => {
  assert.deepEqual(await next('Dark', 2005), { status: null })
  assert.equal(sameShow({ name: 'Dark', premiered: '2017-12-01' }, 'dark', 2018), true)
  assert.equal(sameShow({ name: "Grey's Anatomy", premiered: null }, 'Greys Anatomy', 2005), true)
  assert.equal(sameShow(null, 'Dark', null), false)
})
