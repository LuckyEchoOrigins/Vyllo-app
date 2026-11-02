import { seriesCover, tmdbKey, wikiPostersEnabled } from './sources.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
const DIACRITICS = /[̀-ͯ]/g
function normGame(s: string) {
  return (s || '').toLowerCase().normalize('NFD').replace(DIACRITICS, '').replace(/[^a-z0-9]+/g, ' ').trim()
}

// ── Google Books ──────────────────────────────────────────────────────────────
function gbCoverUrl(imgLinks: Record<string, string> | null | undefined) {
  const url = imgLinks?.extraLarge || imgLinks?.large || imgLinks?.medium || imgLinks?.small || imgLinks?.thumbnail || imgLinks?.smallThumbnail
  if (!url) return null
  return url.replace(/^http:/, 'https:').replace(/&zoom=\d/, '&zoom=3').replace(/&edge=\w+/, '')
}

async function fetchBookData(title: string, author: string | null) {
  // Open Library — primary source (free, no key, no rate limit)
  try {
    const q = author ? `${title} ${author}` : title
    const r = await fetch(`https://openlibrary.org/search.json?q=${encodeURIComponent(q)}&limit=5`, { signal: AbortSignal.timeout(6000) })
    const d = await r.json()
    for (const doc of (d.docs || [])) {
      if (doc.cover_i) {
        return {
          cover: `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg`,
          pages: doc.number_of_pages_median || null,
        }
      }
    }
    // No cover but maybe we got pages
    const pages = d.docs?.[0]?.number_of_pages_median || null
    // Fall through to Google Books for cover
    if (!Deno.env.get('GOOGLE_BOOKS_KEY')) return { cover: null, pages }
  } catch { /* ignore */ }

  // Google Books — only used if API key is configured (avoids shared quota exhaustion)
  const key = Deno.env.get('GOOGLE_BOOKS_KEY')
  if (key) {
    const queries = [
      author ? `intitle:"${title}"+inauthor:"${author}"` : null,
      `intitle:"${title}"`,
      title,
    ].filter(Boolean) as string[]
    for (const q of queries) {
      try {
        const r = await fetch(`https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(q)}&maxResults=3&orderBy=relevance&key=${key}`, { signal: AbortSignal.timeout(4000) })
        const d = await r.json()
        for (const item of (d.items || [])) {
          const cover = gbCoverUrl(item.volumeInfo?.imageLinks)
          const pages = item.volumeInfo?.pageCount || null
          if (cover) return { cover, pages }
        }
      } catch { /* ignore */ }
    }
  }

  return { cover: null, pages: null }
}

// ── IGDB (via Twitch) — fonte primária de capas de jogos ─────────────────────
// Cobre consolas + PC (resolve exclusivos que não estão no Steam). O token de app
// (client credentials) é cacheado por instância; dura ~60 dias. Uso comercial
// autorizado pelo IGDB (parceria em curso, acordo DocuSign a caminho).
let igdbToken: { value: string; exp: number } | null = null

async function igdbAccessToken(): Promise<string | null> {
  const id = Deno.env.get('TWITCH_CLIENT_ID')
  const secret = Deno.env.get('TWITCH_CLIENT_SECRET')
  if (!id || !secret) return null
  if (igdbToken && igdbToken.exp > Date.now() + 60_000) return igdbToken.value
  try {
    const r = await fetch(
      `https://id.twitch.tv/oauth2/token?client_id=${id}&client_secret=${secret}&grant_type=client_credentials`,
      { method: 'POST', signal: AbortSignal.timeout(5000) },
    )
    if (!r.ok) return null
    const d = await r.json()
    if (!d.access_token) return null
    igdbToken = { value: d.access_token, exp: Date.now() + (d.expires_in ?? 3600) * 1000 }
    return igdbToken.value
  } catch { return null }
}

async function fetchIgdbCover(title: string): Promise<string | null> {
  const id = Deno.env.get('TWITCH_CLIENT_ID')
  const token = await igdbAccessToken()
  if (!id || !token) return null
  try {
    const q = title.replace(/["\\]/g, '')
    const body = `search "${q}"; fields name,cover.image_id; limit 8;`
    const r = await fetch('https://api.igdb.com/v4/games', {
      method: 'POST',
      headers: { 'Client-ID': id, 'Authorization': `Bearer ${token}` },
      body,
      signal: AbortSignal.timeout(5000),
    })
    if (!r.ok) return null
    const games = await r.json()
    if (!Array.isArray(games)) return null
    const want = normGame(title)
    // Preferir nome exato; senão o primeiro resultado que tenha capa.
    const exact = games.find((g) => g?.cover?.image_id && normGame(g.name) === want)
    const best = exact || games.find((g) => g?.cover?.image_id)
    if (!best?.cover?.image_id) return null
    return `https://images.igdb.com/igdb/image/upload/t_cover_big_2x/${best.cover.image_id}.jpg`
  } catch { return null }
}

// ── Game cover: IGDB (primário) → Steam → RAWG → Wikipedia ───────────────────
async function fetchGameCover(title: string): Promise<{ appid: number | null; cover: string | null }> {
  const headers = { 'User-Agent': UA, 'Accept-Language': 'pt-PT,pt;q=0.9,en;q=0.8' }
  let appid: number | null = null
  try {
    const r = await fetch(`https://store.steampowered.com/search/suggest?term=${encodeURIComponent(title)}&f=games&cc=PT&realm=1&l=english`, { headers, signal: AbortSignal.timeout(5000) })
    const html = await r.text()
    const candidates: { id: number; name: string }[] = []
    const re = /data-ds-appid="(\d+)"[\s\S]*?match_name">([^<]+)</g
    let m
    while ((m = re.exec(html)) !== null) candidates.push({ id: parseInt(m[1]), name: m[2].trim() })
    if (candidates.length) {
      const titleWords = normGame(title).split(' ').filter(Boolean)
      const tJoin = titleWords.join(' ')
      let best: { id: number; name: string } | null = null
      for (const c of candidates) {
        const cw = normGame(c.name).split(' ').filter(Boolean)
        const cJoin = cw.join(' ')
        if (cJoin === tJoin) { best = c; break }
        if (cw.length >= titleWords.length && cw.slice(0, titleWords.length).join(' ') === tJoin) {
          if (!best || cw.length < normGame(best.name).split(' ').filter(Boolean).length) best = c
        }
      }
      appid = (best || candidates[0]).id
    }
  } catch { /* ignore */ }

  if (!appid) {
    try {
      const r2 = await fetch(`https://store.steampowered.com/api/storeapsearch/?term=${encodeURIComponent(title)}`, { headers, signal: AbortSignal.timeout(4000) })
      const d2 = await r2.json()
      if (d2.items?.[0]?.id) appid = d2.items[0].id
    } catch { /* ignore */ }
  }

  // IGDB — fonte primária da capa (cobre consolas + PC; resolve exclusivos).
  const igdb = await fetchIgdbCover(title)
  if (igdb) return { appid, cover: igdb }

  // Fallback: capa do Steam
  if (appid) {
    const portraitUrl = `https://cdn.akamai.steamstatic.com/steam/apps/${appid}/library_600x900.jpg`
    const headerUrl = `https://cdn.akamai.steamstatic.com/steam/apps/${appid}/header.jpg`
    const exists = async (url: string) => { try { const c = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(3000) }); return c.ok } catch { return false } }
    if (await exists(portraitUrl)) return { appid, cover: portraitUrl }
    if (await exists(headerUrl)) return { appid, cover: headerUrl }
  }

  // Fallback: RAWG → Wikipedia (preserva o appid para os achievements)
  const rawg = await fetchRawgCover(title)
  if (rawg) return { appid, cover: rawg }
  return { appid, cover: await fetchWikiCover(title, null, 'game') }
}

