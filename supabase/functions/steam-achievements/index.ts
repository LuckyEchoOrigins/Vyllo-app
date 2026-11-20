// Conquistas Steam da conta verificada (OpenID). A chave da Steam so existe
// aqui; o SteamID vem sempre de steam_links (nunca do pedido).
//
// Com a sessao (POST):
//   {action:"status"}                     conta verificada, consentimento
//   {action:"consent", consent, version}  sincronizacao automatica (Premium)
//   {action:"import", lang}               importa ate LIMITS.importBatch
//                                         jogos por importar (a app repete)
//   {action:"sync_game", appid, lang}     atualiza um jogo da biblioteca
//                                         (cache de 15 min por jogo)
// Segundo plano (POST com x-cron-secret = STEAM_ACH_CRON_SECRET):
//   {action:"cron", limit}                Premium com consentimento: jogos
//                                         por importar, com atividade ou com
//                                         a revisao vencida (steam_due_games)
//
// Limites: por utilizador (hora/dia), por jogo (cache), orcamento global
// diario e pausa global num 429 (ver _shared/steam_achievements.ts).

import { ensureCatalog, isAppId, LIMITS, steamLang, syncGame, type AppRow, type SteamCall, type SyncDeps } from '../_shared/steam_achievements.ts'
import { rpc, select, sessionUser } from '../_shared/service_db.ts'

const KEY = Deno.env.get('STEAM_API_KEY') ?? ''
const CRON_SECRET = Deno.env.get('STEAM_ACH_CRON_SECRET') ?? ''
const API = 'https://api.steampowered.com/ISteamUserStats'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

const steam: SteamCall = async (method, params) => {
  const q = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))
  const url = method === 'percentages'
    ? `${API}/GetGlobalAchievementPercentagesForApp/v2/?${q}`
    : method === 'schema'
    ? `${API}/GetSchemaForGame/v2/?key=${KEY}&${q}`
    : `${API}/GetPlayerAchievements/v1/?key=${KEY}&${q}`
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) })
    let body: unknown = null
    try {
      body = await r.json()
    } catch { /* corpo nao JSON */ }
    return { status: r.status, json: body }
  } catch {
    return { status: 599, json: null }
  }
}

const deps: SyncDeps = {
  steam,
  rpc,
  app: async (appId) =>
    (await select<NonNullable<AppRow>>(`steam_apps?select=status,schema_at,percent_at&app_id=eq.${appId}`))[0] ?? null,
  now: () => new Date(),
  // Sem chave, SteamID ou URL nos registos: so o evento e o jogo.
  log: (event, detail) => console.error('steam-achievements', event, JSON.stringify(detail)),
}

type Link = { steam_id: string; auto_sync_consent_at: string | null }
const link = async (userId: string) =>
  (await select<Link>(`steam_links?select=steam_id,auto_sync_consent_at&user_id=eq.${userId}`))[0] ?? null

/** Horas do jogo na biblioteca (arredondadas como em steam_due_games). */
async function libraryHours(userId: string, appId: number): Promise<number | null | undefined> {
  const rows = await select<{ hours_played: number | null }>(
    `items?select=hours_played&user_id=eq.${userId}&category=eq.game&steam_app_id=eq.${appId}`,
  )
  if (!rows.length) return undefined // fora da biblioteca
  const max = Math.max(...rows.map((r) => Number(r.hours_played ?? 0)))
  return Math.round(max * 100) / 100
}

