// Que fontes de dados e capas de filmes e series a pesquisa pode usar.
//
// Licenca dos dados e direitos das imagens sao questoes separadas (ver
// COMMERCIAL.md e, no repositorio Flutter, docs/covers_risk_matrix.md):
//  - TMDB: os termos da API exigem licenca comercial para dados E imagens.
//    Sem ela, nada do TMDB: so com TMDB_ENABLED=true, alem da TMDB_KEY.
//  - Wikipedia: os cartazes de filmes e series sao quase sempre nao livres.
//    Ficam como ate aqui (ultimo recurso) ate haver decisao; WIKI_POSTERS=false
//    desliga-os. Nunca substituem o TMDB antes do TVmaze.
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