// ── RAWG cover ────────────────────────────────────────────────────────────────
async function fetchRawgCover(title: string): Promise<string | null> {
  const key = Deno.env.get('RAWG_KEY')
  if (!key) return null
  try {
    const r = await fetch(`https://api.rawg.io/api/games?key=${key}&search=${encodeURIComponent(title)}&search_precise=true&page_size=3`, { signal: AbortSignal.timeout(5000) })
    const d = await r.json()
    const results = d.results || []
    if (!results.length) return null
    const want = normGame(title)
    const best = results.find((g: { name: string }) => normGame(g.name) === want) || results[0]
    return best.background_image || null
  } catch { return null }
}

const env = (name: string) => Deno.env.get(name)

// ── TMDB language map ─────────────────────────────────────────────────────────
const TMDB_LANG: Record<string, string> = { en: 'en-US', pt: 'pt-PT', es: 'es-ES', fr: 'fr-FR', de: 'de-DE' }

// ── TMDB movie data ───────────────────────────────────────────────────────────
async function fetchTmdbMovieData(title: string, year: number | null, lang = 'pt') {
  const key = tmdbKey(env)
  if (!key) return null
  const tmdbLang = TMDB_LANG[lang] || 'pt-PT'
  try {
    const yearQ = year ? `&year=${year}` : ''
    const sr = await fetch(`https://api.themoviedb.org/3/search/movie?api_key=${key}&query=${encodeURIComponent(title)}&language=${tmdbLang}${yearQ}`, { signal: AbortSignal.timeout(5000) })
    const sd = await sr.json()
    const hit = sd.results?.[0]
    if (!hit) return null
    const out: { cover: string | null; year: number | null; genre: string | null; runtime: number | null; synopsis: string | null } = {
      cover: hit.poster_path ? `https://image.tmdb.org/t/p/w500${hit.poster_path}` : null,
      year: hit.release_date ? parseInt(hit.release_date.slice(0, 4)) : null,
      genre: null, runtime: null,
      synopsis: hit.overview || null,
    }
    try {
      const dr = await fetch(`https://api.themoviedb.org/3/movie/${hit.id}?api_key=${key}&language=${tmdbLang}`, { signal: AbortSignal.timeout(5000) })
      const dd = await dr.json()
      if (Number.isFinite(dd.runtime) && dd.runtime > 0) out.runtime = dd.runtime
      if (dd.genres?.[0]?.name) out.genre = dd.genres[0].name
      if (dd.overview) out.synopsis = dd.overview
    } catch { /* ignore */ }
    return out
  } catch { return null }
}

// ── TheTVDB — fonte primária de dados de filmes ──────────────────────────────
// Licença gratuita com uso comercial abaixo de $50k/ano de receita, com
// atribuição obrigatória (link direto no ecrã de atribuições). Acima disso,
// $1.000/ano. O token dura ~1 mês; é cacheado por instância como o do IGDB.
const TVDB_API = 'https://api4.thetvdb.com/v4'
const TVDB_LANG: Record<string, string> = { en: 'eng', pt: 'por', es: 'spa', fr: 'fra', de: 'deu' }
let tvdbToken: { value: string; exp: number } | null = null

async function tvdbAccessToken(): Promise<string | null> {
  const apikey = Deno.env.get('TVDB_KEY')
  if (!apikey) return null
  if (tvdbToken && tvdbToken.exp > Date.now()) return tvdbToken.value
  try {
    const r = await fetch(`${TVDB_API}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apikey }),
      signal: AbortSignal.timeout(5000),
    })
    if (!r.ok) return null
    const d = await r.json()
    const token = d?.data?.token
    if (!token) return null
    tvdbToken = { value: token, exp: Date.now() + 25 * 24 * 3600 * 1000 }
    return token
  } catch { return null }
}

async function tvdbGet(path: string) {
  const token = await tvdbAccessToken()
  if (!token) return null
  const r = await fetch(`${TVDB_API}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) })
  if (r.status === 401) { tvdbToken = null; return null }
  if (!r.ok) return null
  const d = await r.json()
  return d?.data ?? null
}

