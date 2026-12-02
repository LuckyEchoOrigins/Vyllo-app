// Sincronizacao das conquistas Steam de um jogo, para a conta verificada.
// Logica pura: a Steam e a base de dados chegam por [SyncDeps], para os
// testes (node --test) correrem sem rede. As Edge Functions so ligam isto.
//
// Ordem por jogo:
//   1. catalogo partilhado (esquema em ingles; a lingua pedida, se faltar;
//      percentagens globais), so quando esta velho;
//   2. jogo sem conquistas: fica "none", sem chamar o jogador;
//   3. GetPlayerAchievements da conta verificada (com os limites do
//      utilizador e o orcamento global);
//   4. gravar (idempotente) e marcar a proxima verificacao.

export const LIMITS = {
  // Por utilizador: chamadas ao jogador e a biblioteca (o catalogo e
  // partilhado e so conta no orcamento global). Uma biblioteca de 1000 jogos
  // jogados importa-se em ~9 h de app aberta ou em 1 dia de segundo plano.
  userPerHour: 120,
  userPerDay: 1000,
  // Global por dia para esta funcionalidade: metade das 100 000 da chave,
  // para nunca apertar as horas (steam-cron) nem a pesquisa.
  globalPerDay: 50_000,
  // O mesmo jogo, a pedido, no maximo de 15 em 15 min (senao, a cache).
  gameCooldownMinutes: 15,
  // Importacao a pedido: jogos por pedido (a app pede de novo para o resto),
  // e o tempo maximo de um pedido (a funcao tem 150 s).
  importBatch: 15,
  importBudgetMs: 60_000,
  schemaMaxAgeDays: 7,
  percentMaxAgeHours: 24,
  // Revisoes sem atividade.
  periodicDays: 30,
  noneRecheckDays: 30,
  privateRecheckDays: 1,
  // Recuo apos erro: 15 min x 2^falhas, ate 24 h.
  backoffBaseMinutes: 15,
  backoffMaxHours: 24,
  // 429 da Steam: pausa global.
  pauseMinutes: 15,
  // Reserva de um jogo durante a sincronizacao (expira sozinha).
  lockSeconds: 120,
  // Segundo plano: jogos por conta em cada corrida, contas cuja biblioteca
  // Steam e relida em cada corrida, e a idade maxima dessa leitura.
  cronPerUser: 25,
  cronLibraries: 20,
  libraryMaxAgeHours: 24,
} as const

/** Lingua da app -> lingua da Steam (parametro l). */
export const STEAM_LANG: Record<string, string> = {
  en: 'english',
  pt: 'portuguese',
  pt_BR: 'brazilian',
  'pt-BR': 'brazilian',
  es: 'spanish',
}
export const steamLang = (appLang: string | null | undefined) =>
  STEAM_LANG[appLang ?? ''] ?? 'english'

export const isAppId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 2 ** 31

export type SchemaEntry = {
  api_name: string
  hidden: boolean
  icon: string | null
  icon_gray: string | null
  name: string | null
  description: string | null
}

/** GetSchemaForGame -> nome do jogo e conquistas (sem inventar campos). */
export function parseSchema(json: unknown): { name: string; achievements: SchemaEntry[] } {
  const game = (json as { game?: Record<string, unknown> })?.game ?? {}
  const list = ((game.availableGameStats as { achievements?: unknown[] } | undefined)?.achievements ?? [])
  const achievements: SchemaEntry[] = []
  for (const raw of list) {
    const a = raw as Record<string, unknown>
    const apiName = typeof a.name === 'string' ? a.name.trim() : ''
    if (!apiName || apiName.length > 200) continue
    const text = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v : null)
    achievements.push({
      api_name: apiName,
      hidden: a.hidden === 1 || a.hidden === '1' || a.hidden === true,
      icon: text(a.icon),
      icon_gray: text(a.icongray),
      name: text(a.displayName),
      description: text(a.description),
    })
  }
  return { name: typeof game.gameName === 'string' ? game.gameName : '', achievements }
}

/** GetGlobalAchievementPercentagesForApp -> {api_name: percentagem}. */
export function parsePercentages(json: unknown): Record<string, number> {
  const list = (json as { achievementpercentages?: { achievements?: unknown[] } })
    ?.achievementpercentages?.achievements ?? []
  const out: Record<string, number> = {}
  for (const raw of list) {
    const a = raw as { name?: unknown; percent?: unknown }
    const pct = typeof a.percent === 'number' ? a.percent : parseFloat(String(a.percent))
    if (typeof a.name === 'string' && Number.isFinite(pct)) {
      out[a.name] = Math.min(100, Math.max(0, Math.round(pct * 100) / 100))
    }
  }
  return out
}

