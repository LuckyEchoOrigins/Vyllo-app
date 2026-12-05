// Vyllo × Life Patterns (contrato vyllo.activity.v1, revisão 1.0): ligação.
//
//   POST /lp-connect/v1/start   → código para o utilizador aprovar na app Vyllo
//   POST /lp-connect/v1/token   → a Life Patterns espera pela decisão e recebe o token
//   POST /lp-connect/v1/revoke  → a Life Patterns desliga (204 sempre)
//
// A Life Patterns nunca recebe a sessão Supabase do utilizador: recebe um token
// próprio (vlp_...), só de leitura, guardado aqui só como sha256. Por isso esta
// função é publicada com --no-verify-jwt. Os logs nunca levam tokens, códigos
// nem dados do utilizador.
//
// Publicar (só staging nesta fase): supabase functions deploy lp-connect --no-verify-jwt --use-api

import { rpc } from '../_shared/service_db.ts'
import {
  bearer,
  CODE_TTL_SECONDS,
  codeHash,
  CONTRACT,
  errorResponse,
  ipHash,
  isDeviceCode,
  jsonResponse,
  parseStart,
  POLL_INTERVAL_SECONDS,
  randomToken,
  readJson,
  routePath,
  sha256Hex,
  IDLE_EXPIRY_DAYS,
  userCode,
} from '../_shared/lp.ts'

type Status = { status: string; retry_after?: number; connection_id?: string; grant?: unknown }

async function start(req: Request): Promise<Response> {
  const parsed = parseStart(await readJson(req))
  if (!parsed) return errorResponse(400, 'invalid_request')
  const ip = await ipHash(req)
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = userCode()
    const deviceCode = randomToken('dc_')
    const r = await rpc('lp_request_create', {
      p_device_code_hash: await sha256Hex(deviceCode),
      p_user_code_hash: await codeHash(code),
      p_scopes: parsed.scopes,
      p_detail: parsed.detail,
      p_ip_hash: ip,
    }) as Status
    if (r.status === 'created') {
      return jsonResponse({
        contract: CONTRACT,
        user_code: code,
        device_code: deviceCode,
        expires_in: CODE_TTL_SECONDS,
        interval: POLL_INTERVAL_SECONDS,
      })
    }
    if (r.status === 'rate_limited') return errorResponse(429, 'rate_limited', { retry_after: r.retry_after ?? 60 })
    if (r.status === 'invalid_request') return errorResponse(400, 'invalid_request')
    // 'collision': o código já existe; tenta outro.
  }
  return errorResponse(503, 'unavailable')
}

async function token(req: Request): Promise<Response> {
  const body = await readJson(req) as { device_code?: unknown } | null
  const deviceCode = typeof body?.device_code === 'string' ? body.device_code : ''
  if (!deviceCode) return errorResponse(400, 'invalid_request')
  // Um device_code com formato errado nunca existiu.
  if (!isDeviceCode(deviceCode)) return errorResponse(400, 'expired_token')

  // O token só fica guardado (o hash) se o pedido já estiver aprovado.
  const accessToken = randomToken('vlp_')
  const r = await rpc('lp_request_claim', {
    p_device_code_hash: await sha256Hex(deviceCode),
    p_token_hash: await sha256Hex(accessToken),
  }) as Status
  switch (r.status) {
    case 'approved':
      return jsonResponse({
        contract: CONTRACT,
        access_token: accessToken,
        token_type: 'Bearer',
        connection_id: r.connection_id,
        idle_expiry_days: IDLE_EXPIRY_DAYS,
        grant: r.grant,
      })
    case 'authorization_pending':
    case 'slow_down':
    case 'access_denied':
      return errorResponse(400, r.status)
    default:
      return errorResponse(400, 'expired_token')
  }
}

async function revoke(req: Request): Promise<Response> {
  const t = bearer(req)
  // Token desconhecido, já revogado ou mal formado: 204 na mesma.
  if (t) await rpc('lp_revoke_token', { p_token_hash: await sha256Hex(t) })
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })
}

const routes: Record<string, (req: Request) => Promise<Response>> = {
  '/v1/start': start,
  '/v1/token': token,
  '/v1/revoke': revoke,
}

Deno.serve(async (req) => {
  const handler = routes[routePath(req.url, 'lp-connect')]
  if (!handler) return errorResponse(404, 'not_found')
  if (req.method !== 'POST') return errorResponse(405, 'method_not_allowed')
  try {
    return await handler(req)
  } catch (error) {
    // Só o nome do passo e o estado HTTP da base de dados (ver service_db.ts).
    console.error('lp-connect', error instanceof Error ? error.message : 'error')
    return errorResponse(503, 'unavailable')
  }
})