async function fetchTvdbMovieData(title: string, year: number | null, lang = 'pt') {
  try {
    const q = `/search?query=${encodeURIComponent(title)}&type=movie&limit=8`
    // O ano do Claude pode falhar por um; se filtrar tudo, repete sem ano.
    let hits = year ? await tvdbGet(`${q}&year=${year}`) : null
    if (!Array.isArray(hits) || !hits.length) hits = await tvdbGet(q)
    if (!Array.isArray(hits) || !hits.length) return null
    const want = normGame(title)
    const hit = hits.find((h) => normGame(h?.name ?? '') === want || normGame(h?.translations?.eng ?? '') === want) ?? hits[0]
    const out: { cover: string | null; year: number | null; genre: string | null; runtime: number | null; synopsis: string | null } = {
      cover: hit.image_url || null,
      year: parseInt(hit.year) || null,
      // Os géneros do TVDB vêm só em inglês; mantém-se o do Claude, já no idioma do utilizador.
      genre: null,
      runtime: null,
      synopsis: hit.overviews?.[TVDB_LANG[lang] ?? 'eng'] || null,
    }
    if (hit.tvdb_id) {
      try {
        const ext = await tvdbGet(`/movies/${encodeURIComponent(hit.tvdb_id)}/extended?short=true`)
        if (Number.isFinite(ext?.runtime) && ext.runtime > 0) out.runtime = ext.runtime
      } catch { /* ignore */ }
    }
    return out
  } catch { return null }
}

// ── TVmaze series data ────────────────────────────────────────────────────────
// O TVmaze deixa ~20 pedidos por 10 s por IP: num 429 espera e tenta outra vez.
async function tvmazeFetch(url: string, timeout: number): Promise<Response> {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeout) })
  if (r.status !== 429) return r
  await new Promise((resolve) => setTimeout(resolve, 2000))
  return fetch(url, { signal: AbortSignal.timeout(timeout) })
}

async function fetchTVmazeData(title: string, year: number | null) {
  try {
    const r = await tvmazeFetch(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(title)}`, 5000)
    const list = await r.json()
    if (!Array.isArray(list) || !list.length) return null
    let best = list[0]
    if (year) {
      const exact = list.find((x: { show: { premiered?: string } }) => x.show?.premiered?.startsWith(String(year))) ||
        list.find((x: { show: { premiered?: string } }) => { const py = parseInt(x.show?.premiered?.slice(0, 4) || '0'); return py && Math.abs(py - year) <= 1 })
      if (exact) best = exact
    }
    const show = best.show
    if (!show?.id) return null
    const cover = show.image?.original || show.image?.medium || null
    let episodesPerSeason = null, totalSeasons = null, totalEps = null
    try {
      const epRes = await tvmazeFetch(`https://api.tvmaze.com/shows/${show.id}/episodes`, 6000)
      const eps = await epRes.json()
      if (Array.isArray(eps) && eps.length) {
        const counts: Record<number, number> = {}
        for (const ep of eps) { if (ep.season && ep.season > 0) counts[ep.season] = (counts[ep.season] || 0) + 1 }
        const seasonNums = Object.keys(counts).map(Number).sort((a, b) => a - b)
        if (seasonNums.length) {
          episodesPerSeason = seasonNums.map(n => counts[n])
          totalSeasons = seasonNums.length
          totalEps = episodesPerSeason.reduce((a: number, b: number) => a + b, 0)
        }
      }
    } catch { /* ignore */ }
    const synopsis = show.summary ? show.summary.replace(/<[^>]+>/g, '').trim() : null
    const name = typeof show.name === 'string' ? show.name : null
    const premiered = parseInt(show.premiered?.slice(0, 4) ?? '') || null
    return { name, premiered, cover, episodesPerSeason, totalSeasons, totalEps, synopsis }
  } catch { return null }
}

// ── Wikipedia cover ───────────────────────────────────────────────────────────
async function wikiSearchCover(query: string): Promise<string | null> {
  try {
    const url = `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrlimit=1&prop=pageimages&piprop=thumbnail&pithumbsize=500&format=json&origin=*`
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(4000) })
    const d = await r.json()
    const pages = d.query?.pages
    if (pages) { const first = Object.values(pages)[0] as { thumbnail?: { source: string } }; if (first?.thumbnail?.source) return first.thumbnail.source }
  } catch { /* ignore */ }
  return null
}

/** Cartaz do TMDB (so com o TMDB ligado; ver sources.ts). */
async function fetchTmdbPoster(title: string, year: number | null, isSeries: boolean): Promise<string | null> {
  const key = tmdbKey(env)
  if (!key) return null
  try {
    const type = isSeries ? 'tv' : 'movie'
    const yearQ = year ? (isSeries ? `&first_air_date_year=${year}` : `&year=${year}`) : ''
    const r = await fetch(`https://api.themoviedb.org/3/search/${type}?api_key=${key}&query=${encodeURIComponent(title)}&language=pt-PT${yearQ}`, { signal: AbortSignal.timeout(5000) })
    const d = await r.json()
    const poster = d.results?.[0]?.poster_path
    if (poster) return `https://image.tmdb.org/t/p/w500${poster}`
  } catch { /* ignore */ }
  return null
}

/** Cartaz da Wikipedia, so se WIKI_POSTERS nao estiver desligado. */
function fetchWikiPoster(title: string, year: number | null, isSeries: boolean): Promise<string | null> {
  if (!wikiPostersEnabled(env)) return Promise.resolve(null)
  return wikiSearchCover(`${title} ${year || ''} ${isSeries ? 'television series' : 'film'}`.trim())
}

async function fetchWikiCover(title: string, year: number | null, cat: string): Promise<string | null> {
  return wikiSearchCover(`${title} ${year || ''} ${cat === 'game' ? 'video game' : 'film'}`.trim())
}

