// Vyllo × Life Patterns: contrato vyllo.activity.v1 (revisão 1.0, congelada).
// Partes puras (sem rede nem base de dados), usadas por lp-connect e lp-feed e
// testadas em _tests/lp.test.ts. Não acrescentar campos: o contrato está congelado.

export const CONTRACT = 'vyllo.activity.v1'
export const SCOPES = ['games', 'films', 'episodes', 'books'] as const
export const DETAILS = ['titles', 'basic'] as const
export const MAX_DAYS = 31
export const MAX_EVENTS = 1000
export const MAX_EVENTS_ONE_DAY = 5000
export const CODE_TTL_SECONDS = 600
export const POLL_INTERVAL_SECONDS = 5
export const IDLE_EXPIRY_DAYS = 180

// Crockford base32: sem I, L, O, U.
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

export type Scope = typeof SCOPES[number]
export type Detail = typeof DETAILS[number]

export type ErrorCode =
  | 'invalid_request' | 'invalid_window' | 'invalid_tz' | 'window_too_long' | 'too_many_events'
  | 'day_too_large' | 'invalid_token' | 'connection_revoked' | 'connection_expired'
  | 'authorization_pending' | 'slow_down' | 'access_denied' | 'expired_token'
  | 'rate_limited' | 'not_found' | 'method_not_allowed' | 'unavailable'

const baseHeaders = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...baseHeaders, ...headers } })
}

export function errorResponse(
  status: number,
  error: ErrorCode,
  extra: { max_days?: number; max_events?: number; retry_after?: number } = {},
): Response {
  const headers: Record<string, string> = {}
  if (extra.retry_after != null) headers['Retry-After'] = String(extra.retry_after)
  return jsonResponse({ contract: CONTRACT, error, ...extra }, status, headers)
}

export function base64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** prefix + 43 caracteres base64url (256 bits aleatórios). */
export function randomToken(prefix: 'vlp_' | 'dc_'): string {
  return prefix + base64url(crypto.getRandomValues(new Uint8Array(32)))
}

/** 'K7QD-M2XF': 8 caracteres Crockford (40 bits). 256 é múltiplo de 32: sem viés. */
export function userCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  const chars = Array.from(bytes, (b) => CROCKFORD[b & 31]).join('')
  return `${chars.slice(0, 4)}-${chars.slice(4)}`
}

/** O mesmo que public.lp_normalize_code: maiúsculas, só letras e dígitos, O→0, I/L→1. */
export function normalizeCode(code: string): string {
  return code.replace(/[^A-Za-z0-9]/g, '').toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1')
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** O mesmo que public.lp_code_hash. */
export const codeHash = (code: string) => sha256Hex('lp-code:' + normalizeCode(code))

export const isToken = (value: string) => /^vlp_[A-Za-z0-9_-]{43}$/.test(value)
export const isDeviceCode = (value: string) => /^dc_[A-Za-z0-9_-]{43}$/.test(value)

/** 'Bearer vlp_...' → 'vlp_...' ou null. */
export function bearer(req: Request): string | null {
  const auth = req.headers.get('Authorization') ?? ''
  const m = /^Bearer (\S+)$/.exec(auth)
  return m && isToken(m[1]) ? m[1] : null
}

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

/** Id opaco: prefixo + 22 caracteres de HMAC-SHA256(segredo da ligação, mensagem). */
export async function opaqueId(secret: CryptoKey, prefix: 'ev_' | 'it_' | 'gr_', message: string): Promise<string> {
  const mac = await crypto.subtle.sign('HMAC', secret, new TextEncoder().encode(message))
  return prefix + base64url(new Uint8Array(mac)).slice(0, 22)
}

export function hmacKey(secretHex: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', hexToBytes(secretHex), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
}

/** Validação do corpo de start: âmbito e detalhe. Campos desconhecidos são ignorados. */
export function parseStart(body: unknown): { scopes: Scope[]; detail: Detail } | null {
  if (!body || typeof body !== 'object') return null
  const b = body as Record<string, unknown>
  if (b.client !== 'life_patterns') return null
  if (!Array.isArray(b.scopes) || b.scopes.length < 1 || b.scopes.length > 4) return null
  if (!b.scopes.every((s) => (SCOPES as readonly unknown[]).includes(s))) return null
  if (new Set(b.scopes).size !== b.scopes.length) return null
  if (!(DETAILS as readonly unknown[]).includes(b.detail)) return null
  return { scopes: b.scopes as Scope[], detail: b.detail as Detail }
}

/** 'AAAA-MM-DD' de calendário válido → número de dias desde 1970, ou null. */
export function parseDay(value: string | null): number | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const t = Date.parse(value + 'T00:00:00Z')
  if (Number.isNaN(t)) return null
  if (new Date(t).toISOString().slice(0, 10) !== value) return null // 2026-02-30
  return Math.round(t / 86_400_000)
}

/** Fuso IANA ('Europe/Lisbon', 'UTC'). Recusa desvios ('+01:00', 'UTC+1', 'GMT+1'). */
export function validTz(tz: string | null): boolean {
  if (!tz || tz.length > 64) return false
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/.test(tz)) return false
  if (/^(UTC|GMT)[+-]/i.test(tz)) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

export type WindowCheck =
  | { ok: true; from: string; to: string; tz: string; days: number }
  | { ok: false; status: number; error: ErrorCode; max_days?: number }

