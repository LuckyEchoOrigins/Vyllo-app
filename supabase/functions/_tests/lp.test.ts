// Testes das partes puras do contrato vyllo.activity.v1 (_shared/lp.ts).
//   node --test supabase/functions/_tests/lp.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildEvent,
  checkWindow,
  codeHash,
  hmacKey,
  instant,
  normalizeCode,
  opaqueId,
  parseDay,
  parseStart,
  randomToken,
  type RawEvent,
  removedId,
  safeError,
  userCode,
  validTz,
} from '../_shared/lp.ts'

const SECRET_A = 'aa'.repeat(32)
const SECRET_B = 'bb'.repeat(32)

const raw = (over: Partial<RawEvent> = {}): RawEvent => ({
  src: 'ew',
  src_id: '41',
  type: 'show.episode',
  item_id: 7,
  category: 'show',
  title: 'Estação Norte',
  occurred_at: '2026-12-03T22:41:09.123456+00:00',
  ended_at: null,
  occurred_on: null,
  date_basis: 'marked_at',
  date_precision: 'action',
  recorded_at: '2026-12-03T22:41:09+00:00',
  grp: '3b0c6b1e-6f43-4a51-9a3c-2f1d2a7b8c90',
  details: { season: 2, episode: 5, rewatch: false },
  source: 'app',
  confidence: 'high',
  ...over,
})

test('código: 8 caracteres Crockford, XXXX-XXXX, sem I L O U', () => {
  for (let i = 0; i < 500; i++) {
    assert.match(userCode(), /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/)
  }
})

test('código: normalização igual à da base de dados', async () => {
  assert.equal(normalizeCode('k7qd m2xf'), 'K7QDM2XF')
  assert.equal(normalizeCode('K7QD-M2XF'), 'K7QDM2XF')
  assert.equal(normalizeCode('o1il-lOOx'), '0111100X')
  assert.equal(await codeHash('k7qd-m2xf'), await codeHash('K7QDM2XF'))
})

test('tokens: prefixo + 43 caracteres base64url, todos diferentes', () => {
  const seen = new Set<string>()
  for (let i = 0; i < 200; i++) {
    const t = randomToken('vlp_')
    assert.match(t, /^vlp_[A-Za-z0-9_-]{43}$/)
    seen.add(t)
  }
  assert.equal(seen.size, 200)
  assert.match(randomToken('dc_'), /^dc_[A-Za-z0-9_-]{43}$/)
})

test('start: âmbito e detalhe válidos; campos desconhecidos ignorados', () => {
  assert.deepEqual(parseStart({ client: 'life_patterns', scopes: ['games'], detail: 'basic', extra: 1 }),
    { scopes: ['games'], detail: 'basic' })
  assert.equal(parseStart({ client: 'other', scopes: ['games'], detail: 'basic' }), null)
  assert.equal(parseStart({ client: 'life_patterns', scopes: [], detail: 'basic' }), null)
  assert.equal(parseStart({ client: 'life_patterns', scopes: ['games', 'games'], detail: 'basic' }), null)
  assert.equal(parseStart({ client: 'life_patterns', scopes: ['notes'], detail: 'basic' }), null)
  assert.equal(parseStart({ client: 'life_patterns', scopes: ['games'], detail: 'full' }), null)
  assert.equal(parseStart(null), null)
})

test('dias: só datas de calendário válidas', () => {
  assert.equal(parseDay('2026-12-05'), 20792)
  assert.equal(parseDay('2026-02-30'), null)
  assert.equal(parseDay('2026-2-3'), null)
  assert.equal(parseDay(''), null)
})

test('fuso: só IANA', () => {
  for (const tz of ['Europe/Lisbon', 'America/Sao_Paulo', 'UTC', 'America/Argentina/Buenos_Aires', 'Etc/GMT+1']) {
    assert.ok(validTz(tz), tz)
  }
  for (const tz of ['+01:00', 'UTC+1', 'GMT-3', 'Mars/Base', '', 'Europe/Lisbon; drop', '../etc']) {
    assert.ok(!validTz(tz), tz)
  }
})

test('intervalo: inclusivo, até 31 dias, erros explícitos', () => {
  const q = (s: string) => checkWindow(new URLSearchParams(s))
  assert.deepEqual(q('from=2026-11-06&to=2026-12-05&tz=Europe/Lisbon'),
    { ok: true, from: '2026-11-06', to: '2026-12-05', tz: 'Europe/Lisbon', days: 30 })
  assert.equal((q('from=2026-11-05&to=2026-12-05&tz=UTC') as { days: number }).days, 31)
  assert.deepEqual(q('from=2026-11-04&to=2026-12-05&tz=UTC'), { ok: false, status: 422, error: 'window_too_long', max_days: 31 })
  assert.deepEqual(q('from=2026-12-05&to=2026-12-04&tz=UTC'), { ok: false, status: 400, error: 'invalid_window' })
  assert.deepEqual(q('from=2026-12-05&to=2026-12-05&tz=Mars/Base'), { ok: false, status: 400, error: 'invalid_tz' })
  assert.deepEqual(q('from=2026-12-05&to=2026-12-05'), { ok: false, status: 400, error: 'invalid_request' })
})