// ── Language map ─────────────────────────────────────────────────────────────
const LANG_LABEL: Record<string, string> = { en: 'English', pt: 'Portuguese', es: 'Spanish', fr: 'French', de: 'German' }

// ── Claude prompt ─────────────────────────────────────────────────────────────
// ── Resultados das bases de dados ────────────────────────────────────────────
// O Claude so conhece o que existia quando foi treinado: um filme, livro ou
// jogo deste ano nao aparece. Por isso pesquisa-se tambem nas bases reais
// (TVDB para filmes e series, Google Books para livros, IGDB para jogos) e
// o que o Claude nao trouxe junta-se a lista, ja com capa e dados.

/** Resultados que a pesquisa devolve, no total (Claude + bases de dados). */
const MAX_RESULTS = 5

type LiveResult = {
  title: string
  subtitle?: string | null
  author?: string | null
  genre?: string | null
  synopsis?: string | null
  year?: number | null
  isSeries?: boolean
  totalPages?: number | null
  totalEps?: number | null
  totalSeasons?: number | null
  episodesPerSeason?: number[] | null
  runtime?: number | null
  cover?: string | null
  steam_app_id?: number | null
}

/** O resultado e mesmo sobre o que se procurou (o nome contem a pesquisa)? */
function matchesQuery(name: string, wanted: string): boolean {
  const n = normGame(name)
  const w = normGame(wanted)
  return !!w && (n === w || n.includes(w))
}

async function liveFilms(title: string, lang: string): Promise<LiveResult[]> {
  const q = encodeURIComponent(title)
  const [movies, series] = await Promise.all([
    tvdbGet(`/search?query=${q}&type=movie&limit=8`).catch(() => null),
    tvdbGet(`/search?query=${q}&type=series&limit=5`).catch(() => null),
  ])
  type Hit = {
    name?: string; translations?: Record<string, string>; year?: string; type?: string; image_url?: string
    overviews?: Record<string, string>; overview?: string; director?: string; network?: string; tvdb_id?: string
  }
  const hits = ([...(Array.isArray(movies) ? movies : []), ...(Array.isArray(series) ? series : [])] as Hit[])
    .map((h) => ({ ...h, name: h.translations?.eng || h.name || '' }))
    .filter((h) => h.name && matchesQuery(h.name, title))
  return await Promise.all(hits.slice(0, 6).map(async (h) => {
    const isSeries = h.type === 'series'
    const year = parseInt(h.year ?? '') || null
    const out: LiveResult = {
      title: h.name,
      subtitle: h.director || h.network || null,
      synopsis: h.overviews?.[TVDB_LANG[lang] ?? 'eng'] || h.overviews?.eng || h.overview || null,
      year,
      isSeries,
      cover: h.image_url || null,
      runtime: null,
      totalEps: null,
      totalSeasons: null,
      episodesPerSeason: null,
    }
    try {
      if (isSeries) {
        const tv = await fetchTVmazeData(h.name, year)
        if (tv) {
          out.episodesPerSeason = tv.episodesPerSeason ?? null
          out.totalSeasons = tv.totalSeasons ?? null
          out.totalEps = tv.totalEps ?? null
          if (!out.cover) out.cover = tv.cover ?? null
        }
      } else if (h.tvdb_id) {
        const ext = await tvdbGet(`/movies/${encodeURIComponent(h.tvdb_id)}/extended?short=true`)
        if (Number.isFinite(ext?.runtime) && ext.runtime > 0) out.runtime = ext.runtime
      }
    } catch { /* fica sem episodios/duracao */ }
    return out
  }))
}

/**
 * Um livro serve para a pesquisa se o titulo contem o que se escreveu, ou se
 * o que se escreveu contem o titulo inteiro: "Sabri Subi Sell Like Crazy"
 * (autor, com erro, mais o titulo) encontra "Sell Like Crazy".
 */
function bookMatches(name: string, wanted: string): boolean {
  if (matchesQuery(name, wanted)) return true
  const n = normGame(name)
  return n.length >= 4 && ` ${normGame(wanted)} `.includes(` ${n} `)
}

/**
 * Livros: Google Books e Open Library ao mesmo tempo. O Open Library nao
 * precisa de chave e tem muitos livros que o Google nao devolve (ou quando a
 * quota do Google acaba). Fica primeiro o Google; do Open Library entram os
 * que faltam.
 */
async function liveBooks(title: string): Promise<LiveResult[]> {
  const [google, openLibrary] = await Promise.all([
    googleBooks(title),
    openLibraryBooks(title),
  ])
  const seen = new Set(google.map((b) => normGame(b.title)))
  const out = [...google]
  for (const book of openLibrary) {
    if (out.length >= 6) break
    if (seen.has(normGame(book.title))) continue
    seen.add(normGame(book.title))
    out.push(book)
  }
  return out
}