export type PlayerResult =
  // locked: as que a Steam listou com achieved = 0 (evidencia de reposicao).
  | { status: 'ok'; unlocked: { api_name: string; unlocktime: number }[]; locked: string[] }
  | { status: 'private' }
  | { status: 'none' }
  | { status: 'error'; rateLimited: boolean; keyRejected: boolean }

/** Codigo curto de um erro (sem dados pessoais) para last_error. */
export function errorCode(status: number, p?: { rateLimited?: boolean; keyRejected?: boolean }): string {
  if (p?.rateLimited || status === 429) return 'rate_limited'
  if (p?.keyRejected) return 'key_rejected'
  if (status === 599) return 'timeout'
  if (status >= 500) return `http_${status}`
  if (status >= 400) return `http_${status}`
  return 'bad_response'
}

/** GetPlayerAchievements (HTTP [status] + corpo) -> resultado. */
export function parsePlayer(status: number, json: unknown): PlayerResult {
  if (status === 429) return { status: 'error', rateLimited: true, keyRejected: false }
  if (status === 401) return { status: 'error', rateLimited: false, keyRejected: true }
  const stats = (json as { playerstats?: Record<string, unknown> })?.playerstats
  const error = typeof stats?.error === 'string' ? stats.error.toLowerCase() : ''
  // A Steam responde 403 com o corpo de erro a perfis privados.
  if (error.includes('not public') || error.includes('private')) return { status: 'private' }
  if (error.includes('no stats') || error.includes('no achievements')) return { status: 'none' }
  if (status === 403 && !stats) return { status: 'error', rateLimited: false, keyRejected: true }
  if (status >= 400 || error || stats?.success === false || !stats) {
    return { status: 'error', rateLimited: false, keyRejected: false }
  }
  // Jogo sem conquistas: a Steam devolve playerstats sem a lista.
  if (!('achievements' in stats)) return { status: 'none' }
  if (!Array.isArray(stats.achievements)) return { status: 'error', rateLimited: false, keyRejected: false }
  const unlocked: { api_name: string; unlocktime: number }[] = []
  const locked: string[] = []
  for (const raw of stats.achievements as unknown[]) {
    const a = raw as { apiname?: unknown; achieved?: unknown; unlocktime?: unknown }
    if (typeof a.apiname !== 'string' || a.apiname === '') continue
    if (a.achieved === 1 || a.achieved === '1') {
      const t = Number(a.unlocktime)
      // 0 (ou invalido) = data desconhecida; nunca "agora".
      unlocked.push({ api_name: a.apiname, unlocktime: Number.isFinite(t) && t > 0 ? Math.floor(t) : 0 })
    } else if (a.achieved === 0 || a.achieved === '0') {
      locked.push(a.apiname)
    }
  }
  return { status: 'ok', unlocked, locked }
}

export type OwnedResult =
  | { status: 'ok'; games: { app_id: number; minutes: number; name?: string }[] }
  | { status: 'private' }
  | { status: 'error'; code: string }

/** GetOwnedGames -> jogos e minutos. Sem "games" = detalhes de jogo privados. */
export function parseOwnedGames(status: number, json: unknown): OwnedResult {
  if (status !== 200) return { status: 'error', code: errorCode(status, { keyRejected: status === 401 || status === 403 }) }
  const response = (json as { response?: Record<string, unknown> })?.response
  if (!response || typeof response !== 'object') return { status: 'error', code: 'bad_response' }
  // A Steam responde {} (sem game_count) quando os detalhes de jogo sao privados.
  if (!('games' in response) && !('game_count' in response)) return { status: 'private' }
  const games: { app_id: number; minutes: number; name?: string }[] = []
  for (const raw of (response.games as unknown[] | undefined) ?? []) {
    const g = raw as { appid?: unknown; playtime_forever?: unknown; name?: unknown }
    const id = Number(g.appid)
    if (!isAppId(id)) continue
    const minutes = Number(g.playtime_forever)
    // O nome da loja (include_appinfo): o do esquema de conquistas pode ser
    // um nome de codigo ("Kraken"), de outra edicao ou vazio.
    const name = typeof g.name === 'string' ? g.name.trim().slice(0, 200) : ''
    games.push({
      app_id: id,
      minutes: Number.isFinite(minutes) && minutes > 0 ? Math.floor(minutes) : 0,
      ...(name ? { name } : {}),
    })
  }
  return { status: 'ok', games }
}

