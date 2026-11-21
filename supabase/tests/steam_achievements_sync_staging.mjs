// Fase 2B no STAGING real: Postgres, PostgREST, Auth, Edge Functions, pg_cron
// e pg_net reais. Recusa correr em producao. As chaves leem-se de ficheiros
// fora do repositorio e nunca sao impressas. Sem STEAM_API_KEY no staging, a
// Steam real nao e chamada: as respostas da Steam testam-se em PGlite/Node.
//
//   node supabase/tests/steam_achievements_sync_staging.mjs <ref> <keys.json> <pasta ligada ao staging> <secrets.env>

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'

const PRODUCTION = 'awlluazqkdvfpqzbwyfe'
const [ref, keysPath, workdir, secretsPath] = process.argv.slice(2)
if (!ref || ref === PRODUCTION) throw new Error('recusado: nunca em producao')
const linked = readFileSync(`${workdir}/supabase/.temp/project-ref`, 'utf8').trim()
if (linked !== ref) throw new Error(`a pasta esta ligada a ${linked}, nao a ${ref}`)

const keys = JSON.parse(readFileSync(keysPath, 'utf8'))
const anon = keys.find((k) => k.name === 'anon').api_key
const service = keys.find((k) => k.name === 'service_role').api_key
const cronSecret = /STEAM_ACH_CRON_SECRET=(\S+)/.exec(readFileSync(secretsPath, 'utf8'))[1]
const base = `https://${ref}.supabase.co`
const win = process.platform === 'win32'
const cli = win ? 'supabase.cmd' : 'supabase'

let passed = 0
const failed = []
const ok = (cond, name, detail = '') => {
  if (cond) {
    passed++
    console.log(`  ok   ${name}`)
  } else {
    failed.push(name)
    console.log(`  FAIL ${name} ${detail}`)
  }
}
const parse = (out) => {
  const start = out.indexOf('[')
  return start < 0 ? [] : JSON.parse(out.slice(start, out.lastIndexOf(']') + 1))
}
const args = (file) => ['db', 'query', '--linked', '--workdir', `"${workdir}"`, '-o', 'json', '-f', `"${file}"`]

/** SQL como postgres pela Management API. */
function sql(query, tag = 'q') {
  const file = `${workdir}/.query-${tag}.sql`
  writeFileSync(file, query)
  return parse(execFileSync(cli, args(file), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: win }))
}
/** RPC como o servico (o caminho das Edge Functions): pedidos em paralelo
 *  usam ligacoes diferentes ao Postgres. */
async function svcRpc(name, body) {
  const r = await fetch(`${base}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { apikey: service, Authorization: `Bearer ${service}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: r.status, json: await r.json().catch(() => null) }
}

async function http(path, { method = 'GET', token, body, headers = {} } = {}) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      apikey: anon,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* nao JSON */ }
  return { status: r.status, json }
}
const fn = (name, token, body, headers) => http(`/functions/v1/${name}`, { method: 'POST', token, body, headers })

