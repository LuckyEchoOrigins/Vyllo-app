// Conquistas Steam da conta verificada (OpenID). A chave da Steam so existe
// aqui; o SteamID vem sempre de steam_links (nunca do pedido).
//
// Com a sessao (POST), Free e Premium:
//   {action:"status"}                     conta verificada, consentimento, progresso
//   {action:"progress"}                   so o progresso da importacao
//   {action:"consent", consent, version}  sincronizacao automatica (Premium)
//   {action:"import", lang, refresh}      importa ate LIMITS.importBatch jogos
//                                         (refresh: atualizacao manual, com os
//                                         jogos com atividade desde a ultima vez)
//                                         (colecao Vyllo + jogos jogados da
//                                         biblioteca Steam); a app repete
//                                         enquanto "remaining" > 0
//   {action:"import_pause", paused}       interrompe/retoma (o segundo plano
//                                         tambem respeita)
//   {action:"sync_game", appid, lang}     atualiza um jogo (cache de 15 min,
//                                         recuo apos erro, reserva por jogo)
// Segundo plano (POST com x-cron-secret = STEAM_ACH_CRON_SECRET):
//   {action:"cron", limit}                Premium com consentimento: relê as
//                                         bibliotecas com mais de um dia e
//                                         sincroniza os jogos com necessidade
//                                         real (steam_due_games)
//
// Limites: por utilizador (hora/dia), por jogo (cache e reserva), orcamento
// global diario e pausa global num 429 (ver _shared/steam_achievements.ts).

import {
  ensureCatalog, isAppId, LIMITS, refreshLibrary, steamLang, syncGame,
  type AppRow, type SteamCall, type SyncDeps,
} from '../_shared/steam_achievements.ts'
import { rpc, select, sessionUser } from '../_shared/service_db.ts'

const KEY = Deno.env.get('STEAM_API_KEY') ?? ''
const CRON_SECRET = Deno.env.get('STEAM_ACH_CRON_SECRET') ?? ''
const STATS = 'https://api.steampowered.com/ISteamUserStats'
const PLAYER = 'https://api.steampowered.com/IPlayerService'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

const steam: SteamCall = async (method, params) => {
  const q = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))
  const url = method === 'percentages'
    ? `${STATS}/GetGlobalAchievementPercentagesForApp/v2/?${q}`
    : method === 'schema'
    ? `${STATS}/GetSchemaForGame/v2/?key=${KEY}&${q}`
    : method === 'owned'
    ? `${PLAYER}/GetOwnedGames/v1/?key=${KEY}&include_appinfo=1&include_played_free_games=1&format=json&${q}`
    : `${STATS}/GetPlayerAchievements/v1/?key=${KEY}&${q}`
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

type Link = {
  steam_id: string; auto_sync_consent_at: string | null; library_at: string | null
  hour_start: string; day_start: string
}
const link = async (userId: string) =>
  (await select<Link>(
    `steam_links?select=steam_id,auto_sync_consent_at,library_at,hour_start,day_start&user_id=eq.${userId}`,
  ))[0] ?? null

/** Quando volta a haver chamadas depois de um limite da conta (para a app). */
async function retryAt(userId: string, reason: string | null): Promise<string | null> {
  if (reason !== 'user_hour' && reason !== 'user_day') return null
  const fresh = await link(userId)
  if (!fresh) return null
  if (reason === 'user_hour') return new Date(Date.parse(fresh.hour_start) + 3_600_000).toISOString()
  const d = new Date(`${fresh.day_start}T00:00:00Z`)
  return new Date(d.getTime() + 86_400_000).toISOString()
}

/** Horas do jogo na colecao Vyllo (arredondadas como em steam_due_games). */
async function collectionHours(userId: string, appId: number): Promise<number | null | undefined> {
  const rows = await select<{ hours_played: number | null }>(
    `items?select=hours_played&user_id=eq.${userId}&category=eq.game&steam_app_id=eq.${appId}`,
  )
  if (!rows.length) return undefined // fora da colecao
  const max = Math.max(...rows.map((r) => Number(r.hours_played ?? 0)))
  return Math.round(max * 100) / 100
}