type Game = { app_id: number; status: string; checked_at: string | null; failures: number }

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'method' }, 405)
  let body: Record<string, unknown> = {}
  try {
    body = await req.json()
  } catch { /* vazio */ }

  // ── Segundo plano ──────────────────────────────────────────────────────────
  if (body.action === 'cron') {
    const secret = req.headers.get('x-cron-secret') ?? ''
    if (!CRON_SECRET || secret !== CRON_SECRET) return json({ error: 'unauthorized' }, 401)
    if (!KEY) return json({ error: 'not_configured' }, 503)
    const limit = Math.min(Math.max(Number(body.limit) || 100, 1), 300)
    const due = await rpc('steam_due_games', { p_limit: limit }) as
      { user_id: string; steam_id: string; app_id: number; hours: number | null; reason: string }[]
    const started = Date.now()
    const counts: Record<string, number> = {}
    for (const g of due ?? []) {
      if (Date.now() - started > 100_000) break // dentro do limite da funcao
      const [state] = await select<{ failures: number }>(
        `steam_user_games?select=failures&user_id=eq.${g.user_id}&app_id=eq.${g.app_id}`,
      )
      const out = await syncGame(deps, {
        userId: g.user_id, steamId: g.steam_id, appId: g.app_id,
        lang: 'english', hours: g.hours, failures: state?.failures ?? 0,
      })
      counts[out.result] = (counts[out.result] ?? 0) + 1
      if (out.result === 'paused' || (out.result === 'limited' && out.reason === 'global')) break
    }
    return json({ due: due?.length ?? 0, ...counts })
  }

  // ── Com a sessao ───────────────────────────────────────────────────────────
  const userId = await sessionUser(req)
  if (!userId) return json({ error: 'unauthorized' }, 401)
  const account = await link(userId)
  const lang = steamLang(typeof body.lang === 'string' ? body.lang : null)

  if (body.action === 'status') {
    return json({
      verified: account != null,
      consent: account?.auto_sync_consent_at != null,
      steamId: account?.steam_id ?? null,
    })
  }
  if (!account) return json({ error: 'not_verified' }, 403)

  if (body.action === 'consent') {
    const version = Number(body.version)
    if (body.consent === true && !(Number.isInteger(version) && version > 0)) {
      return json({ error: 'version' }, 400)
    }
    await rpc('steam_set_consent', { p_user: userId, p_consent: body.consent === true, p_version: version || null })
    return json({ ok: true })
  }

  if (body.action === 'import') {
    if (!KEY) return json({ error: 'not_configured' }, 503)
    await rpc('steam_enqueue_library', { p_user: userId })
    const pending = await select<Game>(
      `steam_user_games?select=app_id,status,checked_at,failures&user_id=eq.${userId}` +
        `&or=(status.eq.pending,and(status.eq.error,next_check_at.lte.${new Date().toISOString()}))` +
        `&order=next_check_at.asc&limit=${LIMITS.importBatch}`,
    )
    const counts: Record<string, number> = {}
    let stop: string | null = null
    for (const g of pending) {
      const out = await syncGame(deps, {
        userId, steamId: account.steam_id, appId: g.app_id, lang,
        hours: (await libraryHours(userId, g.app_id)) ?? null, failures: g.failures,
      })
      counts[out.result] = (counts[out.result] ?? 0) + 1
      if (out.result !== 'saved') {
        stop = out.result === 'limited' ? out.reason : 'paused'
        break
      }
    }
    const [left] = await select<{ count: number }>(
      `steam_user_games?select=count&user_id=eq.${userId}&status=eq.pending`,
    )
    return json({ ...counts, remaining: left?.count ?? 0, stopped: stop })
  }

  if (body.action === 'sync_game') {
    const appId = typeof body.appid === 'string' ? Number(body.appid) : body.appid
    if (!isAppId(appId)) return json({ error: 'appid' }, 400)
    // So jogos da propria biblioteca: nada de usar a chave para jogos alheios.
    const hours = await libraryHours(userId, appId)
    if (hours === undefined) return json({ error: 'not_in_library' }, 404)
    const [game] = await select<Game>(
      `steam_user_games?select=app_id,status,checked_at,failures&user_id=eq.${userId}&app_id=eq.${appId}`,
    )
    const fresh = game?.checked_at &&
      Date.now() - Date.parse(game.checked_at) < LIMITS.gameCooldownMinutes * 60_000
    if (fresh) {
      // Sem chamar o jogador: so os textos na lingua pedida, se faltarem.
      await ensureCatalog(deps, appId, lang)
      return json({ result: 'cached', status: game.status })
    }
    if (!KEY) return json({ error: 'not_configured' }, 503)
    const out = await syncGame(deps, {
      userId, steamId: account.steam_id, appId, lang, hours, failures: game?.failures ?? 0,
    })
    return json(out, out.result === 'limited' || out.result === 'paused' ? 429 : 200)
  }

  return json({ error: 'action' }, 400)
})