async function openLibraryBooks(title: string): Promise<LiveResult[]> {
  try {
    const r = await fetch(
      `https://openlibrary.org/search.json?q=${encodeURIComponent(title)}&limit=10&fields=title,author_name,first_publish_year,cover_i,number_of_pages_median,subject`,
      { signal: AbortSignal.timeout(5000) },
    )
    if (!r.ok) return []
    const d = await r.json()
    type Doc = { title?: string; author_name?: string[]; first_publish_year?: number; cover_i?: number; number_of_pages_median?: number; subject?: string[] }
    const out: LiveResult[] = []
    for (const doc of (d.docs ?? []) as Doc[]) {
      if (!doc.title || !bookMatches(doc.title, title)) continue
      // Resumos e guias de estudo de outro livro nao sao o livro.
      if (/^(summary|study guide|workbook)\b/i.test(doc.title)) continue
      const author = doc.author_name?.[0] ?? null
      out.push({
        title: doc.title,
        subtitle: author,
        author,
        genre: doc.subject?.[0] ?? null,
        synopsis: null,
        year: doc.first_publish_year ?? null,
        totalPages: doc.number_of_pages_median ?? null,
        cover: doc.cover_i ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg` : null,
      })
      if (out.length >= 6) break
    }
    return out
  } catch { return [] }
}

async function googleBooks(title: string): Promise<LiveResult[]> {
  const key = Deno.env.get('GOOGLE_BOOKS_KEY')
  if (!key) return []
  try {
    const r = await fetch(
      `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(`intitle:"${title}"`)}&maxResults=12&printType=books&key=${key}`,
      { signal: AbortSignal.timeout(5000) },
    )
    const d = await r.json()
    type Volume = { volumeInfo?: { title?: string; authors?: string[]; publishedDate?: string; pageCount?: number; imageLinks?: Record<string, string>; description?: string; categories?: string[] } }
    const seen = new Set<string>()
    const out: LiveResult[] = []
    for (const item of (d.items ?? []) as Volume[]) {
      const v = item.volumeInfo
      if (!v?.title || !bookMatches(v.title, title)) continue
      const author = v.authors?.[0] ?? null
      // A mesma obra aparece em varias edicoes: fica uma por titulo + autor.
      const key = `${normGame(v.title)}::${normGame(author ?? '')}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        title: v.title,
        subtitle: author,
        author,
        genre: v.categories?.[0] ?? null,
        synopsis: v.description ?? null,
        year: parseInt(v.publishedDate ?? '') || null,
        totalPages: v.pageCount || null,
        cover: gbCoverUrl(v.imageLinks) ?? null,
      })
      if (out.length >= 6) break
    }
    return out
  } catch { return [] }
}

async function liveGames(title: string): Promise<LiveResult[]> {
  const id = Deno.env.get('TWITCH_CLIENT_ID')
  const token = await igdbAccessToken()
  if (!id || !token) return []
  try {
    const r = await fetch('https://api.igdb.com/v4/games', {
      method: 'POST',
      headers: { 'Client-ID': id, 'Authorization': `Bearer ${token}` },
      body: `search "${title.replace(/["\\]/g, '')}"; fields name,first_release_date,cover.image_id,summary,genres.name,involved_companies.developer,involved_companies.company.name; where version_parent = null; limit 10;`,
      signal: AbortSignal.timeout(5000),
    })
    if (!r.ok) return []
    type Game = {
      name?: string; first_release_date?: number; cover?: { image_id?: string }; summary?: string
      genres?: { name?: string }[]; involved_companies?: { developer?: boolean; company?: { name?: string } }[]
    }
    const games = (await r.json()) as Game[]
    return games
      .filter((g) => g.name && matchesQuery(g.name, title))
      .slice(0, 6)
      .map((g) => ({
        title: g.name!,
        subtitle: g.involved_companies?.find((c) => c.developer)?.company?.name ?? null,
        genre: g.genres?.[0]?.name ?? null,
        synopsis: g.summary ?? null,
        year: g.first_release_date ? new Date(g.first_release_date * 1000).getUTCFullYear() : null,
        cover: g.cover?.image_id ? `https://images.igdb.com/igdb/image/upload/t_cover_big_2x/${g.cover.image_id}.jpg` : null,
      }))
  } catch { return [] }
}

function liveResults(cat: string, title: string, lang: string): Promise<LiveResult[]> {
  const run = cat === 'book' ? liveBooks(title) : cat === 'game' ? liveGames(title) : liveFilms(title, lang)
  return run.catch(() => [])
}

// ── Importação de outras apps (action 'lookup') ──────────────────────────────
// Capas e dados para as obras de uma exportação (Goodreads, Letterboxd...),
// sem o Claude: só as bases de dados, uma ou duas chamadas por obra. Recebe
// até LOOKUP_MAX obras e devolve, para cada uma, os candidatos; a app escolhe
// o que é mesmo a obra (título, ano, autor) e, se nenhum for, fica sem capa.

const LOOKUP_MAX = 10

type LookupItem = { title?: unknown; year?: unknown; author?: unknown; isbn?: unknown; series?: unknown }

/** [fn] sobre [items], no máximo [limit] de cada vez, pela mesma ordem. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

async function lookupBook(title: string, author: string | null, isbn: string | null): Promise<LiveResult[]> {
  type Doc = { title?: string; author_name?: string[]; first_publish_year?: number; cover_i?: number; number_of_pages_median?: number }
  // O Open Library pede um User-Agent que identifique quem faz muitos pedidos.
  const headers = { 'User-Agent': 'Vyllo/1.0 (https://vyllo-app.com)' }
  const search = async (params: Record<string, string>): Promise<Doc[]> => {
    const qs = new URLSearchParams({ ...params, fields: 'title,author_name,first_publish_year,cover_i,number_of_pages_median', limit: '5' })
    const r = await fetch(`https://openlibrary.org/search.json?${qs}`, { headers, signal: AbortSignal.timeout(6000) })
    if (!r.ok) return []
    return ((await r.json()).docs ?? []) as Doc[]
  }
  const byTitle = (t: string) => search(author ? { title: t, author } : { title: t })
  let docs = isbn ? await search({ q: `isbn:${isbn}` }) : []
  if (!docs.length) docs = await byTitle(title)
  // Com o subtítulo o Open Library muitas vezes não encontra:
  // "Sapiens: A Brief History of Humankind" procura-se como "Sapiens".
  const short = title.split(/[:(]/)[0].trim()
  if (!docs.length && short.length >= 2 && short !== title) docs = await byTitle(short)
  return docs.filter((d) => d.title).map((d) => ({
    title: d.title!,
    subtitle: d.author_name?.[0] ?? null,
    author: d.author_name?.[0] ?? null,
    // Os assuntos do Open Library não são géneros ("form:novel").
    genre: null,
    synopsis: null,
    year: d.first_publish_year ?? null,
    totalPages: d.number_of_pages_median ?? null,
    cover: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg` : null,
  }))
}

async function lookupMovie(title: string, year: number | null, lang: string): Promise<LiveResult[]> {
  const q = `/search?query=${encodeURIComponent(title)}&type=movie&limit=5`
  // Com o ano primeiro; se o filtro deixar tudo de fora, sem ano.
  let hits = year ? await tvdbGet(`${q}&year=${year}`) : null
  if (!Array.isArray(hits) || !hits.length) hits = await tvdbGet(q)
  if (!Array.isArray(hits)) return []
  type Hit = { name?: string; translations?: Record<string, string>; year?: string; image_url?: string; overviews?: Record<string, string>; overview?: string; director?: string; tvdb_id?: string }
  const out = (hits as Hit[]).map((h) => ({
    tvdbId: h.tvdb_id,
    result: {
      title: h.translations?.eng || h.name || '',
      subtitle: h.director ?? null,
      synopsis: h.overviews?.[TVDB_LANG[lang] ?? 'eng'] || h.overviews?.eng || h.overview || null,
      year: parseInt(h.year ?? '') || null,
      isSeries: false,
      cover: h.image_url || null,
      runtime: null,
    } as LiveResult,
  })).filter((h) => h.result.title)
  // A duração (para as horas vistas) só do que tem o mesmo título e ano.
  const want = normGame(title)
  const best = out.find((h) => normGame(h.result.title) === want && (!year || !h.result.year || Math.abs(h.result.year - year) <= 1))
  if (best?.tvdbId) {
    try {
      const ext = await tvdbGet(`/movies/${encodeURIComponent(best.tvdbId)}/extended?short=true`)
      if (Number.isFinite(ext?.runtime) && ext.runtime > 0) best.result.runtime = ext.runtime
    } catch { /* fica sem duração */ }
  }
  return out.map((h) => h.result)
}

