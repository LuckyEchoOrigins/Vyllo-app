// A funcao search inteira, sem rede: o Deno e todas as APIs sao simulados e
// regista-se para onde a funcao pede. Prova que, sem TMDB_ENABLED=true e com
// WIKI_POSTERS=false, nenhum pedido vai ao TMDB nem a Wikipedia, e o que a
// pesquisa de filmes e series devolve entao.
//   node --test supabase/functions/search/search_offline_test.ts  (Node 23.6+)
import { test } from 'node:test'
import assert from 'node:assert/strict'

const vars: Record<string, string> = {
  SUPABASE_URL: 'https://supabase.test',
  ANTHROPIC_API_KEY: 'test-anthropic',
  TVDB_KEY: 'test-tvdb',
  TMDB_KEY: 'test-tmdb', // definida, como em producao
}
let handler: (req: Request) => Promise<Response>
;(globalThis as any).Deno = {
  env: { get: (name: string) => vars[name] },
  serve: (h: typeof handler) => { handler = h },
}

const requested: string[] = []
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })

// O que o Claude "responde" a cada pesquisa.
const claude: Record<string, unknown[]> = {
  heat: [{ title: 'Heat', year: 1995, isSeries: false, genre: 'Crime', runtime: 170 }],
  dark: [{ title: 'Dark', year: 2017, isSeries: true, totalSeasons: 3 }],
  // Filme que o TheTVDB nao conhece, e uma serie que o TVmaze so tem com outro nome.
  obscure: [{ title: 'Obscure Film', year: 2003, isSeries: false }],
  'money heist': [{ title: 'Money Heist', year: 2017, isSeries: true }],
}
// Pesquisas novas (a funcao guarda as respostas em cache por pesquisa).
claude['obscure film'] = claude.obscure
claude['obscure movie'] = claude.obscure

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  requested.push(url.host + url.pathname)
  const q = (url.searchParams.get('query') ?? url.searchParams.get('q') ?? '').toLowerCase()
  switch (url.host) {
    case 'supabase.test':
      return json({ id: 'user' })
    case 'api.anthropic.com': {
      const prompt = JSON.parse(String(init?.body)).messages[0].content as string
      const key = Object.keys(claude).find((k) => prompt.toLowerCase().includes(`"${k}"`)) ?? ''
      return json({ content: [{ text: JSON.stringify(claude[key] ?? []) }] })
    }
    case 'api4.thetvdb.com':
      if (url.pathname.endsWith('/login')) return json({ data: { token: 't' } })
      if (url.pathname.includes('/movies/')) return json({ data: { runtime: 170 } })
      if (url.searchParams.get('type') === 'movie' && q === 'heat') {
        return json({ data: [
          { name: 'Heat', year: '1986', image_url: 'https://artworks.thetvdb.com/heat86.jpg', tvdb_id: '86' },
          { name: 'Heat', year: '1995', image_url: 'https://artworks.thetvdb.com/heat95.jpg', tvdb_id: '95' },
        ] })
      }
      if (url.searchParams.get('type') === 'movie' && q === 'obscure film') {
        // Outro filme no topo da pesquisa: antes ficava este.
        return json({ data: [{ name: 'Obscure Films Vol. 2', year: '2010', image_url: 'https://artworks.thetvdb.com/other.jpg', tvdb_id: '7' }] })
      }
      return json({ data: [] })
    case 'api.tvmaze.com':
      if (url.pathname === '/search/shows' && q === 'dark') {
        return json([
          { show: { id: 1, name: 'Dark Matter', premiered: '2015-06-12', image: { original: 'https://static.tvmaze.com/darkmatter.jpg' } } },
          { show: { id: 2, name: 'Dark', premiered: '2017-12-01', image: { original: 'https://static.tvmaze.com/dark.jpg' } } },
        ])
      }
      if (url.pathname === '/search/shows' && q === 'money heist') {
        return json([{ show: { id: 3, name: 'La Casa de Papel', premiered: '2017-05-02', image: { original: 'https://static.tvmaze.com/lcdp.jpg' } } }])
      }
      if (url.pathname.endsWith('/episodes')) return json([{ season: 1 }, { season: 1 }, { season: 2 }])
      return json([])
    case 'api.themoviedb.org':
      return json({ results: [{ id: 1, poster_path: '/tmdb.jpg', release_date: '1995-12-15' }] })
    case 'en.wikipedia.org':
      return json({ query: { pages: { 1: { thumbnail: { source: 'https://upload.wikimedia.org/poster.jpg' } } } } })
    default:
      return json({}, 404)
  }
}) as typeof fetch