type Game = {
  app_id: number; status: string; checked_at: string | null; next_check_at: string
  failures: number; owned: boolean | null; lock_until: string | null; last_error: string | null
}
const GAME_COLS = 'app_id,status,checked_at,next_check_at,failures,owned,lock_until,last_error'
const game = async (userId: string, appId: number) =>
  (await select<Game>(`steam_user_games?select=${GAME_COLS}&user_id=eq.${userId}&app_id=eq.${appId}`))[0] ?? null

const claim = async (userId: string, appIds: number[]) =>
  appIds.length
    ? ((await rpc('steam_claim_games', { p_user: userId, p_app_ids: appIds, p_seconds: LIMITS.lockSeconds })) as number[] ?? [])
    : []
const release = async (userId: string, appIds: number[]) => {
  if (appIds.length) await rpc('steam_release_games', { p_user: userId, p_app_ids: appIds })
}
const progress = async (userId: string) => await rpc('steam_import_progress', { p_user: userId })

/** Biblioteca a reler: com mais de um dia, ou de uma hora na atualizacao manual. */
const libraryStale = (account: Link, refresh: boolean) =>
  !account.library_at ||
  Date.now() - Date.parse(account.library_at) > (refresh ? 1 : LIMITS.libraryMaxAgeHours) * 3_600_000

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
    const started = Date.now()
    const counts: Record<string, number> = {}
    const add = (k: string) => (counts[k] = (counts[k] ?? 0) + 1)
    let stopped: string | null = null

    // 1. Bibliotecas Steam com mais de um dia (atividade fora da colecao e
    //    jogos novos), uma chamada por conta.
    const libraries = await rpc('steam_library_due', { p_limit: LIMITS.cronLibraries }) as
      { user_id: string; steam_id: string }[] | null
    for (const l of libraries ?? []) {
      const out = await refreshLibrary(deps, l.user_id, l.steam_id)
      add(`library_${out.result}`)
      if (out.result === 'paused' || (out.result === 'limited' && out.reason === 'global')) {
        stopped = out.result === 'paused' ? 'paused' : 'global'
        break
      }
    }
    // 2. Colecoes Vyllo -> por importar (so SQL).
    if (!stopped) await rpc('steam_enqueue_consented', { p_limit: 1000 })

    // 3. Jogos com necessidade real.
    const due = stopped ? [] : (await rpc('steam_due_games', { p_limit: limit, p_per_user: LIMITS.cronPerUser }) as
      { user_id: string; steam_id: string; app_id: number; hours: number | null; reason: string }[] | null) ?? []
    for (const g of due) {
      if (Date.now() - started > 100_000) break // dentro do limite da funcao
      const [mine] = await claim(g.user_id, [g.app_id])
      if (mine !== g.app_id) {
        add('busy')
        continue
      }
      const state = await game(g.user_id, g.app_id)
      const out = await syncGame(deps, {
        userId: g.user_id, steamId: g.steam_id, appId: g.app_id,
        lang: 'english', hours: g.hours, failures: state?.failures ?? 0,
      })
      if (out.result !== 'saved') await release(g.user_id, [g.app_id])
      add(out.result === 'saved' ? `${g.reason}_${out.status}` : out.result)
      if (out.result === 'paused' || (out.result === 'limited' && out.reason === 'global')) {
        stopped = out.result === 'paused' ? 'paused' : 'global'
        break
      }
    }
    return json({ due: due.length, libraries: libraries?.length ?? 0, stopped, ...counts })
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
      progress: account ? await progress(userId) : null,
    })
  }
  if (!account) return json({ error: 'not_verified' }, 403)

  if (body.action === 'progress') return json({ progress: await progress(userId) })

  if (body.action === 'consent') {
    const version = Number(body.version)
    if (body.consent === true && !(Number.isInteger(version) && version > 0)) {
      return json({ error: 'version' }, 400)
    }
    await rpc('steam_set_consent', { p_user: userId, p_consent: body.consent === true, p_version: version || null })
    return json({ ok: true })
  }

  if (body.action === 'import_pause') {
    await rpc('steam_set_import_paused', { p_user: userId, p_paused: body.paused !== false })
    return json({ ok: true, progress: await progress(userId) })
  }

  if (body.action === 'import') {
    if (!KEY) return json({ error: 'not_configured' }, 503)
    // refresh: a atualizacao manual (biblioteca com mais de 1 h e jogos com
    // atividade desde a ultima vez); sem ele, so o que falta importar.
    const refresh = body.refresh === true
    // Pedir para importar e retomar.
    await rpc('steam_set_import_paused', { p_user: userId, p_paused: false })
    await rpc('steam_enqueue_library', { p_user: userId })
    let library: string | null = null
    if (libraryStale(account, refresh)) {
      const out = await refreshLibrary(deps, userId, account.steam_id)
      library = out.result === 'error' ? `error:${out.code}` : out.result
      if (out.result === 'paused' || out.result === 'limited') {
        const reason = out.result === 'paused' ? 'paused' : out.reason
        return json({ stopped: reason, retry_at: await retryAt(userId, reason), library, progress: await progress(userId) }, 429)
      }
    }
    type Candidate = { app_id: number; failures: number; reason: string }
    const candidates = await rpc('steam_import_candidates', {
      p_user: userId, p_limit: LIMITS.importBatch * 2, p_refresh: refresh,
    }) as Candidate[] ?? []
    const mine = new Set(await claim(userId, candidates.map((g) => g.app_id)))
    const batch = candidates.filter((g) => mine.has(g.app_id)).slice(0, LIMITS.importBatch)
    await release(userId, [...mine].filter((id) => !batch.some((g) => g.app_id === id)))
    const counts: Record<string, number> = {}
    let stop: string | null = null
    const started = Date.now()
    for (let i = 0; i < batch.length; i++) {
      const g = batch[i]
      // Steam lenta: devolve o que ja fez (a app pede de novo), longe do
      // limite de tempo da funcao.
      if (Date.now() - started > LIMITS.importBudgetMs) {
        stop = 'time'
        await release(userId, batch.slice(i).map((x) => x.app_id))
        break
      }
      const out = await syncGame(deps, {
        userId, steamId: account.steam_id, appId: g.app_id, lang,
        hours: (await collectionHours(userId, g.app_id)) ?? null, failures: g.failures,
      })
      const key = out.result === 'saved' ? out.status : out.result
      counts[key] = (counts[key] ?? 0) + 1
      if (out.result !== 'saved') {
        stop = out.result === 'limited' ? out.reason : 'paused'
        await release(userId, batch.slice(i).map((x) => x.app_id))
        break
      }
    }
    // O que falta (o mesmo criterio, ate 100): a app repete enquanto > 0.
    const left = await rpc('steam_import_candidates', { p_user: userId, p_limit: 100, p_refresh: refresh }) as Candidate[] ?? []
    return json({
      ...counts, library, stopped: stop, retry_at: await retryAt(userId, stop),
      busy: candidates.length - mine.size,
      remaining: left.length, progress: await progress(userId),
    })
  }

  if (body.action === 'sync_game') {
    const appId = typeof body.appid === 'string' ? Number(body.appid) : body.appid
    if (!isAppId(appId)) return json({ error: 'appid' }, 400)
    // So jogos da propria colecao ou da propria biblioteca Steam.
    const hours = await collectionHours(userId, appId)
    let state = await game(userId, appId)
    if (hours === undefined && state?.owned !== true) return json({ error: 'not_in_library' }, 404)
    if (!state) {
      await rpc('steam_enqueue_library', { p_user: userId })
      state = await game(userId, appId)
      if (!state) return json({ error: 'not_in_library' }, 404)
    }
    const fresh = state.checked_at &&
      Date.now() - Date.parse(state.checked_at) < LIMITS.gameCooldownMinutes * 60_000
    if (fresh) {
      // Sem chamar o jogador: so os textos na lingua pedida, se faltarem.
      if (KEY) await ensureCatalog(deps, appId, lang)
      return json({ result: 'cached', status: state.status, checked_at: state.checked_at })
    }
    if (state.status === 'error' && Date.parse(state.next_check_at) > Date.now()) {
      // Recuo depois de falhas: nao insistir com a Steam.
      return json({ result: 'backoff', status: state.status, retry_at: state.next_check_at, error: state.last_error })
    }
    if (!KEY) return json({ error: 'not_configured' }, 503)
    const [mine] = await claim(userId, [appId])
    if (mine !== appId) return json({ result: 'in_progress', status: state.status }, 202)
    const out = await syncGame(deps, {
      userId, steamId: account.steam_id, appId, lang, hours: hours ?? null, failures: state.failures,
    })
    if (out.result !== 'saved') await release(userId, [appId])
    return json(out, out.result === 'limited' || out.result === 'paused' ? 429 : 200)
  }

  return json({ error: 'action' }, 400)
})