async function lookupSeries(title: string, year: number | null): Promise<LiveResult[]> {
  const tv = await fetchTVmazeData(title, year)
  if (!tv?.name) return []
  return [{
    title: tv.name,
    synopsis: tv.synopsis ?? null,
    year: tv.premiered,
    isSeries: true,
    cover: tv.cover ?? null,
    totalEps: tv.totalEps ?? null,
    totalSeasons: tv.totalSeasons ?? null,
    episodesPerSeason: tv.episodesPerSeason ?? null,
  }]
}

function lookupOne(cat: string, item: LookupItem, lang: string): Promise<LiveResult[]> {
  const title = String(item.title ?? '').trim()
  if (!title) return Promise.resolve([])
  const year = Number.isInteger(item.year) ? Number(item.year) : null
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const run = cat === 'book'
    ? lookupBook(title, text(item.author), text(item.isbn))
    : cat === 'game'
    ? liveGames(title)
    : item.series === true
    ? lookupSeries(title, year)
    : lookupMovie(title, year, lang)
  return run.catch(() => [])
}

/**
 * Junta aos resultados do Claude os das bases de dados que ele nao trouxe
 * (mesmo titulo com o ano a um de distancia conta como a mesma obra).
 */
function mergeLive<T extends { title?: string; year?: number | null }>(results: T[], live: LiveResult[], max = 10): (T | LiveResult)[] {
  const merged: (T | LiveResult)[] = [...results]
  for (const extra of live) {
    if (merged.length >= max) break
    const same = merged.some((r) =>
      normGame(String(r.title ?? '')) === normGame(extra.title) &&
      (r.year == null || extra.year == null || Math.abs(Number(r.year) - extra.year) <= 1))
    if (!same) merged.push(extra)
  }
  return merged
}

/**
 * Ano escrito no fim da pesquisa: "Superman 2025" -> titulo "Superman", ano
 * 2025. So conta um ano plausivel (1900 ate daqui a 3 anos), para "Blade
 * Runner 2049" ou "Cyberpunk 2077" continuarem a ser titulos.
 */
function splitYear(query: string): { title: string; year: number | null } {
  const trimmed = query.trim()
  const m = trimmed.match(/^(.+?)[\s,]+\(?((?:19|20)\d{2})\)?$/)
  if (!m) return { title: trimmed, year: null }
  const year = parseInt(m[2])
  if (year > new Date().getFullYear() + 3) return { title: trimmed, year: null }
  return { title: m[1].trim(), year }
}

/** Mais recente primeiro (sem ano no fim); com [year], as obras desse ano a frente. */
function orderByYear<T extends { title?: string; year?: number | null }>(items: T[], year: number | null): T[] {
  const y = (item: T) => (typeof item.year === 'number' ? item.year : -Infinity)
  const pinned = (item: T) => year != null && (item.year === year || String(item.title ?? '').includes(String(year)))
  return [...items].sort((a, b) => Number(pinned(b)) - Number(pinned(a)) || y(b) - y(a))
}