export function checkWindow(params: URLSearchParams): WindowCheck {
  const from = params.get('from')
  const to = params.get('to')
  const tz = params.get('tz')
  if (from == null || to == null || tz == null) return { ok: false, status: 400, error: 'invalid_request' }
  const f = parseDay(from)
  const t = parseDay(to)
  if (f == null || t == null || t < f) return { ok: false, status: 400, error: 'invalid_window' }
  if (!validTz(tz)) return { ok: false, status: 400, error: 'invalid_tz' }
  const days = t - f + 1
  if (days > MAX_DAYS) return { ok: false, status: 422, error: 'window_too_long', max_days: MAX_DAYS }
  return { ok: true, from, to, tz, days }
}

export type Grant = {
  revision: number
  scopes: Scope[]
  detail: Detail
  history_from: string
  updated_at: string
}

/** Linha de lp_events_raw (nomes internos; nunca sai como está). */
export type RawEvent = {
  src: 'pt' | 'ew' | 'al'
  src_id: string
  type: 'game.session' | 'show.episode' | 'show.episodes' | 'film.completed' | 'book.completed'
  item_id: number | null
  category: 'game' | 'show' | 'film' | 'book'
  title: string | null
  occurred_at: string | null
  ended_at: string | null
  occurred_on: string | null
  date_basis: 'measured' | 'declared' | 'marked_at'
  date_precision: 'second' | 'action' | 'day'
  recorded_at: string
  grp: string | null
  details: Record<string, unknown>
  source: 'playtime' | 'app'
  confidence: 'high' | 'medium'
}

/** Instante → 'AAAA-MM-DDTHH:MM:SSZ' (UTC, sem frações). */
export function instant(value: string | null): string | null {
  if (value == null) return null
  const t = Date.parse(value)
  if (Number.isNaN(t)) throw new Error('instante inválido')
  return new Date(Math.floor(t / 1000) * 1000).toISOString().replace('.000Z', 'Z')
}

const DETAIL_KEYS: Record<RawEvent['type'], { titles: string[]; basic: string[] }> = {
  'game.session': { titles: ['duration_seconds'], basic: ['duration_seconds'] },
  'show.episode': { titles: ['season', 'episode', 'rewatch'], basic: ['rewatch'] },
  'show.episodes': { titles: ['episode_count', 'last_label', 'rewatch'], basic: ['episode_count', 'rewatch'] },
  'film.completed': { titles: [], basic: [] },
  'book.completed': { titles: [], basic: [] },
}

/**
 * Linha interna → evento do contrato. O detalhe aplica-se aqui outra vez (a
 * base de dados já o aplica): em basic nunca sai um título nem temporada/episódio.
 */
export async function buildEvent(raw: RawEvent, key: CryptoKey, detail: Detail) {
  const allowed = DETAIL_KEYS[raw.type][detail]
  const details: Record<string, unknown> = {}
  for (const k of allowed) if (raw.details?.[k] !== undefined && raw.details[k] !== null) details[k] = raw.details[k]
  const occurredAt = instant(raw.occurred_at)
  const occurredOn = occurredAt ? null : raw.occurred_on
  if (!occurredAt && !occurredOn) throw new Error('evento sem data')
  const body = {
    type: raw.type,
    occurred_at: occurredAt,
    ended_at: raw.type === 'game.session' ? instant(raw.ended_at) : null,
    occurred_on: occurredOn,
    date_basis: raw.date_basis,
    date_precision: raw.date_precision,
    recorded_at: instant(raw.recorded_at)!,
    group: raw.grp ? await opaqueId(key, 'gr_', 'batch:' + raw.grp) : null,
    item: {
      ref: raw.item_id != null ? await opaqueId(key, 'it_', 'item:' + raw.item_id) : null,
      category: raw.category,
      title: detail === 'titles' && raw.title ? raw.title.slice(0, 300) : null,
    },
    details,
    source: raw.source,
    confidence: raw.confidence,
  }
  const id = await opaqueId(key, 'ev_', `${raw.src}:${raw.src_id}`)
  const version = 'v_' + base64url(hexToBytes(await sha256Hex(JSON.stringify(body)))).slice(0, 11)
  return { id, version, ...body }
}

export async function removedId(key: CryptoKey, srcId: string): Promise<string> {
  return await opaqueId(key, 'ev_', `ew:${srcId}`)
}

/** Hash do IP para o limite de start (o IP nunca fica guardado). */
export async function ipHash(req: Request): Promise<string> {
  const ip = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown'
  return (await sha256Hex('lp-ip:' + ip)).slice(0, 32)
}

/** Corpo JSON até 4 KB; null se não for JSON ou for maior. */
export async function readJson(req: Request): Promise<unknown | null> {
  const text = await req.text().catch(() => '')
  if (text.length > 4096) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** '/functions/v1/lp-feed/v1/events' ou '/lp-feed/v1/events' → '/v1/events'. */
export function routePath(url: string, fn: 'lp-connect' | 'lp-feed'): string {
  const path = new URL(url).pathname
  const i = path.indexOf('/' + fn)
  return i < 0 ? path : path.slice(i + fn.length + 1) || '/'
}

/**
 * O que se pode registar de um erro inesperado. Só as mensagens próprias, sem
 * argumentos (`rpc <função> <estado HTTP>` e as duas de buildEvent); de tudo o
 * resto só o nome (SyntaxError, TypeError, TimeoutError...). As mensagens do
 * runtime podem trazer partes da resposta da base de dados (o JSON.parse do V8
 * cita o início do texto) ou o URL de um fetch, e nunca vão para os logs.
 */
export function safeError(error: unknown): string {
  if (!(error instanceof Error)) return 'error'
  if (/^rpc lp_[a-z_]+ \d{3}$/.test(error.message)) return error.message
  if (error.message === 'instante inválido' || error.message === 'evento sem data') return error.message
  return /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'Error'
}
