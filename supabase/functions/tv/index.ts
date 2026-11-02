const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const CACHE = new Map<string, { t: number; data: unknown }>()
const TTL = 1000 * 60 * 60 * 12

function cacheGet(k: string) {
  const v = CACHE.get(k)
  return v && Date.now() - v.t < TTL ? v.data : null
}
function cacheSet(k: string, data: unknown) {
  if (CACHE.size >= 400) CACHE.delete(CACHE.keys().next().value)
  CACHE.set(k, { t: Date.now(), data })
}

/** Titulo para comparar: minusculas, sem acentos, apostrofos nem pontuacao. */
function normTitle(s: string): string {
  return (s || '').toLowerCase().replace(/['’]/g, '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()
}

/**
 * O singlesearch devolve sempre uma serie, mesmo que seja outra: so conta a
 * do mesmo nome e, se a app mandar o ano, a um ano de distancia no maximo.
 */
export function sameShow(show: { name?: string | null; premiered?: string | null } | null, title: string, year: number | null): boolean {
  const want = normTitle(title)
  if (!show || !want || normTitle(show.name ?? '') !== want) return false
  const premiered = parseInt(String(show.premiered ?? '').slice(0, 4))
  if (!year || !Number.isFinite(premiered)) return true
  return Math.abs(premiered - year) <= 1
}

async function nextEpisodeOf(title: string, year: number | null = null) {
  const ck = `tv:${(title || '').toLowerCase()}:${year ?? ''}`
  const hit = cacheGet(ck)
  if (hit !== null) return hit

  let out = null
  try {
    const r = await fetch(
      `https://api.tvmaze.com/singlesearch/shows?q=${encodeURIComponent(title)}&embed=nextepisode`,
      { signal: AbortSignal.timeout(6000) }
    )
    if (r.ok) {
      const found = await r.json()
      // Outra serie: nem episodio nem estado, em vez dos dela.
      const show = sameShow(found, title, year) ? found : null
      const ep = show?._embedded?.nextepisode
      if (ep && ep.airdate) {
        out = { season: ep.season, number: ep.number, name: ep.name || '', airDate: ep.airdate, status: show.status || null }
      } else {
        out = { status: show?.status || null }
      }
    }
  } catch { /* timeout or network error */ }
  cacheSet(ck, out)
  return out
}

async function verifyAuth(req: Request): Promise<boolean> {
  const auth = req.headers.get('Authorization')
  if (!auth?.startsWith('Bearer ')) return false
  try {
    const r = await fetch(`${Deno.env.get('SUPABASE_URL')}/auth/v1/user`, {
      headers: { Authorization: auth, apikey: Deno.env.get('SUPABASE_ANON_KEY') ?? '' },
      signal: AbortSignal.timeout(3000),
    })
    return r.ok
  } catch { return false }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

  if (!await verifyAuth(req)) return json({ error: 'Unauthorized' }, 401)

  try {
    const body = await req.json()

    if (body.action === 'next') {
      const { title } = body
      if (!title) return json({ error: 'title required' }, 400)
      const year = Number.isInteger(body.year) ? Number(body.year) : null
      const data = await nextEpisodeOf(title, year)
      return json(data || { status: null })
    }

    if (body.action === 'upcoming') {
      const shows = Array.isArray(body.shows) ? body.shows.slice(0, 20) : []
      const results = await Promise.all(shows.map(async (s: { title: string; itemId?: string; cover?: string }) => {
        const ep = await nextEpisodeOf(s.title) as { airDate?: string; season?: number; number?: number; name?: string } | null
        if (!ep || !ep.airDate) return null
        return { itemId: s.itemId ?? null, title: s.title, cover: s.cover ?? null, season: ep.season, number: ep.number, name: ep.name, airDate: ep.airDate }
      }))
      const upcoming = results.filter(Boolean).sort((a, b) => ((a as { airDate: string }).airDate || '').localeCompare((b as { airDate: string }).airDate || ''))
      return json(upcoming)
    }

    return json({ error: 'action required (next | upcoming)' }, 400)
  } catch (e) {
    return new Response(JSON.stringify({ error: (e as Error).message }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
  }
})