export function nextCheck(status: string, failures: number, now: Date): Date {
  const hours = (h: number) => new Date(now.getTime() + h * 3_600_000)
  switch (status) {
    case 'ok':
      return hours(LIMITS.periodicDays * 24)
    case 'none':
      return hours(LIMITS.noneRecheckDays * 24)
    case 'private':
      return hours(LIMITS.privateRecheckDays * 24)
    default: {
      const minutes = Math.min(
        LIMITS.backoffBaseMinutes * 2 ** Math.max(0, failures),
        LIMITS.backoffMaxHours * 60,
      )
      return new Date(now.getTime() + minutes * 60_000)
    }
  }
}

export type AppRow = {
  status: 'ok' | 'none' | 'unavailable'
  schema_at: Record<string, string>
  percent_at: string | null
} | null

export type SteamCall = (
  method: 'schema' | 'player' | 'percentages' | 'owned',
  params: Record<string, string | number>,
) => Promise<{ status: number; json: unknown }>

export type SyncDeps = {
  steam: SteamCall
  rpc: (fn: string, args: Record<string, unknown>) => Promise<unknown>
  app: (appId: number) => Promise<AppRow>
  now: () => Date
  log?: (event: string, detail: Record<string, unknown>) => void
}

export type SyncInput = {
  userId: string
  steamId: string
  appId: number
  lang: string
  hours: number | null
  failures: number
}

export type SyncOutcome =
  | { result: 'saved'; status: string; unlocked?: number; total?: number; new?: number }
  | { result: 'limited'; reason: string }
  | { result: 'paused' }

const older = (iso: string | null | undefined, ms: number, now: Date) =>
  !iso || now.getTime() - Date.parse(iso) > ms

/** Reserva [calls] chamadas; null se pode, ou a razao. */
async function take(deps: SyncDeps, user: string | null, calls: number): Promise<string | null> {
  const r = await deps.rpc('steam_take_calls', {
    p_user: user,
    p_calls: calls,
    p_user_hour: LIMITS.userPerHour,
    p_user_day: LIMITS.userPerDay,
    p_global_day: LIMITS.globalPerDay,
  })
  return typeof r === 'string' ? r : null
}

async function pause(deps: SyncDeps) {
  const until = new Date(deps.now().getTime() + LIMITS.pauseMinutes * 60_000)
  await deps.rpc('steam_pause', { p_until: until.toISOString() })
}

/**
 * Garante o catalogo do jogo (partilhado). 'unavailable' = a Steam nao
 * respondeu ao esquema em ingles e nao ha catalogo guardado (falha
 * temporaria: nunca se conclui "sem conquistas" por isso).
 */
export async function ensureCatalog(
  deps: SyncDeps, appId: number, lang: string,
): Promise<AppRow | 'limited' | 'paused' | { unavailable: string }> {
  const now = deps.now()
  let app = await deps.app(appId)
  const langs = lang === 'english' ? ['english'] : ['english', lang]
  for (const l of langs) {
    const fresh = app && !older(app.schema_at?.[l], LIMITS.schemaMaxAgeDays * 86_400_000, now)
    // Sem conquistas em ingles: nao vale a pena pedir outra lingua.
    if (fresh || (l !== 'english' && app?.status === 'none')) continue
    const why = await take(deps, null, 1)
    if (why) return why === 'paused' ? 'paused' : 'limited'
    const r = await deps.steam('schema', { appid: appId, l })
    if (r.status === 429) {
      await pause(deps)
      return 'paused'
    }
    if (r.status === 400 || r.status === 404) {
      // A Steam diz que a app nao tem estatisticas (ou nao existe): ausencia
      // comprovada, revista mais tarde (schemaMaxAgeDays).
      if (l === 'english') {
        await deps.rpc('steam_save_schema', { p_app_id: appId, p_lang: 'english', p_name: '', p_achievements: [] })
      }
      deps.log?.('schema_absent', { appId, status: r.status })
      app = await deps.app(appId)
      continue
    }
    if (r.status !== 200 || !r.json || typeof r.json !== 'object') {
      // 5xx, tempo esgotado, 401/403 (chave), corpo estranho: indisponivel.
      // O catalogo guardado (se houver) continua a valer.
      deps.log?.('schema_unavailable', { appId, status: r.status })
      if (l === 'english' && !app) return { unavailable: errorCode(r.status, { keyRejected: r.status === 401 || r.status === 403 }) }
      continue
    }
    const schema = parseSchema(r.json)
    await deps.rpc('steam_save_schema', {
      p_app_id: appId,
      p_lang: l,
      p_name: schema.name,
      p_achievements: schema.achievements,
    })
    app = await deps.app(appId)
  }
  if (app?.status === 'ok' && older(app.percent_at, LIMITS.percentMaxAgeHours * 3_600_000, now)) {
    const why = await take(deps, null, 1)
    if (!why) {
      const r = await deps.steam('percentages', { gameid: appId })
      if (r.status === 429) await pause(deps)
      else if (r.status < 400) {
        await deps.rpc('steam_save_percentages', { p_app_id: appId, p_percent: parsePercentages(r.json) })
        app = await deps.app(appId)
      }
    }
  }
  return app
}

