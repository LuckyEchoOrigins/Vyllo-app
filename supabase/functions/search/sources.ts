// Que fontes de dados e capas de filmes e series a pesquisa pode usar.
//
// Licenca dos dados e direitos das imagens sao questoes separadas (ver
// COMMERCIAL.md e, no repositorio Flutter, docs/covers_risk_matrix.md):
//  - TMDB: os termos da API exigem licenca comercial para dados E imagens.
//    Sem ela, nada do TMDB: so com TMDB_ENABLED=true, alem da TMDB_KEY.
//  - Wikipedia: os cartazes de filmes e series e as capas de jogos sao quase
//    sempre nao livres. Ficam como ate aqui (ultimo recurso) ate haver decisao;
//    WIKI_POSTERS=false desliga-os. So imagens: a Wikipedia nao da nenhum
//    outro dado a pesquisa. Nunca passam a frente do TVmaze.
//
// Puro (sem Deno): testa-se com `node --test supabase/functions/search/sources_test.ts`.

export type Env = (name: string) => string | undefined

/** A chave do TMDB, ou null se o TMDB nao estiver ligado de proposito. */
export function tmdbKey(env: Env): string | null {
  if (env('TMDB_ENABLED') !== 'true') return null
  const key = env('TMDB_KEY')?.trim()
  return key ? key : null
}

/** Cartazes de filmes e series da Wikipedia como ultimo recurso. */
export function wikiPostersEnabled(env: Env): boolean {
  return env('WIKI_POSTERS') !== 'false'
}

/**
 * A capa de uma serie: TMDB (so se ligado), depois TVmaze. A Wikipedia so
 * entra depois disto, e a parte (ver [wikiPostersEnabled]).
 */
export function seriesCover(tmdb: string | null | undefined, tvmaze: string | null | undefined): string | null {
  return tmdb || tvmaze || null
}

/** Titulo para comparar: minusculas, sem acentos nem pontuacao. */
export function normTitle(s: string): string {
  // Grey's = Greys: o apostrofo nao separa palavras.
  return (s || '').toLowerCase().replace(/['’]/g, '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()
}

/** O ano de uma data '2017-12-01' ou de um ano '2017'; null se nao houver. */
function yearOf(value: string | null | undefined): number | null {
  const y = parseInt(String(value ?? '').slice(0, 4))
  return Number.isFinite(y) && y > 0 ? y : null
}

/**
 * Das obras com o mesmo nome, a do mesmo ano; senao a de um ano de distancia
 * (ou sem ano conhecido). Com ano pedido e nenhuma perto dele: null, porque
 * um remake ou outra obra com o mesmo nome nao e a mesma obra.
 */
function byYear<T>(named: T[], year: number | null, yearOfHit: (h: T) => number | null): T | null {
  if (!named.length) return null
  if (!year) return named[0]
  return named.find((h) => yearOfHit(h) === year) ??
    named.find((h) => { const y = yearOfHit(h); return y == null || Math.abs(y - year) <= 1 }) ??
    null
}

type TvmazeHit = { show?: { name?: string | null; premiered?: string | null } | null }

/**
 * A serie do TVmaze para um titulo, so se o nome for o mesmo (ver [byYear]).
 * Antes ficava o primeiro resultado da pesquisa: a capa e os episodios podiam
 * ser de outra serie. Sem correspondencia, null: a app mostra o cartao da Vyllo.
 */
export function pickTvmazeShow<T extends TvmazeHit>(list: T[], title: string, year: number | null): T | null {
  const want = normTitle(title)
  if (!want) return null
  const named = list.filter((x) => normTitle(x?.show?.name ?? '') === want)
  if (named.length) return byYear(named, year, (x) => yearOf(x.show?.premiered))
  // O nome com um subtitulo ('Arcane: League of Legends' para 'Arcane'), so
  // com o ano exato: sem ano nao chega para dizer que e a mesma obra.
  if (!year) return null
  return list.find((x) => normTitle(x?.show?.name ?? '').startsWith(want + ' ') && yearOf(x.show?.premiered) === year) ?? null
}

type TvdbHit = { name?: string; translations?: Record<string, string>; aliases?: string[]; year?: string }

/**
 * O filme do TheTVDB para um titulo: o nome, uma traducao ou um alias tem de
 * ser o mesmo (ver [byYear]). Antes ficava o primeiro resultado.
 */
export function pickTvdbMovie<T extends TvdbHit>(hits: T[], title: string, year: number | null): T | null {
  const want = normTitle(title)
  if (!want) return null
  const names = (h: T) => [h.name, ...Object.values(h.translations ?? {}), ...(Array.isArray(h.aliases) ? h.aliases : [])]
  const named = hits.filter((h) => names(h).some((n) => typeof n === 'string' && normTitle(n) === want))
  return byYear(named, year, (h) => yearOf(h.year))
}