function buildPrompt(query: string, cat: string, lang = 'pt'): string {
  const { title: wanted, year: wantedYear } = splitYear(query)
  const label = cat === 'book' ? 'livro' : cat === 'game' ? 'videojogo' : 'filme ou série'
  const synopsisLang = LANG_LABEL[lang] || 'Portuguese'
  const gameExtra = cat === 'game' ? `
- Se a pesquisa incluir "remastered", "remake", "definitive edition", "enhanced" → devolve ESSA edição específica como 1.º resultado
- Se incluir um número ("1", "2", "3") → interpreta como a posição na série
- Usa o TÍTULO EXATO como aparece na Steam
- Se o jogo tiver edições diferentes, coloca a pedida em 1.º lugar` : ''
  const filmExtra = cat === 'film' ? `
- DISTINGUE corretamente filme de série de TV:
  Filme: isSeries false, totalEps null, totalSeasons null, episodesPerSeason null, runtime em minutos
  Série: isSeries true, totalEps total de episodios, totalSeasons total de temporadas, runtime null
- Para series, indica episodesPerSeason: array com o numero de episodios de CADA temporada
- O comprimento de episodesPerSeason deve ser igual a totalSeasons` : ''
  const subtitleHint = cat === 'book' ? 'Nome do autor' : cat === 'game' ? 'Estúdio/editora do jogo — NÃO as plataformas' : 'Realizador (filme) ou criador/estúdio (série)'
  const yearRule = wantedYear
    ? `
- O utilizador indicou o ano ${wantedYear}: procura "${wanted}" e inclui OBRIGATORIAMENTE a obra desse ano (ou com esse número no título)`
    : ''
  return `Pesquisa: "${query}" (${label}).

Regras:
- Se o nome corresponder a várias obras (versões de anos diferentes, remakes, reboots, filme e série com o mesmo nome), inclui-as TODAS, até 5${yearRule}${gameExtra}${filmExtra}
- Usa SEMPRE o título em INGLÊS (título original). Se a pesquisa for em português ou outro idioma, encontra a obra e usa o título em inglês
- NUNCA incluas a mesma obra duas vezes — mesmo que exista em português e inglês, inclui apenas UMA entrada com o título inglês
- Cada obra deve aparecer UMA única vez na lista
- Só resultados reais e conhecidos
- Ordena do MAIS RECENTE para o MAIS ANTIGO (ano decrescente)
- O campo year é o ano de lançamento real da obra

Responde APENAS com JSON array válido (sem markdown, sem texto extra):
[
  {
    "title": "Título exacto da obra",
    "subtitle": "${subtitleHint}",
    "author": ${cat === 'book' ? '"Nome do autor"' : 'null'},
    "platform": ${cat === 'game' ? '"Plataformas (ex: PC, PS5, Xbox)"' : 'null'},
    "genre": "Género principal",
    "synopsis": "Synopsis in ${synopsisLang} (2-3 sentences)",
    "year": 2024,
    "totalPages": ${cat === 'book' ? 'número real de páginas ou null' : 'null'},
    "isSeries": ${cat === 'film' ? 'true se for série de TV, false se for filme' : 'false'},
    "totalEps": ${cat === 'film' ? 'número total de episódios se série, null se filme' : 'null'},
    "totalSeasons": ${cat === 'film' ? 'número de temporadas se série, null se filme' : 'null'},
    "episodesPerSeason": ${cat === 'film' ? 'array de inteiros com episódios por temporada se série, null se filme' : 'null'},
    "runtime": ${cat === 'film' ? 'duração em minutos se filme, null se série' : 'null'}
  }
]`
}

