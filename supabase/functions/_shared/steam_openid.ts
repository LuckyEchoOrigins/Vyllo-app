// Ligacao da conta Steam por OpenID 2.0 ("Iniciar sessao atraves da Steam").
//
// A app nunca envia um SteamID: pede um link de inicio (com o utilizador da
// sessao Supabase), a pessoa entra na propria Steam, e a Steam devolve-a ao
// servidor (return_to). O servidor:
//   1. confirma o "state" assinado (HMAC) e com prazo, que diz a que conta
//      Vyllo pertence o pedido;
//   2. confere os campos da resposta (modo, servidor da Steam, return_to igual
//      ao que pedimos, claimed_id = identity, campos assinados);
//   3. pergunta a propria Steam se a resposta e valida (check_authentication);
//      a Steam recusa uma resposta ja verificada (nonce), por isso uma
//      resposta copiada nao serve duas vezes;
//   4. so entao associa o SteamID64 do claimed_id a conta Vyllo do state.
// Nao ha palavra-passe nem chave da Steam envolvidas.

export const STEAM_OPENID = 'https://steamcommunity.com/openid/login'
const NS = 'http://specs.openid.net/auth/2.0'
const SELECT = 'http://specs.openid.net/auth/2.0/identifier_select'
const CLAIMED = /^https:\/\/steamcommunity\.com\/openid\/id\/(7656119\d{10})$/
export const STATE_TTL_SECONDS = 10 * 60

const enc = new TextEncoder()

function b64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromB64url(text: string): Uint8Array {
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4))
  return Uint8Array.from(s, (c) => c.charCodeAt(0))
}

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data))))
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/** State assinado: a conta Vyllo, o prazo e um valor aleatorio. */
export async function signState(secret: string, userId: string, nowSeconds: number): Promise<string> {
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(12)))
  const body = b64url(enc.encode(JSON.stringify({ u: userId, e: nowSeconds + STATE_TTL_SECONDS, n: nonce })))
  return `${body}.${await hmac(secret, body)}`
}

/** O utilizador do state, ou a razao da recusa. */
export async function readState(
  secret: string, state: string, nowSeconds: number,
): Promise<{ userId: string } | { error: 'state_invalid' | 'state_expired' }> {
  const [body, sig] = state.split('.')
  if (!body || !sig || state.split('.').length !== 2) return { error: 'state_invalid' }
  if (!sameText(sig, await hmac(secret, body))) return { error: 'state_invalid' }
  try {
    const data = JSON.parse(new TextDecoder().decode(fromB64url(body)))
    if (typeof data?.u !== 'string' || typeof data?.e !== 'number') return { error: 'state_invalid' }
    if (data.e < nowSeconds) return { error: 'state_expired' }
    return { userId: data.u }
  } catch {
    return { error: 'state_invalid' }
  }
}

/** URL de entrada na Steam; a Steam volta a [returnTo] (que leva o state). */
export function loginUrl(returnTo: string): string {
  const realm = new URL(returnTo).origin
  const params = new URLSearchParams({
    'openid.ns': NS,
    'openid.mode': 'checkid_setup',
    'openid.return_to': returnTo,
    'openid.realm': realm,
    'openid.identity': SELECT,
    'openid.claimed_id': SELECT,
  })
  return `${STEAM_OPENID}?${params}`
}

export type OpenIdResult =
  | { steamId: string }
  | { error: 'cancelled' | 'bad_response' | 'return_to_mismatch' | 'not_signed' | 'rejected' | 'steam_unavailable' }

/**
 * Verifica a resposta da Steam. [query]: os parametros recebidos no
 * return_to; [expectedReturnTo]: o return_to exato que pedimos (com o state).
 */
export async function verifyResponse(
  query: URLSearchParams,
  expectedReturnTo: string,
  fetcher: typeof fetch = fetch,
): Promise<OpenIdResult> {
  const mode = query.get('openid.mode')
  if (mode === 'cancel') return { error: 'cancelled' }
  if (mode !== 'id_res' || query.get('openid.ns') !== NS) return { error: 'bad_response' }
  if (query.get('openid.op_endpoint') !== STEAM_OPENID) return { error: 'bad_response' }
  if (query.get('openid.return_to') !== expectedReturnTo) return { error: 'return_to_mismatch' }
  const claimed = query.get('openid.claimed_id') ?? ''
  const match = CLAIMED.exec(claimed)
  if (!match || query.get('openid.identity') !== claimed) return { error: 'bad_response' }
  const signed = (query.get('openid.signed') ?? '').split(',')
  for (const field of ['op_endpoint', 'claimed_id', 'identity', 'return_to', 'response_nonce', 'assoc_handle']) {
    if (!signed.includes(field)) return { error: 'not_signed' }
  }
  if (!query.get('openid.sig') || !query.get('openid.response_nonce')) return { error: 'not_signed' }

  // A Steam confirma a assinatura (e que o nonce nao foi usado).
  const check = new URLSearchParams()
  for (const [key, value] of query) if (key.startsWith('openid.')) check.set(key, value)
  check.set('openid.mode', 'check_authentication')
  let text: string
  try {
    const r = await fetcher(STEAM_OPENID, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: check.toString(),
      signal: AbortSignal.timeout(8000),
    })
    if (!r.ok) return { error: 'steam_unavailable' }
    text = await r.text()
  } catch {
    return { error: 'steam_unavailable' }
  }
  const valid = text.split('\n').some((line) => line.trim() === 'is_valid:true')
  if (!valid) return { error: 'rejected' }
  return { steamId: match[1] }
}