await import('./index.ts')

async function search(query: string) {
  requested.length = 0
  const res = await handler(new Request('https://fn.test/search', {
    method: 'POST',
    headers: { Authorization: 'Bearer x', 'content-type': 'application/json' },
    body: JSON.stringify({ query, cat: 'film', lang: 'pt' }),
  }))
  return { results: (await res.json()) as Array<{ title: string; cover: string | null; isSeries?: boolean; totalSeasons?: number }>, hosts: [...requested] }
}

const hit = (hosts: string[], host: string) => hosts.some((h) => h.startsWith(host))

test('sem TMDB_ENABLED nem Wikipedia: nenhum pedido ao TMDB nem a Wikipedia', async () => {
  vars.WIKI_POSTERS = 'false'
  for (const q of ['heat', 'dark', 'obscure', 'money heist']) {
    const { hosts } = await search(q)
    assert.equal(hit(hosts, 'api.themoviedb.org'), false, `TMDB em "${q}": ${hosts}`)
    assert.equal(hit(hosts, 'en.wikipedia.org'), false, `Wikipedia em "${q}": ${hosts}`)
  }
})

test('filme: cartaz do TheTVDB do mesmo nome e ano', async () => {
  const { results } = await search('heat')
  const heat = results.find((r) => r.title === 'Heat' && !r.isSeries)
  assert.equal(heat?.cover, 'https://artworks.thetvdb.com/heat95.jpg')
})

test('serie: cartaz do TVmaze da serie certa, nao da primeira da pesquisa', async () => {
  const { results } = await search('dark')
  const dark = results.find((r) => r.title === 'Dark')
  assert.equal(dark?.cover, 'https://static.tvmaze.com/dark.jpg')
  // As temporadas sao as dos episodios dessa serie no TVmaze.
  assert.equal(dark?.totalSeasons, 2)
})

test('sem correspondencia: sem capa (o cartao da Vyllo), nunca a de outra obra', async () => {
  const { results } = await search('obscure')
  assert.equal(results.find((r) => r.title === 'Obscure Film')?.cover, null)
  const { results: series } = await search('money heist')
  assert.equal(series.find((r) => r.title === 'Money Heist')?.cover, null)
})

test('controlo: com TMDB_ENABLED=true e a Wikipedia ligada, os pedidos voltam', async () => {
  vars.TMDB_ENABLED = 'true'
  delete vars.WIKI_POSTERS
  const { hosts } = await search('obscure film')
  assert.equal(hit(hosts, 'api.themoviedb.org'), true)
  delete vars.TMDB_ENABLED
  const { hosts: wiki } = await search('obscure movie')
  assert.equal(hit(wiki, 'api.themoviedb.org'), false)
  assert.equal(hit(wiki, 'en.wikipedia.org'), true)
})

async function post(body: unknown) {
  requested.length = 0
  const res = await handler(new Request('https://fn.test/search', {
    method: 'POST',
    headers: { Authorization: 'Bearer x', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  return { data: await res.json(), hosts: [...requested] }
}

test('importacoes (lookup): series so com o mesmo nome; nada do TMDB nem da Wikipedia', async () => {
  vars.WIKI_POSTERS = 'false'
  const { data, hosts } = await post({
    action: 'lookup', cat: 'film', lang: 'pt',
    items: [{ title: 'Dark', year: 2017, series: true }, { title: 'Money Heist', year: 2017, series: true }],
  })
  assert.equal(data.results[0][0]?.cover, 'https://static.tvmaze.com/dark.jpg')
  assert.deepEqual(data.results[1], [])
  assert.equal(hit(hosts, 'api.themoviedb.org'), false)
  assert.equal(hit(hosts, 'en.wikipedia.org'), false)
})

test('jogos: sem a Wikipedia como ultimo recurso de capa', async () => {
  claude.celeste = [{ title: 'Celeste', year: 2018 }]
  const { hosts } = await post({ query: 'celeste', cat: 'game', lang: 'pt' })
  assert.equal(hit(hosts, 'en.wikipedia.org'), false)
  // Controlo: com a Wikipedia ligada, e la que a capa do jogo acaba.
  delete vars.WIKI_POSTERS
  claude['celeste game'] = claude.celeste
  const { hosts: on } = await post({ query: 'celeste game', cat: 'game', lang: 'pt' })
  assert.equal(hit(on, 'en.wikipedia.org'), true)
})