// ── Cache ─────────────────────────────────────────────────────────────────────
const SEARCH_CACHE = new Map<string, { t: number; data: unknown }>()
const CACHE_TTL = 1000 * 60 * 60 * 24 * 7
const CACHE_MAX = 500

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
    const { action, query, cat, lang = 'pt' } = body

    // ── Time to beat (IGDB) ───────────────────────────────────────────────────
    // Tempo medio para terminar um jogo, em horas: so a historia (hastily),
    // normal (normally) e a 100% (completely). Serve de barra de progresso
    // aos jogos sem Steam nem conquistas. null quando o IGDB nao sabe.
    if (action === 'timeToBeat') {
      const title = String(body.title ?? '').trim()
      if (!title) return json({ error: 'title required' }, 400)
      const id = Deno.env.get('TWITCH_CLIENT_ID')
      const token = await igdbAccessToken()
      if (!id || !token) return json({ normally: null })
      const igdb = (path: string, query: string) =>
        fetch(`https://api.igdb.com/v4/${path}`, {
          method: 'POST',
          headers: { 'Client-ID': id, 'Authorization': `Bearer ${token}` },
          body: query,
          signal: AbortSignal.timeout(5000),
        }).then((r) => (r.ok ? r.json() : []))
      try {
        const games = await igdb('games', `search "${title.replace(/["\\]/g, '')}"; fields id,name; limit 8;`)
        if (!Array.isArray(games) || !games.length) return json({ normally: null })
        const want = normGame(title)
        const game = games.find((g) => normGame(g?.name ?? '') === want) ?? games[0]
        const times = await igdb('game_time_to_beats', `fields hastily,normally,completely; where game_id = ${Number(game.id)};`)
        const t = Array.isArray(times) ? times[0] : null
        const hours = (s: unknown) => (typeof s === 'number' && s > 0 ? Math.round((s / 3600) * 10) / 10 : null)
        return json({
          hastily: hours(t?.hastily),
          normally: hours(t?.normally),
          completely: hours(t?.completely),
        })
      } catch {
        return json({ normally: null })
      }
    }

    // ── Importação: capas e dados sem o Claude ────────────────────────────────
    if (action === 'lookup') {
      if (cat !== 'book' && cat !== 'film' && cat !== 'game') return json({ error: 'cat required' }, 400)
      const items: LookupItem[] = Array.isArray(body.items) ? body.items.slice(0, LOOKUP_MAX) : []
      // O IGDB aceita 4 pedidos por segundo: os jogos vão um a um. As séries
      // vão duas a duas pelo limite do TVmaze.
      const limit = cat === 'game' ? 1 : cat === 'film' && items.some((i) => i?.series === true) ? 2 : 5
      const results = await mapLimit(items, limit, (item) => lookupOne(cat, item ?? {}, lang))
      return json({ results })
    }

    const anthropicKey = Deno.env.get('ANTHROPIC_API_KEY')
    if (!anthropicKey) return json({ error: 'ANTHROPIC_API_KEY não configurada' }, 500)

    // ── Translate action ──────────────────────────────────────────────────────
    if (action === 'translate') {
      const { text, targetLang } = body
      if (!text || !targetLang) return json({ error: 'text and targetLang required' }, 400)
      const langName = LANG_LABEL[targetLang] || 'English'
      const tr = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': anthropicKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 400, messages: [{ role: 'user', content: `Translate the following text to ${langName}. Return ONLY the translated text, nothing else:\n\n${text}` }] }),
      })
      const td = await tr.json()
      return json({ translated: td.content?.[0]?.text?.trim() || text })
    }

    // ── Synopsis action (fetch synopsis for existing items without one) ────────
    if (action === 'synopsis') {
      const { title, cat: sCat, lang: sLang = 'pt' } = body
      if (!title || !sCat) return json({ error: 'title and cat required' }, 400)
      const langName = LANG_LABEL[sLang] || 'Portuguese'
      const label = sCat === 'book' ? 'book' : sCat === 'game' ? 'video game' : 'film or TV series'
      const tr = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': anthropicKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 300, messages: [{ role: 'user', content: `Write a 2-3 sentence synopsis of "${title}" (${label}) in ${langName}. Return ONLY the synopsis text, nothing else.` }] }),
      })
      const sd = await tr.json()
      return json({ synopsis: sd.content?.[0]?.text?.trim() || '' })
    }

    if (!query || !cat) return json({ error: 'query e cat são obrigatórios' }, 400)

    const cacheKey = `${cat}::${lang}::${query.trim().toLowerCase()}`
    const cached = SEARCH_CACHE.get(cacheKey)
    if (cached && Date.now() - cached.t < CACHE_TTL) return json(cached.data)

    // 0. Bases de dados em paralelo (o que saiu depois do treino do Claude).
    const livePromise = liveResults(cat, splitYear(query).title, lang)

    // 1. Claude returns metadata
    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': anthropicKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 1400, messages: [{ role: 'user', content: buildPrompt(query, cat, lang) }] }),
    })
    const anthropicData = await anthropicRes.json()
    // Sem resposta util do Claude ficam so os resultados das bases de dados.
    const liveOnly = async () => json(orderByYear(await livePromise, splitYear(query).year).slice(0, MAX_RESULTS))
    if (!anthropicRes.ok) {
      console.error('Anthropic error:', JSON.stringify(anthropicData))
      const live = await livePromise
      if (live.length) return json(orderByYear(live, splitYear(query).year).slice(0, MAX_RESULTS))
      return json({ error: `Anthropic API error: ${anthropicData.error?.message || anthropicRes.status}` }, 500)
    }
    const text = anthropicData.content?.[0]?.text || ''
    const match = text.match(/\[[\s\S]*\]/)
    if (!match) return liveOnly()
    let results
    try { results = JSON.parse(match[0]) } catch { return liveOnly() }
    if (!Array.isArray(results)) return liveOnly()
    results = results.slice(0, MAX_RESULTS)

    // 2. Enrich with covers in parallel
    const enriched = await Promise.all(results.map(async (item: {
      title: string; author?: string; year?: number; isSeries?: boolean; totalPages?: number;
      episodesPerSeason?: number[]; totalSeasons?: number; totalEps?: number; genre?: string; runtime?: number
    }) => {
      let cover: string | null = null
      let steam_app_id: number | null = null
      const extra: Record<string, unknown> = {}
      try {
        if (cat === 'book') {
          const bd = await fetchBookData(item.title, item.author || null)
          cover = bd.cover
          if (bd.pages) extra.totalPages = bd.pages
        } else if (cat === 'game') {
          const sg = await fetchGameCover(item.title)
          cover = sg.cover
          steam_app_id = sg.appid
        } else if (item.isSeries) {
          // TVmaze (episodios) e o cartaz do TMDB (se ligado) em paralelo. A
          // capa: TMDB, depois TVmaze, e so no fim a Wikipedia: sem o TMDB, o
          // cartaz da Wikipedia nunca passa a frente do TVmaze.
          const [tv, tmdbCover] = await Promise.all([
            fetchTVmazeData(item.title, item.year || null),
            fetchTmdbPoster(item.title, item.year || null, true),
          ])
          cover = seriesCover(tmdbCover, tv?.cover)
          if (!cover) cover = await fetchWikiPoster(item.title, item.year || null, true)
          if (tv) {
            if (tv.episodesPerSeason) extra.episodesPerSeason = tv.episodesPerSeason
            if (tv.totalSeasons) extra.totalSeasons = tv.totalSeasons
            if (tv.totalEps) extra.totalEps = tv.totalEps
            if (tv.synopsis) extra.synopsis = tv.synopsis
          }
        } else {
          // TVDB → TMDB (só com TMDB_ENABLED=true) → Wikipedia (se ligada)
          const tvdb = await fetchTvdbMovieData(item.title, item.year || null, lang)
          const tm = tvdb?.cover ? tvdb : (await fetchTmdbMovieData(item.title, item.year || null, lang)) ?? tvdb
          if (tm) {
            if (tm.cover) cover = tm.cover
            if (tm.genre) extra.genre = tm.genre
            if (tm.year) extra.year = tm.year
            if (tm.runtime) extra.runtime = tm.runtime
            if (tm.synopsis) extra.synopsis = tm.synopsis
          }
          if (!cover) cover = await fetchTmdbPoster(item.title, item.year || null, false)
          if (!cover) cover = await fetchWikiPoster(item.title, item.year || null, false)
        }
      } catch { /* ignore */ }
      return { ...item, ...extra, cover: cover || null, steam_app_id: steam_app_id || null }
    }))

    // Do mais recente para o mais antigo; com um ano na pesquisa, essa obra primeiro.
    // No maximo MAX_RESULTS, contados ja depois de juntar as bases de dados.
    const ordered = orderByYear(mergeLive(enriched, await livePromise), splitYear(query).year).slice(0, MAX_RESULTS)
    if (SEARCH_CACHE.size >= CACHE_MAX) SEARCH_CACHE.delete(SEARCH_CACHE.keys().next().value)
    SEARCH_CACHE.set(cacheKey, { t: Date.now(), data: ordered })
    return json(ordered)
  } catch (e) {
    return new Response(JSON.stringify({ error: (e as Error).message }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
  }
})
