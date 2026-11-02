// node --test supabase/functions/search/sources_test.ts  (Node 23.6+)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickTvdbMovie, pickTvmazeShow, seriesCover, tmdbKey, wikiPostersEnabled, type Env } from './sources.ts'

const env = (vars: Record<string, string>): Env => (name) => vars[name]

test('TMDB desligado por omissao, mesmo com a chave definida', () => {
  assert.equal(tmdbKey(env({ TMDB_KEY: 'k' })), null)
  assert.equal(tmdbKey(env({ TMDB_KEY: 'k', TMDB_ENABLED: 'false' })), null)
  assert.equal(tmdbKey(env({ TMDB_KEY: 'k', TMDB_ENABLED: '1' })), null)
})

test('TMDB so com TMDB_ENABLED=true e uma chave', () => {
  assert.equal(tmdbKey(env({ TMDB_KEY: 'k', TMDB_ENABLED: 'true' })), 'k')
  assert.equal(tmdbKey(env({ TMDB_ENABLED: 'true' })), null)
  assert.equal(tmdbKey(env({ TMDB_KEY: '  ', TMDB_ENABLED: 'true' })), null)
})

test('cartazes da Wikipedia: como ate aqui, salvo WIKI_POSTERS=false', () => {
  assert.equal(wikiPostersEnabled(env({})), true)
  assert.equal(wikiPostersEnabled(env({ WIKI_POSTERS: 'false' })), false)
})

test('series: TMDB, depois TVmaze; sem TMDB nunca salta o TVmaze', () => {
  assert.equal(seriesCover('tmdb.jpg', 'tvmaze.jpg'), 'tmdb.jpg')
  assert.equal(seriesCover(null, 'tvmaze.jpg'), 'tvmaze.jpg')
  assert.equal(seriesCover(undefined, null), null)
})

const show = (name: string, premiered: string | null, id = name) => ({ id, show: { name, premiered } })

test('TVmaze: so a serie com o mesmo nome, nunca o primeiro resultado', () => {
  const list = [show('The Office (UK)', '2001-07-09'), show('The Office', '2005-03-24', 'us'), show('The Office', '2001-07-09', 'uk')]
  assert.equal(pickTvmazeShow(list, 'The Office', 2005)?.id, 'us')
  assert.equal(pickTvmazeShow(list, 'The Office', 2001)?.id, 'uk')
  assert.equal(pickTvmazeShow(list, 'the office!', null)?.id, 'us') // sem ano: o primeiro com o nome
  // Outra serie no topo da pesquisa nao serve.
  assert.equal(pickTvmazeShow([show('La Casa de Papel', '2017-05-02')], 'Money Heist', 2017), null)
})

test('TVmaze: com ano, nada longe dele; um ano de distancia serve', () => {
  const list = [show('Dune', '2000-12-03')]
  assert.equal(pickTvmazeShow(list, 'Dune', 2021), null)
  assert.equal(pickTvmazeShow(list, 'Dune', 2001)?.id, 'Dune')
  assert.equal(pickTvmazeShow([show('Dune', null)], 'Dune', 2021)?.id, 'Dune')
})

test('TVmaze: nome com subtitulo so com o ano exato', () => {
  const list = [show('Arcane: League of Legends', '2021-11-06')]
  assert.equal(pickTvmazeShow(list, 'Arcane', 2021)?.id, 'Arcane: League of Legends')
  assert.equal(pickTvmazeShow(list, 'Arcane', 2022), null)
  assert.equal(pickTvmazeShow(list, 'Arcane', null), null)
  assert.equal(pickTvmazeShow([show('Arcanes', '2021-01-01')], 'Arcane', 2021), null)
})

test('TheTVDB: nome, traducao ou alias iguais; ano perto', () => {
  const hits = [
    { name: 'Heat', year: '1986', id: 'heat86' },
    { name: 'Heat', year: '1995', id: 'heat95' },
    { name: 'Les Intouchables', translations: { eng: 'The Intouchables', por: 'Amigos Improváveis' }, year: '2011', id: 'int' },
    { name: 'Crouching Tiger, Hidden Dragon', aliases: ['Wo hu cang long'], year: '2000', id: 'tiger' },
  ]
  assert.equal(pickTvdbMovie(hits, 'Heat', 1995)?.id, 'heat95')
  assert.equal(pickTvdbMovie(hits, 'Amigos Improvaveis', 2011)?.id, 'int')
  assert.equal(pickTvdbMovie(hits, 'Wo Hu Cang Long', 2000)?.id, 'tiger')
  assert.equal(pickTvdbMovie(hits, 'Heat', 2020), null)
  assert.equal(pickTvdbMovie(hits, 'Heath', 1995), null)
  assert.equal(pickTvdbMovie([], 'Heat', 1995), null)
})

test('o apostrofo nao separa palavras', () => {
  assert.equal(pickTvmazeShow([show("Grey's Anatomy", '2005-03-27')], 'Greys Anatomy', 2005)?.id, "Grey's Anatomy")
})
