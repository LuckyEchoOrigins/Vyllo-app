// Ligacao da conta Steam por OpenID (ver _shared/steam_openid.ts).
//
//   POST  {action:"start"}  com a sessao -> {url} para abrir no browser
//   POST  {action:"unlink"} com a sessao -> apaga a conta verificada e os
//                                          dados pessoais (cascata)
//   GET   ?state=...        a Steam volta aqui; verifica e redireciona para
//                           a app (com.vyllo-app://steam-link?result=...)
//
// Implantada com verify_jwt = false (a Steam nao manda o JWT no regresso);
// o inicio e o desligar validam a sessao aqui. Precisa do segredo
// STEAM_LINK_SECRET (HMAC do state). Nenhum SteamID vem do cliente.

import { loginUrl, readState, signState, verifyResponse } from '../_shared/steam_openid.ts'
import { rpc, sessionUser } from '../_shared/service_db.ts'

const SECRET = Deno.env.get('STEAM_LINK_SECRET') ?? ''
const SELF = `${Deno.env.get('SUPABASE_URL') ?? ''}/functions/v1/steam-link`
const APP_RETURN = Deno.env.get('STEAM_LINK_APP_RETURN') ?? 'com.vyllo-app://steam-link'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

/** O return_to exato (o mesmo no pedido e na verificacao). */
const returnTo = (state: string) => `${SELF}?state=${encodeURIComponent(state)}`

/** Volta a app so com o resultado (sem SteamID nem dados no link). */
const back = (result: string) =>
  new Response(null, { status: 302, headers: { Location: `${APP_RETURN}?result=${encodeURIComponent(result)}` } })

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (!SECRET) return json({ error: 'not_configured' }, 500)
  const now = Math.floor(Date.now() / 1000)

  if (req.method === 'GET') {
    const query = new URL(req.url).searchParams
    const state = query.get('state') ?? ''
    const owner = await readState(SECRET, state, now)
    if ('error' in owner) return back(owner.error)
    const verified = await verifyResponse(query, returnTo(state))
    if ('error' in verified) {
      console.error('steam-link', 'verify', verified.error)
      return back(verified.error)
    }
    try {
      const result = await rpc('steam_link_verified', { p_user: owner.userId, p_steam_id: verified.steamId })
      if (result === 'in_use') return back('in_use')
      // Os jogos Steam da biblioteca ficam por importar (sem chamar a Steam).
      await rpc('steam_enqueue_library', { p_user: owner.userId })
      return back(String(result))
    } catch (error) {
      console.error('steam-link', 'save', String(error))
      return back('save_failed')
    }
  }

  if (req.method !== 'POST') return json({ error: 'method' }, 405)
  const userId = await sessionUser(req)
  if (!userId) return json({ error: 'unauthorized' }, 401)
  let body: { action?: string } = {}
  try {
    body = await req.json()
  } catch { /* corpo vazio */ }

  if (body.action === 'start') {
    const state = await signState(SECRET, userId, now)
    return json({ url: loginUrl(returnTo(state)) })
  }
  if (body.action === 'unlink') {
    const removed = await rpc('steam_unlink', { p_user: userId })
    return json({ ok: true, removed: removed === true })
  }
  return json({ error: 'action' }, 400)
})