/** Sincroniza as conquistas de um jogo para a conta verificada. */
export async function syncGame(deps: SyncDeps, input: SyncInput): Promise<SyncOutcome> {
  const app = await ensureCatalog(deps, input.appId, input.lang)
  if (app === 'paused') return { result: 'paused' }
  if (app === 'limited') return { result: 'limited', reason: 'global' }

  const save = async (
    status: string, unlocked: unknown[] | null, failures: number,
    extra: { locked?: string[]; error?: string } = {},
  ) => {
    const saved = await deps.rpc('steam_save_player', {
      p_user: input.userId,
      p_steam_id: input.steamId,
      p_app_id: input.appId,
      p_status: status,
      p_unlocked: unlocked,
      p_hours: input.hours,
      p_next_check: nextCheck(status, failures, deps.now()).toISOString(),
      p_locked: extra.locked ?? null,
      p_error: extra.error ?? null,
    }) as { unlocked?: number; total?: number; new?: number; relocked?: number } | null
    return { result: 'saved' as const, status, ...(saved ?? {}) }
  }

  // Steam sem resposta e sem catalogo guardado: erro com recuo, nunca "sem
  // conquistas".
  if (app && 'unavailable' in app) return await save('error', null, input.failures + 1, { error: app.unavailable })
  if (!app || app.status !== 'ok') return await save('none', null, 0)

  const why = await take(deps, input.userId, 1)
  if (why === 'paused') return { result: 'paused' }
  if (why) return { result: 'limited', reason: why }

  const r = await deps.steam('player', { appid: input.appId, steamid: input.steamId })
  const player = parsePlayer(r.status, r.json)
  if (player.status === 'error') {
    if (player.rateLimited) await pause(deps)
    deps.log?.('player_error', {
      appId: input.appId,
      status: r.status,
      rateLimited: player.rateLimited,
      keyRejected: player.keyRejected,
    })
    return await save('error', null, input.failures + 1, { error: errorCode(r.status, player) })
  }
  if (player.status !== 'ok') return await save(player.status, null, 0)
  return await save('ok', player.unlocked, 0, { locked: player.locked })
}

export type LibraryOutcome =
  | { result: 'saved'; games: number; added: number; updated: number; gone: number; dropped: number }
  | { result: 'private' }
  | { result: 'error'; code: string }
  | { result: 'limited'; reason: string }
  | { result: 'paused' }

/**
 * Le a biblioteca Steam da conta verificada (GetOwnedGames, 1 chamada) e
 * grava-a: os jogos jogados ficam por importar. Privada ou com erro: nada
 * muda (os dados guardados ficam).
 */
export async function refreshLibrary(deps: SyncDeps, userId: string, steamId: string): Promise<LibraryOutcome> {
  const why = await take(deps, userId, 1)
  if (why === 'paused') return { result: 'paused' }
  if (why) return { result: 'limited', reason: why }
  const r = await deps.steam('owned', { steamid: steamId })
  if (r.status === 429) {
    await pause(deps)
    return { result: 'paused' }
  }
  const owned = parseOwnedGames(r.status, r.json)
  if (owned.status === 'private') return { result: 'private' }
  if (owned.status === 'error') {
    deps.log?.('library_error', { status: r.status, code: owned.code })
    return { result: 'error', code: owned.code }
  }
  const saved = await deps.rpc('steam_save_library', {
    p_user: userId,
    p_games: owned.games.map(({ app_id, minutes }) => ({ app_id, minutes })),
  }) as { games: number; added: number; updated: number; gone: number; dropped: number }
  // Nomes da loja dos jogos jogados (os que se importam): mais fiaveis que os
  // do esquema de conquistas.
  const names = owned.games.filter((g) => g.name && g.minutes > 0).map(({ app_id, name }) => ({ app_id, name }))
  if (names.length) await deps.rpc('steam_save_app_names', { p_names: names })
  return { result: 'saved', ...saved }
}
