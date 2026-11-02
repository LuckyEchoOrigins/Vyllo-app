// node --test supabase/functions/search/sources_test.ts  (Node 23.6+)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { seriesCover, tmdbKey, wikiPostersEnabled, type Env } from './sources.ts'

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
