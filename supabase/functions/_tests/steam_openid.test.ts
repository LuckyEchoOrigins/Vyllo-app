// node --test supabase/functions/_tests/  (Node >= 22, TypeScript nativo)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loginUrl, readState, signState, STEAM_OPENID, verifyResponse } from '../_shared/steam_openid.ts'

const SECRET = 'test-secret'
const NOW = 1_800_000_000
const SELF = 'https://example.supabase.co/functions/v1/steam-link'
const ME = '76561198000000001'
const OTHER = '76561198000000002'

function steamReply(steamId: string, returnTo: string, extra: Record<string, string> = {}) {
  const claimed = `https://steamcommunity.com/openid/id/${steamId}`
  return new URLSearchParams({
    'openid.ns': 'http://specs.openid.net/auth/2.0',
    'openid.mode': 'id_res',
    'openid.op_endpoint': STEAM_OPENID,
    'openid.claimed_id': claimed,
    'openid.identity': claimed,
    'openid.return_to': returnTo,
    'openid.response_nonce': '2026-11-19T10:00:00Zabc',
    'openid.assoc_handle': '1234567890',
    'openid.signed': 'signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle',
    'openid.sig': 'c2lnbmF0dXJl',
    ...extra,
  })
}

/** Steam falsa: so valida as respostas que ela propria "assinou" e uma vez. */
function fakeSteam(signedFor: Set<string>) {
  const seen = new Set<string>()
  const calls: URLSearchParams[] = []
  const fetcher = (async (_url: string, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body))
    calls.push(body)
    const key = `${body.get('openid.claimed_id')}|${body.get('openid.response_nonce')}`
    const ok = body.get('openid.mode') === 'check_authentication' && signedFor.has(key) && !seen.has(key)
    seen.add(key)
    return new Response(`ns:http://specs.openid.net/auth/2.0\nis_valid:${ok}\n`)
  }) as typeof fetch
  return { fetcher, calls }
}

const sig = (steamId: string) => `https://steamcommunity.com/openid/id/${steamId}|2026-11-19T10:00:00Zabc`

test('state: assinado, com prazo, e de um so utilizador', async () => {
  const state = await signState(SECRET, 'user-a', NOW)
  assert.deepEqual(await readState(SECRET, state, NOW + 60), { userId: 'user-a' })
  assert.deepEqual(await readState(SECRET, state, NOW + 601), { error: 'state_expired' })
  assert.deepEqual(await readState('outro-segredo', state, NOW), { error: 'state_invalid' })
  const [body, mac] = state.split('.')
  const forged = Buffer.from(JSON.stringify({ u: 'user-b', e: NOW + 600, n: 'x' })).toString('base64url')
  assert.deepEqual(await readState(SECRET, `${forged}.${mac}`, NOW), { error: 'state_invalid' })
  assert.deepEqual(await readState(SECRET, `${body}.${mac}x`, NOW), { error: 'state_invalid' })
  assert.deepEqual(await readState(SECRET, 'lixo', NOW), { error: 'state_invalid' })
})

test('link de inicio: Steam, identifier_select e realm do servidor', () => {
  const url = new URL(loginUrl(`${SELF}?state=abc`))
  assert.equal(`${url.origin}${url.pathname}`, STEAM_OPENID)
  assert.equal(url.searchParams.get('openid.mode'), 'checkid_setup')
  assert.equal(url.searchParams.get('openid.return_to'), `${SELF}?state=abc`)
  assert.equal(url.searchParams.get('openid.realm'), 'https://example.supabase.co')
  assert.equal(url.searchParams.get('openid.claimed_id'), 'http://specs.openid.net/auth/2.0/identifier_select')
})

test('ligacao valida: a Steam confirma e devolve o SteamID do claimed_id', async () => {
  const returnTo = `${SELF}?state=s1`
  const steam = fakeSteam(new Set([sig(ME)]))
  const result = await verifyResponse(steamReply(ME, returnTo), returnTo, steam.fetcher)
  assert.deepEqual(result, { steamId: ME })
  assert.equal(steam.calls.length, 1)
  assert.equal(steam.calls[0].get('openid.mode'), 'check_authentication')
  assert.equal(steam.calls[0].get('openid.sig'), 'c2lnbmF0dXJl')
})

test('SteamID de outra pessoa: claimed_id trocado nao passa na Steam', async () => {
  const returnTo = `${SELF}?state=s1`
  // A Steam so assinou a resposta de ME; o atacante troca para OTHER.
  const steam = fakeSteam(new Set([sig(ME)]))
  const forged = steamReply(ME, returnTo, {
    'openid.claimed_id': `https://steamcommunity.com/openid/id/${OTHER}`,
    'openid.identity': `https://steamcommunity.com/openid/id/${OTHER}`,
  })
  assert.deepEqual(await verifyResponse(forged, returnTo, steam.fetcher), { error: 'rejected' })
})

test('repeticao da mesma resposta: a Steam recusa a segunda', async () => {
  const returnTo = `${SELF}?state=s1`
  const steam = fakeSteam(new Set([sig(ME)]))
  assert.deepEqual(await verifyResponse(steamReply(ME, returnTo), returnTo, steam.fetcher), { steamId: ME })
  assert.deepEqual(await verifyResponse(steamReply(ME, returnTo), returnTo, steam.fetcher), { error: 'rejected' })
})

test('resposta para outro state (outra conta Vyllo): recusada sem perguntar a Steam', async () => {
  const steam = fakeSteam(new Set([sig(ME)]))
  const reply = steamReply(ME, `${SELF}?state=de-outro`)
  assert.deepEqual(await verifyResponse(reply, `${SELF}?state=meu`, steam.fetcher), { error: 'return_to_mismatch' })
  assert.equal(steam.calls.length, 0)
})

test('respostas mal formadas, canceladas, nao assinadas ou de outro servidor', async () => {
  const returnTo = `${SELF}?state=s1`
  const steam = fakeSteam(new Set([sig(ME)]))
  const cases: [Record<string, string>, string][] = [
    [{ 'openid.mode': 'cancel' }, 'cancelled'],
    [{ 'openid.op_endpoint': 'https://evil.example/openid/login' }, 'bad_response'],
    [{ 'openid.claimed_id': 'https://evil.example/openid/id/76561198000000001' }, 'bad_response'],
    [{ 'openid.identity': `https://steamcommunity.com/openid/id/${OTHER}` }, 'bad_response'],
    [{ 'openid.claimed_id': 'https://steamcommunity.com/openid/id/123', 'openid.identity': 'https://steamcommunity.com/openid/id/123' }, 'bad_response'],
    [{ 'openid.signed': 'signed,op_endpoint,claimed_id,identity' }, 'not_signed'],
  ]
  for (const [extra, error] of cases) {
    assert.deepEqual(await verifyResponse(steamReply(ME, returnTo, extra), returnTo, steam.fetcher), { error }, error)
  }
  assert.equal(steam.calls.length, 0)
})

test('Steam indisponivel: nada e associado', async () => {
  const returnTo = `${SELF}?state=s1`
  const down = (async () => new Response('', { status: 503 })) as typeof fetch
  const timeout = (async () => { throw new Error('timeout') }) as typeof fetch
  assert.deepEqual(await verifyResponse(steamReply(ME, returnTo), returnTo, down), { error: 'steam_unavailable' })
  assert.deepEqual(await verifyResponse(steamReply(ME, returnTo), returnTo, timeout), { error: 'steam_unavailable' })
})