test('instantes: UTC, sem frações', () => {
  assert.equal(instant('2026-12-03T22:41:09.987654+00:00'), '2026-12-03T22:41:09Z')
  assert.equal(instant('2026-12-03T23:41:09+01:00'), '2026-12-03T22:41:09Z')
  assert.equal(instant(null), null)
})

test('ids: estáveis na ligação, diferentes noutra ligação, sem ids internos', async () => {
  const a = await hmacKey(SECRET_A)
  const b = await hmacKey(SECRET_B)
  const e1 = await buildEvent(raw(), a, 'titles')
  const e2 = await buildEvent(raw(), a, 'titles')
  const e3 = await buildEvent(raw(), b, 'titles')
  assert.equal(e1.id, e2.id)
  assert.equal(e1.item.ref, e2.item.ref)
  assert.notEqual(e1.id, e3.id)
  assert.notEqual(e1.item.ref, e3.item.ref)
  assert.notEqual(e1.group, e3.group)
  assert.match(e1.id, /^ev_[A-Za-z0-9_-]{22}$/)
  assert.match(e1.item.ref!, /^it_[A-Za-z0-9_-]{22}$/)
  assert.match(e1.group!, /^gr_[A-Za-z0-9_-]{22}$/)
  assert.ok(!JSON.stringify(e1).includes('"7"') && !JSON.stringify(e1).includes('3b0c6b1e'))
  // Fontes diferentes com o mesmo número interno nunca colidem.
  assert.notEqual(await opaqueId(a, 'ev_', 'ew:41'), await opaqueId(a, 'ev_', 'al:41'))
  assert.equal(await removedId(a, '41'), e1.id)
})

test('basic: sem título nem temporada/episódio; version muda', async () => {
  const k = await hmacKey(SECRET_A)
  const t = await buildEvent(raw(), k, 'titles')
  const b = await buildEvent(raw(), k, 'basic')
  assert.equal(t.item.title, 'Estação Norte')
  assert.deepEqual(t.details, { season: 2, episode: 5, rewatch: false })
  assert.equal(b.item.title, null)
  assert.deepEqual(b.details, { rewatch: false })
  assert.equal(b.id, t.id)
  assert.notEqual(b.version, t.version)
  assert.match(t.version, /^v_[A-Za-z0-9_-]{11}$/)
  // Um título que a base de dados deixasse passar em basic é tapado aqui.
  const agg = await buildEvent(raw({ type: 'show.episodes', src: 'al', grp: null,
    details: { episode_count: 3, last_label: 'T1 E9', rewatch: false } }), k, 'basic')
  assert.deepEqual(agg.details, { episode_count: 3, rewatch: false })
  assert.equal(agg.item.title, null)
})

test('version: muda quando muda algo exposto; igual quando não muda', async () => {
  const k = await hmacKey(SECRET_A)
  const a = await buildEvent(raw(), k, 'titles')
  const same = await buildEvent(raw({ occurred_at: '2026-12-03T22:41:09.555+00:00' }), k, 'titles')
  const renamed = await buildEvent(raw({ title: 'Estação Sul' }), k, 'titles')
  assert.equal(a.version, same.version)
  assert.notEqual(a.version, renamed.version)
  assert.equal(a.id, renamed.id)
})

test('datas: medida, declarada e de marcação preservadas', async () => {
  const k = await hmacKey(SECRET_A)
  const session = await buildEvent(raw({
    src: 'pt', src_id: '0b6e', type: 'game.session', category: 'game', grp: null,
    occurred_at: '2026-12-03T20:12:00+00:00', ended_at: '2026-12-03T21:47:30+00:00',
    date_basis: 'measured', date_precision: 'second', details: { duration_seconds: 5730 },
    source: 'playtime',
  }), k, 'titles')
  assert.equal(session.ended_at, '2026-12-03T21:47:30Z')
  assert.equal(session.date_basis, 'measured')
  const film = await buildEvent(raw({
    src: 'al', src_id: '90', type: 'film.completed', category: 'film', grp: null,
    occurred_at: null, occurred_on: '2026-12-03', date_basis: 'declared', date_precision: 'day',
    details: {}, confidence: 'medium',
  }), k, 'titles')
  assert.equal(film.occurred_at, null)
  assert.equal(film.occurred_on, '2026-12-03')
  assert.equal(film.ended_at, null)
  assert.deepEqual(film.details, {})
  await assert.rejects(buildEvent(raw({ occurred_at: null, occurred_on: null }), k, 'titles'))
})

test('logs: só mensagens próprias sem argumentos; do resto só o nome do erro', () => {
  assert.equal(safeError(new Error('rpc lp_session 503')), 'rpc lp_session 503')
  assert.equal(safeError(new Error('evento sem data')), 'evento sem data')
  let parse: unknown
  try { JSON.parse('not json ref_secret abc') } catch (e) { parse = e }
  assert.equal(safeError(parse), 'SyntaxError')
  assert.equal(safeError(new TypeError('error sending request for url (https://x.supabase.co/rest/v1/rpc/lp_session)')), 'TypeError')
  assert.equal(safeError(new Error('rpc lp_session 503 vlp_abc')), 'Error')
  assert.equal(safeError('vlp_abc'), 'error')
  const odd = new Error('x'); odd.name = 'vlp_' + 'a'.repeat(43)
  assert.equal(safeError(odd), 'Error')
})
