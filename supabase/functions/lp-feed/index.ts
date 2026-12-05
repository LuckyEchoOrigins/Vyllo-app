// Vyllo × Life Patterns (contrato vyllo.activity.v1, revisão 1.0): feed só de leitura.
//
//   GET /lp-feed/v1/connection           → estado da ligação e grant atual
//   GET /lp-feed/v1/events?from&to&tz    → acontecimentos autorizados de dias locais
//
// Autenticação: Authorization: Bearer vlp_... (o token da ligação, nunca uma
// sessão Supabase). Cada 200 é completo para os dias pedidos; acima dos limites
// responde 422 e nenhum evento. Os logs nunca levam tokens, títulos nem fusos.
//
// Publicar (só staging nesta fase): supabase functions deploy lp-feed --no-verify-jwt --use-api

import { rpc } from '../_shared/service_db.ts'
import {
  bearer,
  buildEvent,
  checkWindow,
  CONTRACT,
  type Detail,
  errorResponse,
  type Grant,
  hmacKey,
  instant,
  jsonResponse,
  MAX_EVENTS,
  MAX_EVENTS_ONE_DAY,
  type RawEvent,
  removedId,
  routePath,
  sha256Hex,
} from '../_shared/lp.ts'

type Session = {
  status: string
  retry_after?: number
  connection: string
  connection_id: string
  ref_secret: string
  created_at: string
  last_used_at: string
  expires_if_unused_at: string
  grant: Grant
}

/** Autentica e aplica os limites; devolve a sessão ou a resposta de erro. */
async function authenticate(req: Request, endpoint: 'events' | 'connection'): Promise<Session | Response> {
  const t = bearer(req)
  if (!t) return errorResponse(401, 'invalid_token')
  const s = await rpc('lp_session', { p_token_hash: await sha256Hex(t), p_endpoint: endpoint }) as Session
  switch (s.status) {
    case 'ok':
      return s
    case 'connection_revoked':
    case 'connection_expired':
      return errorResponse(401, s.status)
    case 'rate_limited':
      return errorResponse(429, 'rate_limited', { retry_after: s.retry_after ?? 60 })
    default:
      return errorResponse(401, 'invalid_token')
  }
}

async function connection(req: Request): Promise<Response> {
  const s = await authenticate(req, 'connection')
  if (s instanceof Response) return s
  return jsonResponse({
    contract: CONTRACT,
    connection_id: s.connection_id,
    status: 'active',
    created_at: s.created_at,
    last_used_at: s.last_used_at,
    expires_if_unused_at: s.expires_if_unused_at,
    grant: s.grant,
  })
}

async function events(req: Request): Promise<Response> {
  const s = await authenticate(req, 'events')
  if (s instanceof Response) return s
  const w = checkWindow(new URL(req.url).searchParams)
  if (!w.ok) return errorResponse(w.status, w.error, w.max_days ? { max_days: w.max_days } : {})

  const max = w.days === 1 ? MAX_EVENTS_ONE_DAY : MAX_EVENTS
  const r = await rpc('lp_events_raw', {
    p_connection: s.connection,
    p_from: w.from,
    p_to: w.to,
    p_tz: w.tz,
    p_max: max,
  }) as {
    status: string
    grant: Grant
    effective_from: string
    events: RawEvent[]
    removed: { src_id: string; removed_at: string }[]
  }
  switch (r.status) {
    case 'ok':
      break
    case 'too_many':
      return w.days === 1
        ? errorResponse(422, 'day_too_large', { max_events: MAX_EVENTS_ONE_DAY })
        : errorResponse(422, 'too_many_events', { max_events: MAX_EVENTS })
    case 'invalid_tz':
      return errorResponse(400, 'invalid_tz')
    case 'invalid_window':
      return errorResponse(400, 'invalid_window')
    case 'connection_revoked':
      return errorResponse(401, 'connection_revoked')
    default:
      return errorResponse(503, 'unavailable')
  }

  // O grant e os eventos vêm da mesma leitura: nunca um grant antigo com dados novos.
  const key = await hmacKey(s.ref_secret)
  const detail: Detail = r.grant.detail
  const built = []
  for (const raw of r.events) built.push(await buildEvent(raw, key, detail))
  const removed = []
  for (const x of r.removed) {
    removed.push({ id: await removedId(key, x.src_id), removed_at: instant(x.removed_at)! })
  }
  return jsonResponse({
    contract: CONTRACT,
    status: 'complete',
    connection_id: s.connection_id,
    generated_at: instant(new Date().toISOString()),
    grant: r.grant,
    window: { from: w.from, to: w.to, tz: w.tz, effective_from: r.effective_from },
    events: built,
    removed,
  })
}

const routes: Record<string, (req: Request) => Promise<Response>> = {
  '/v1/connection': connection,
  '/v1/events': events,
}

Deno.serve(async (req) => {
  const handler = routes[routePath(req.url, 'lp-feed')]
  if (!handler) return errorResponse(404, 'not_found')
  if (req.method !== 'GET') return errorResponse(405, 'method_not_allowed')
  try {
    return await handler(req)
  } catch (error) {
    // Só o nome do passo e o estado HTTP da base de dados (ver service_db.ts).
    console.error('lp-feed', error instanceof Error ? error.message : 'error')
    return errorResponse(503, 'unavailable')
  }
})