async function user(tag) {
  const email = `vyllo-staging-ach2b-${tag}-${randomBytes(4).toString('hex')}@example.com`
  const password = randomBytes(18).toString('base64url')
  const created = await fetch(`${base}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: service, Authorization: `Bearer ${service}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, email_confirm: true }),
  }).then((r) => r.json())
  const token = await fetch(`${base}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: anon, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  }).then((r) => r.json())
  if (!created.id || !token.access_token) throw new Error('Auth: conta de teste nao criada')
  return { id: created.id, token: token.access_token }
}
const removeUser = (id) => fetch(`${base}/auth/v1/admin/users/${id}`, {
  method: 'DELETE', headers: { apikey: service, Authorization: `Bearer ${service}` },
})

// SteamIDs de teste (formato valido, nao sao contas reais conhecidas).
const SA = '76561190000000101'
const SB = '76561190000000102'
const GAME = 504230
const OWNED = 620

console.log(`Fase 2B no staging ${ref}`)
const A = await user('a') // Premium com consentimento
const B = await user('b') // Free, sem SteamID nenhum (app publicada)
try {
  // ── 1. Esquema, permissoes ──────────────────────────────────────────────────
  const fns = ['steam_claim_games(uuid,integer[],integer)', 'steam_release_games(uuid,integer[])',
    'steam_save_library(uuid,jsonb)', 'steam_set_import_paused(uuid,boolean)', 'steam_import_progress(uuid)',
    'steam_library_due(integer)', 'steam_enqueue_consented(integer)', 'steam_due_games(integer,integer)',
    'steam_save_player(uuid,text,integer,text,jsonb,numeric,timestamp with time zone,jsonb,text)']
  const priv = sql(`select f, has_function_privilege('anon', f, 'execute') a, has_function_privilege('authenticated', f, 'execute') u,
                           has_function_privilege('service_role', f, 'execute') s
                      from unnest(array[${fns.map((f) => `'public.${f}'`).join(',')}]) f`)
  ok(priv.length === fns.length && priv.every((r) => !r.a && !r.u && r.s), 'funcoes novas: so o servico executa', JSON.stringify(priv.filter((r) => r.a || r.u || !r.s)))
  const rls = sql(`select count(*)::int n from pg_class where relnamespace = 'public'::regnamespace and relrowsecurity
                     and relname in ('steam_apps','steam_achievements','steam_links','steam_user_games','steam_user_achievements','steam_api_budget','steam_rate_limits')`)
  ok(rls[0]?.n === 7, 'RLS continua ligada nas 7 tabelas')
  const read = sql(`select has_function_privilege('authenticated', 'public.steam_game_achievements(integer,text)', 'execute') u,
                           has_function_privilege('anon', 'public.steam_game_achievements(integer,text)', 'execute') a`)[0]
  ok(read.u === true && read.a === false, 'leitura: authenticated sim, anon nao')
  const viaRest = await http('/rest/v1/rpc/steam_claim_games', { method: 'POST', token: A.token, body: { p_user: A.id, p_app_ids: [GAME], p_seconds: 60 } })
  ok(viaRest.status >= 400, 'cliente nao chama steam_claim_games pelo PostgREST', `(${viaRest.status})`)

  // ── 2. Preparar: A ligada (como depois do OpenID), Premium, colecao ─────────
  sql(`select steam_link_verified('${A.id}', '${SA}');
       select steam_set_consent('${A.id}', true, 1);
       insert into public.profiles (id) values ('${A.id}') on conflict (id) do nothing;
       update public.profiles set is_premium = true where id = '${A.id}';
       insert into public.items (user_id, title, category, hours_played, steam_app_id, game_platform)
       values ('${A.id}', 'Celeste (teste)', 'game', 12.3, ${GAME}, 'steam');
       select steam_save_schema(${GAME}, 'english', 'Celeste', '[{"api_name":"T_CH1","name":"One"},{"api_name":"T_CH2","name":"Two"}]'::jsonb);`)
  const lib = sql(`select steam_save_library('${A.id}', '[{"app_id":${GAME},"minutes":740},{"app_id":${OWNED},"minutes":90},{"app_id":730,"minutes":0}]'::jsonb) r`)[0].r
  const libRows = sql(`select app_id, owned, playtime_minutes from steam_user_games where user_id = '${A.id}' order by app_id`)
  ok(lib.games === 3 && lib.added === 2 && libRows.map((r) => r.app_id).join() === `${OWNED},${GAME}`,
    'biblioteca Steam: os jogados entram (com minutos), o nunca jogado nao', JSON.stringify({ lib, libRows }))
  sql(`select steam_enqueue_library('${A.id}')`)

  // ── 3. Concorrencia real (duas ligacoes ao Postgres ao mesmo tempo) ─────────
  const claim = () => svcRpc('steam_claim_games', { p_user: A.id, p_app_ids: [GAME], p_seconds: 60 })
  const [c1, c2] = await Promise.all([claim(), claim()])
  const winners = [c1.json, c2.json].filter((r) => Array.isArray(r) && r.includes(GAME)).length
  ok(c1.status === 200 && c2.status === 200 && winners === 1, 'reserva: dois pedidos simultaneos, so um fica com o jogo', JSON.stringify([c1, c2]))

  const save = () => svcRpc('steam_save_player', {
    p_user: A.id, p_steam_id: SA, p_app_id: GAME, p_status: 'ok',
    p_unlocked: [{ api_name: 'T_CH1', unlocktime: 1600000000 }, { api_name: 'T_CH2', unlocktime: 0 }],
    p_hours: 12.3, p_next_check: new Date(Date.now() + 30 * 86400000).toISOString(), p_locked: [], p_error: null,
  })
  const [s1, s2] = await Promise.all([save(), save()])
  const ach = sql(`select count(*)::int n, count(distinct api_name)::int d, count(unlocked_at)::int dated
                     from steam_user_achievements where user_id = '${A.id}'`)[0]
  ok(ach.n === 2 && ach.d === 2 && ach.dated === 1, 'gravacoes simultaneas do mesmo jogo: sem duplicados, data desconhecida = null', JSON.stringify(ach))
  ok([s1.json?.new, s2.json?.new].sort().join() === '0,2', 'uma gravacao cria, a outra so confirma', JSON.stringify([s1, s2]))
  const g = sql(`select status, lock_until, last_ok_at is not null ok, minutes_seen from steam_user_games where user_id = '${A.id}' and app_id = ${GAME}`)[0]
  ok(g.status === 'ok' && g.lock_until === null && g.ok && g.minutes_seen === 740, 'a gravacao liberta a reserva e regista a sincronizacao', JSON.stringify(g))

  // ── 4. HTTP: Free e Premium (sem chave Steam no staging) ────────────────────
  const st = await fn('steam-achievements', A.token, { action: 'status' })
  ok(st.status === 200 && st.json?.verified === true && st.json?.progress?.games === 2, 'status: verificada, com progresso', JSON.stringify(st.json?.progress))
  const imp = await fn('steam-achievements', A.token, { action: 'import', lang: 'pt' })
  ok(imp.status === 503 && imp.json?.error === 'not_configured', 'import sem chave: 503 not_configured, nada chamado', `(${imp.status})`)
  const pause = await fn('steam-achievements', A.token, { action: 'import_pause', paused: true })
  ok(pause.status === 200 && pause.json?.progress?.paused === true, 'interromper: progresso em pausa')
  const due1 = sql(`select count(*)::int n from steam_due_games(100, 25) where user_id = '${A.id}' and reason = 'import'`)[0].n
  ok(due1 === 0, 'em pausa: o segundo plano nao importa')
  await fn('steam-achievements', A.token, { action: 'import_pause', paused: false })
  const due2 = sql(`select app_id from steam_due_games(100, 25) where user_id = '${A.id}' and reason = 'import'`).map((r) => r.app_id)
  ok(due2.includes(OWNED), 'retomado: o jogo da biblioteca Steam volta a fila', JSON.stringify(due2))

  const cached = await fn('steam-achievements', A.token, { action: 'sync_game', appid: GAME, lang: 'pt' })
  ok(cached.status === 200 && cached.json?.result === 'cached', 'a pedido: visto ha menos de 15 min -> cache, sem Steam', JSON.stringify(cached.json))
  sql(`update steam_user_games set status = 'error', checked_at = now() - interval '1 hour',
              next_check_at = now() + interval '30 minutes', last_error = 'http_503' where user_id = '${A.id}' and app_id = ${GAME}`)
  const back = await fn('steam-achievements', A.token, { action: 'sync_game', appid: GAME })
  ok(back.status === 200 && back.json?.result === 'backoff' && back.json?.error === 'http_503', 'a pedido: recuo depois de erro, sem insistir', JSON.stringify(back.json))
  const owned = await fn('steam-achievements', A.token, { action: 'sync_game', appid: OWNED })
  ok(owned.status === 503, 'jogo so da biblioteca Steam aceite (sem chave: 503)', `(${owned.status})`)
  const notMine = await fn('steam-achievements', A.token, { action: 'sync_game', appid: 1145360 })
  ok(notMine.status === 404 && notMine.json?.error === 'not_in_library', 'jogo fora da colecao e da biblioteca: 404')
  const bad = await fn('steam-achievements', A.token, { action: 'sync_game', appid: 'x' })
  ok(bad.status === 400, 'appid invalido: 400')
  const free = await fn('steam-achievements', B.token, { action: 'import' })
  ok(free.status === 403 && free.json?.error === 'not_verified', 'sem conta verificada: 403')
  const spoof = await fn('steam-achievements', B.token, { action: 'sync_game', appid: GAME, steamid: SA })
  ok(spoof.status === 403, 'SteamID enviado pela app e ignorado (B continua nao verificada)')

  // ── 5. Segundo plano: HTTP e pg_cron + pg_net + Vault ───────────────────────
  const noSecret = await fn('steam-achievements', A.token, { action: 'cron' })
  ok(noSecret.status === 401, 'cron sem segredo: 401')
  const cron = await fn('steam-achievements', null, { action: 'cron' }, { 'x-cron-secret': cronSecret, Authorization: `Bearer ${anon}` })
  ok(cron.status === 503, 'cron com segredo, sem chave Steam: 503 (nada chamado)', `(${cron.status})`)
  const jobs = sql(`select jobname, schedule, active from cron.job where jobname like 'steam-achievements-%' order by 1`)
  ok(jobs.length === 2 && jobs.every((j) => j.active), 'pg_cron: sincronizacao (22,52) e limpeza diaria agendadas', JSON.stringify(jobs))
  const before = sql(`select coalesce(max(id), 0) m from net._http_response`)[0].m
  sql(`do $$ begin execute (select command from cron.job where jobname = 'steam-achievements-sync'); end $$;`)
  let resp = null
  for (let i = 0; i < 10 && !resp; i++) {
    await new Promise((r) => setTimeout(r, 3000))
    resp = sql(`select status_code, content::text c from net._http_response where id > ${before} order by id desc limit 1`)[0] ?? null
  }
  ok(resp?.status_code === 503 && /not_configured/.test(resp?.c ?? ''), 'a tarefa agendada chega a funcao (Vault + pg_net + segredo): 503 sem chave', JSON.stringify(resp))

  const libDue = sql(`select count(*)::int n from steam_library_due(50) where user_id = '${A.id}'`)[0].n
  ok(libDue === 0, 'biblioteca lida ha pouco: nao e relida')
  sql(`update public.profiles set is_premium = false where id = '${A.id}'`)
  const lost = sql(`select count(*)::int n from steam_due_games(100, 25) where user_id = '${A.id}'`)[0].n
  const kept = sql(`select count(*)::int n from steam_user_achievements where user_id = '${A.id}'`)[0].n
  ok(lost === 0 && kept === 2, 'perda do Premium: fora do segundo plano, conquistas ficam')
  sql(`update public.profiles set is_premium = true where id = '${A.id}'`)
  await fn('steam-achievements', A.token, { action: 'consent', consent: false })
  const noConsent = sql(`select count(*)::int n from steam_due_games(100, 25) where user_id = '${A.id}'`)[0].n
  ok(noConsent === 0, 'consentimento retirado: fora do segundo plano, conquistas ficam')

  // ── 6. Leitura pelo cliente ─────────────────────────────────────────────────
  const rows = await http(`/rest/v1/rpc/steam_game_achievements`, { method: 'POST', token: A.token, body: { p_app_id: GAME, p_lang: 'portuguese' } })
  const r1 = rows.json?.find?.((r) => r.api_name === 'T_CH1')
  ok(rows.status === 200 && r1?.source === 'steam_api' && r1?.synced_at && r1?.unlocked_at === '2020-09-13T12:26:40+00:00',
    'leitura: fonte, ultima confirmacao, data real', JSON.stringify(r1))
  const theirs = await http(`/rest/v1/steam_user_achievements?select=user_id`, { token: B.token })
  ok(theirs.status === 200 && theirs.json.length === 0, 'RLS: B nao ve as conquistas de A')

  // ── 7. Funcao "steam" antiga: app publicada sem SteamID no servidor ─────────
  const unbound = await fn('steam', B.token, { action: 'library', steamid: SB })
  ok(unbound.status !== 403, 'conta sem SteamID no servidor: pedido passa como antes (sem 403)', `(${unbound.status})`)
  sql(`insert into public.profiles (id, steam_id) values ('${B.id}', '${SB}') on conflict (id) do update set steam_id = excluded.steam_id`)
  const other = await fn('steam', B.token, { action: 'library', steamid: SA })
  ok(other.status === 403 && other.json?.error === 'steamid_not_owned', 'com SteamID no servidor, outro SteamID: 403')
  const search = await fn('steam', B.token, { action: 'search', q: 'Celeste' })
  ok(search.status === 200, 'pesquisa continua a funcionar')

  // ── 7b. Fase 2C: leituras da interface pelo PostgREST real ─────────────────
  const rest = (fnName, token, body) => http(`/rest/v1/rpc/${fnName}`, { method: 'POST', token, body })
  const sum = await rest('steam_achievement_summary', A.token, {})
  ok(sum.status === 200 && sum.json?.unlocked === 2 && sum.json?.total === 2 && sum.json?.games === 1,
    '2C resumo: so dados sincronizados (2/2, 1 jogo)', JSON.stringify(sum.json))
  const col = await rest('steam_achievement_collection', A.token, { p_lang: 'portuguese', p_sort: 'recent' })
  ok(col.status === 200 && col.json?.map((r) => r.api_name).join() === 'T_CH1,T_CH2' && Number(col.json[0].total_count) === 2,
    '2C colecao: com data primeiro, sem data depois; contagem total', JSON.stringify(col.json?.map((r) => [r.api_name, r.unlocked_at])))
  const lockedOnly = await rest('steam_achievement_collection', A.token, { p_lang: 'english', p_state: 'locked' })
  ok(lockedOnly.status === 200 && lockedOnly.json.length === 0, '2C filtro bloqueadas: nenhuma')
  const found = await rest('steam_achievement_collection', A.token, { p_lang: 'english', p_search: 'two', p_limit: 1 })
  ok(found.status === 200 && found.json?.[0]?.api_name === 'T_CH2' && Number(found.json[0].total_count) === 1, '2C pesquisa + pagina')
  const gameRow = await rest('steam_achievement_games', A.token, { p_app_id: GAME })
  ok(gameRow.status === 200 && gameRow.json?.[0]?.unlocked === 2 && gameRow.json?.[0]?.total === 2, '2C jogo: contagens ao vivo', JSON.stringify(gameRow.json))
  const anonSum = await rest('steam_achievement_summary', null, {})
  ok(anonSum.status === 401 || anonSum.status === 403, '2C anon nao le o resumo', `(${anonSum.status})`)
  const otherSum = await rest('steam_achievement_summary', B.token, {})
  ok(otherSum.status === 200 && otherSum.json?.unlocked === 0, '2C outra conta: nada de A')
  const cand = await rest('steam_import_candidates', A.token, { p_user: A.id, p_limit: 10, p_refresh: true })
  ok(cand.status >= 400, '2C candidatos: so o servico', `(${cand.status})`)
  const manual = await fn('steam-achievements', A.token, { action: 'import', refresh: true })
  ok(manual.status === 503, '2C atualizacao manual sem chave: 503, nada chamado', `(${manual.status})`)

  // ── 8. Catalogo vs dados pessoais na limpeza ────────────────────────────────
  sql(`select steam_unlink('${A.id}')`)
  const after = sql(`select (select count(*)::int from steam_user_games where user_id = '${A.id}') g,
                            (select count(*)::int from steam_user_achievements where user_id = '${A.id}') a,
                            (select count(*)::int from steam_achievements where app_id = ${GAME}) c`)[0]
  ok(after.g === 0 && after.a === 0 && after.c >= 2, 'desligar: dados pessoais saem, catalogo fica', JSON.stringify(after))
} finally {
  await removeUser(A.id)
  await removeUser(B.id)
  sql(`delete from steam_achievements where app_id = ${GAME} and api_name like 'T\\_%';
       delete from steam_apps a where app_id = ${GAME} and not exists (select 1 from steam_achievements x where x.app_id = a.app_id);`)
  const left = sql(`select (select count(*)::int from auth.users where email like 'vyllo-staging-ach2b-%') u,
                           (select count(*)::int from steam_links) l, (select count(*)::int from steam_user_games) g,
                           (select count(*)::int from steam_user_achievements) a, (select count(*)::int from steam_rate_limits) r`)[0]
  ok(left.u === 0 && left.l === 0 && left.g === 0 && left.a === 0 && left.r === 0, 'limpeza: nenhuma conta ou dado pessoal de teste fica', JSON.stringify(left))
}

console.log(`\n${passed} ok, ${failed.length} falharam`)
if (failed.length) process.exit(1)
