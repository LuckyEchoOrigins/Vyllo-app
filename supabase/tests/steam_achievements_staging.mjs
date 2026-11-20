// Fase 2A no STAGING real: permissoes da plataforma (PostgREST + Auth reais),
// Edge Functions por HTTP e a funcao antiga "steam" limitada. Recusa correr
// em producao. As chaves leem-se de um ficheiro fora do repositorio e nunca
// sao impressas.
//
//   node supabase/tests/steam_achievements_staging.mjs <ref> <keys.json> <pasta ligada ao staging> <secrets.env>
//
// keys.json: saida de `supabase projects api-keys --project-ref <ref> -o json`.
// secrets.env: STEAM_ACH_CRON_SECRET=... (o mesmo posto nos secrets do staging).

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

/** SQL como postgres pela Management API (a pasta ligada ao staging). */
function sql(query) {
  // O SQL vai num ficheiro (sem aspas na linha de comando); no Windows a CLI
  // do npm e um .cmd, que so corre pela shell.
  const file = `${workdir}/.query.sql`
  writeFileSync(file, query)
  const cli = process.platform === 'win32' ? 'supabase.cmd' : 'supabase'
  const out = execFileSync(cli, ['db', 'query', '--linked', '--workdir', `"${workdir}"`, '-o', 'json', '-f', `"${file}"`], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32',
  })
  const start = out.indexOf('[')
  return start < 0 ? [] : JSON.parse(out.slice(start, out.lastIndexOf(']') + 1))
}

async function http(path, { method = 'GET', token, body, headers = {}, redirect = 'follow' } = {}) {
  const r = await fetch(`${base}${path}`, {
    method,
    redirect,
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
  return { status: r.status, json, text, location: r.headers.get('location') }
}

async function user(tag) {
  const email = `vyllo-staging-ach-${tag}-${randomBytes(4).toString('hex')}@example.com`
  const password = randomBytes(18).toString('base64url')
  const created = await fetch(`${base}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: service, Authorization: `Bearer ${service}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, email_confirm: true }),
  }).then((r) => r.json())
  const token = await fetch(`${base}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: anon, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  }).then((r) => r.json())
  if (!created.id || !token.access_token) throw new Error('Auth: conta de teste nao criada')
  return { id: created.id, token: token.access_token }
}

console.log(`Fase 2A no staging ${ref}`)

// ── 1. Esquema, RLS, grants, indices e unicidade ─────────────────────────────
const tables = ['steam_apps', 'steam_achievements', 'steam_links', 'steam_user_games',
  'steam_user_achievements', 'steam_api_budget', 'steam_rate_limits']
const rls = sql(`select relname, relrowsecurity from pg_class where relnamespace = 'public'::regnamespace and relname in (${tables.map((t) => `'${t}'`).join(',')})`)
ok(rls.length === 7 && rls.every((r) => r.relrowsecurity === true), 'as 7 tabelas existem, todas com RLS')
const grants = sql(`select table_name, grantee, string_agg(privilege_type, ',' order by privilege_type) p
  from information_schema.role_table_grants where table_schema = 'public' and grantee in ('anon','authenticated')
  and table_name like 'steam_%' group by 1, 2 order by 1, 2`)
ok(grants.every((g) => g.grantee === 'authenticated' && g.p === 'SELECT'), 'anon sem nada; authenticated so SELECT', JSON.stringify(grants))
ok(!grants.some((g) => ['steam_api_budget', 'steam_rate_limits'].includes(g.table_name)), 'orcamento e limites sem acesso de clientes')
const fnAcl = sql(`select p.proname, has_function_privilege('authenticated', p.oid, 'execute') auth,
  has_function_privilege('anon', p.oid, 'execute') anon, has_function_privilege('service_role', p.oid, 'execute') svc
  from pg_proc p where p.pronamespace = 'public'::regnamespace and (p.proname like 'steam\\_%' or p.proname like 'achievement\\_%')`)
const readers = ['steam_game_achievements', 'achievement_legacy_marks', 'achievement_marks_json']
// steam_log_hours e anterior (horas; verifica o dono do item): fora desta fase.
const preexisting = ['steam_log_hours']
ok(fnAcl.filter((f) => !readers.includes(f.proname) && !preexisting.includes(f.proname)).every((f) => !f.auth && !f.anon && f.svc),
  'funcoes de escrita: so service_role', JSON.stringify(fnAcl.filter((f) => !readers.includes(f.proname) && !preexisting.includes(f.proname) && (f.auth || f.anon))))
ok(fnAcl.filter((f) => ['steam_game_achievements', 'achievement_legacy_marks'].includes(f.proname)).every((f) => f.auth),
  'funcoes de leitura: authenticated')
const idx = sql(`select indexname from pg_indexes where schemaname = 'public' and tablename like 'steam_%'`).map((r) => r.indexname)
ok(['steam_user_achievements_recent', 'steam_user_games_due', 'steam_links_steam_id_key'].every((i) => idx.includes(i)), 'indices e unicidade do SteamID', idx.join(','))
const definer = sql(`select proname, prosecdef, proconfig from pg_proc where pronamespace = 'public'::regnamespace and proname like 'steam\\_%' and prosecdef`)
ok(definer.every((d) => (d.proconfig ?? []).some((c) => String(c).startsWith('search_path='))), 'security definer com search_path fixo')

// ── 2. Utilizadores reais e dados de teste ───────────────────────────────────
const [A, B, C] = [await user('a'), await user('b'), await user('c')]
const SA = '76561197960287930' // conta publica de exemplo da documentacao da Valve (so para gravar linhas)
const SB = '76561197960287931'
sql(`insert into public.profiles (id, steam_id) values ('${A.id}', '${SA}'), ('${B.id}', null), ('${C.id}', null)
     on conflict (id) do update set steam_id = excluded.steam_id`)
sql(`insert into public.items (user_id, title, category, status, hours_played, steam_app_id, game_platform, manual_achievements)
     values ('${A.id}', 'Celeste', 'game', 'in_progress', 12.3, 504230, 'steam', '["CH1","LEGACY"]'),
            ('${B.id}', 'Celeste', 'game', 'in_progress', 3, 504230, 'steam', null)`)
const legacyBefore = sql(`select manual_achievements from public.items where user_id = '${A.id}'`)
sql(`select public.steam_link_verified('${A.id}', '${SA}'), public.steam_link_verified('${B.id}', '${SB}');
     select public.steam_save_schema(504230, 'english', 'Celeste', '[{"api_name":"CH1","name":"Chapter 1","description":"d1"},{"api_name":"SECRET","hidden":true,"name":"Secret"}]'::jsonb);
     select public.steam_save_schema(504230, 'portuguese', 'Celeste', '[{"api_name":"CH1","name":"Capitulo 1"}]'::jsonb);
     select public.steam_save_player('${A.id}', '${SA}', 504230, 'ok', '[{"api_name":"CH1","unlocktime":0}]'::jsonb, 12.3, now() + interval '30 days');
     select public.steam_save_player('${A.id}', '${SA}', 504230, 'ok', '[{"api_name":"CH1","unlocktime":0}]'::jsonb, 12.3, now() + interval '30 days');
     select public.steam_save_player('${B.id}', '${SB}', 504230, 'ok', '[{"api_name":"SECRET","unlocktime":1700000000}]'::jsonb, 3, now() + interval '30 days');`)

// ── 3. RLS e permissoes pelo PostgREST real ─────────────────────────────────
const mine = await http('/rest/v1/steam_user_achievements?select=user_id,api_name,unlocked_at', { token: A.token })
ok(mine.status === 200 && mine.json.length === 1 && mine.json[0].user_id === A.id && mine.json[0].unlocked_at === null,
  'A so ve a sua conquista; data desconhecida nula; sem duplicado apos repeticao', mine.text)
const links = await http('/rest/v1/steam_links?select=user_id', { token: B.token })
ok(links.json?.length === 1 && links.json[0].user_id === B.id, 'B so ve a sua conta')
const anonRead = await http('/rest/v1/steam_achievements?select=api_name')
ok(anonRead.status === 401 || (anonRead.status === 200 && anonRead.json.length === 0), 'anon nao le o catalogo', `${anonRead.status}`)
const catalog = await http('/rest/v1/steam_achievements?select=api_name&app_id=eq.504230', { token: C.token })
ok(catalog.json?.length === 2, 'catalogo partilhado legivel por qualquer sessao')
const insert = await http('/rest/v1/steam_user_achievements', { method: 'POST', token: A.token,
  body: { user_id: A.id, steam_id: SA, app_id: 504230, api_name: 'SECRET' } })
ok(insert.status === 401 || insert.status === 403, 'cliente nao insere conquistas', `${insert.status}`)
const rpcWrite = await http('/rest/v1/rpc/steam_link_verified', { method: 'POST', token: C.token,
  body: { p_user: C.id, p_steam_id: SA } })
ok(rpcWrite.status === 401 || rpcWrite.status === 403 || rpcWrite.status === 404, 'cliente nao chama steam_link_verified', `${rpcWrite.status}`)
const budget = await http('/rest/v1/steam_api_budget?select=day', { token: A.token })
ok(budget.status === 401 || budget.status === 403, 'orcamento invisivel a clientes', `${budget.status}`)
const readPt = await http('/rest/v1/rpc/steam_game_achievements', { method: 'POST', token: A.token,
  body: { p_app_id: 504230, p_lang: 'portuguese' } })
const rows = Object.fromEntries((readPt.json ?? []).map((r) => [r.api_name, r]))
ok(rows.CH1?.name === 'Capitulo 1' && rows.CH1?.unlocked === true && rows.CH1?.unlocked_at === null,
  'leitura em portugues, desbloqueada, data desconhecida', readPt.text)
ok(rows.SECRET?.name === null && rows.SECRET?.unlocked === false, 'oculta por desbloquear tapada para A')
const readB = await http('/rest/v1/rpc/steam_game_achievements', { method: 'POST', token: B.token,
  body: { p_app_id: 504230, p_lang: 'spanish' } })
const s = (readB.json ?? []).find((r) => r.api_name === 'SECRET')
ok(s?.name === 'Secret' && s?.text_lang === 'english' && s?.unlocked === true, 'B ve a oculta que desbloqueou (espanhol -> ingles)')
const legacy = await http('/rest/v1/rpc/achievement_legacy_marks', { method: 'POST', token: A.token, body: {} })
const origins = Object.fromEntries((legacy.json ?? []).map((r) => [r.mark, r.origin]))
ok(origins.CH1 === 'steam_verified' && origins.LEGACY === 'unknown', 'marcas antigas classificadas', legacy.text)

// ── 4. Edge Functions ────────────────────────────────────────────────────────
const start = await http('/functions/v1/steam-link', { method: 'POST', token: C.token, body: { action: 'start' } })
const loginUrl = start.json?.url ? new URL(start.json.url) : null
ok(start.status === 200 && loginUrl?.origin === 'https://steamcommunity.com' &&
   loginUrl.searchParams.get('openid.return_to')?.startsWith(`${base}/functions/v1/steam-link?state=`),
  'steam-link start: link da Steam com return_to do staging')
const noSession = await http('/functions/v1/steam-link', { method: 'POST', body: { action: 'start' } })
ok(noSession.status === 401, 'steam-link start sem sessao: 401', `${noSession.status}`)
const forgedState = await http('/functions/v1/steam-link?state=abc.def&openid.mode=id_res', { redirect: 'manual' })
ok(forgedState.status === 302 && forgedState.location?.endsWith('result=state_invalid'), 'regresso com state forjado: recusado', forgedState.location)
// Resposta OpenID inventada para o SteamID de outra pessoa, com o state valido de C:
// a propria Steam (check_authentication) tem de a recusar.
const returnTo = loginUrl.searchParams.get('openid.return_to')
const claimed = `https://steamcommunity.com/openid/id/${SB}`
const forged = new URL(returnTo)
for (const [k, v] of Object.entries({
  'openid.ns': 'http://specs.openid.net/auth/2.0', 'openid.mode': 'id_res',
  'openid.op_endpoint': 'https://steamcommunity.com/openid/login', 'openid.claimed_id': claimed,
  'openid.identity': claimed, 'openid.return_to': returnTo, 'openid.response_nonce': `${new Date().toISOString().slice(0, 19)}Zforged`,
  'openid.assoc_handle': '1234567890', 'openid.signed': 'signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle',
  'openid.sig': 'Zm9yZ2Vk',
})) forged.searchParams.set(k, v)
const takeover = await http(`${forged.pathname}${forged.search}`, { redirect: 'manual' })
ok(takeover.status === 302 && takeover.location?.endsWith('result=rejected'), 'SteamID de outra pessoa (assinatura falsa): a Steam recusa', takeover.location)
ok(sql(`select count(*)::int n from public.steam_links where user_id = '${C.id}'`)[0].n === 0, 'nada ficou associado a C')

const status = await http('/functions/v1/steam-achievements', { method: 'POST', token: C.token, body: { action: 'status' } })
ok(status.json?.verified === false, 'steam-achievements: C nao verificado', status.text)
const notVerified = await http('/functions/v1/steam-achievements', { method: 'POST', token: C.token, body: { action: 'sync_game', appid: 504230 } })
ok(notVerified.status === 403, 'sync sem conta verificada: recusado', `${notVerified.status} ${notVerified.text}`)
const badApp = await http('/functions/v1/steam-achievements', { method: 'POST', token: A.token, body: { action: 'sync_game', appid: -5 } })
ok(badApp.status === 400, 'AppID invalido: recusado', `${badApp.status}`)
const foreign = await http('/functions/v1/steam-achievements', { method: 'POST', token: A.token, body: { action: 'sync_game', appid: 620 } })
ok(foreign.status === 404, 'jogo fora da biblioteca: recusado', `${foreign.status} ${foreign.text}`)
const cronNo = await http('/functions/v1/steam-achievements', { method: 'POST', token: A.token, body: { action: 'cron' } })
ok(cronNo.status === 401, 'cron sem segredo: recusado', `${cronNo.status}`)
const cronYes = await http('/functions/v1/steam-achievements', { method: 'POST', token: A.token,
  headers: { 'x-cron-secret': cronSecret }, body: { action: 'cron', limit: 5 } })
ok(cronYes.status === 200 || (cronYes.status === 503 && cronYes.json?.error === 'not_configured'), 'cron com segredo: passa a autorizacao (sem chave Steam no staging: not_configured)', `${cronYes.status} ${cronYes.text}`)

// Funcao antiga "steam": dono do SteamID e limites.
const otherId = await http('/functions/v1/steam', { method: 'POST', token: A.token, body: { action: 'library', steamid: SB } })
ok(otherId.status === 403 && otherId.json?.error === 'steamid_not_owned', 'steam antiga: SteamID de outra pessoa recusado', `${otherId.status} ${otherId.text}`)
const ownId = await http('/functions/v1/steam', { method: 'POST', token: A.token, body: { action: 'library', steamid: SA } })
ok(ownId.json?.error !== 'steamid_not_owned' && ownId.status !== 429, 'steam antiga: o proprio SteamID (perfil) passa', `${ownId.status} ${ownId.text.slice(0, 80)}`)
const noSteam = await http('/functions/v1/steam', { method: 'POST', token: C.token, body: { action: 'playtime', appid: 504230, steamid: SA } })
// Fase 2B: uma conta sem SteamID nenhum no servidor passa como antes (a app
// publicada guarda-o no telemovel e pode pedir antes de o enviar com "link").
// Nao e fronteira de seguranca ("link" aceita qualquer SteamID); a das
// conquistas pessoais e steam_links. Com o limite por conta.
ok(noSteam.status !== 403, 'steam antiga: conta sem SteamID passa como na app publicada (com limite)', `${noSteam.status}`)
sql(`update public.steam_rate_limits set hour_calls = 20 where user_id = '${C.id}'`)
sql(`insert into public.steam_rate_limits (user_id, bucket, hour_calls, day_calls) values ('${C.id}', 'legacy_profile', 20, 20)
     on conflict (user_id, bucket) do update set hour_calls = 20, hour_start = now()`)
const limited = await http('/functions/v1/steam', { method: 'POST', token: C.token, body: { action: 'profile', steamid: SA } })
ok(limited.status === 429, 'steam antiga: profile limitado por utilizador', `${limited.status}`)
const search = await http('/functions/v1/steam', { method: 'POST', token: C.token, body: { action: 'search', q: 'celeste' } })
ok(search.status === 200, 'steam antiga: pesquisa continua a funcionar', `${search.status}`)

// ── 5. Desligar, voltar a ligar, limpeza ─────────────────────────────────────
const unlink = await http('/functions/v1/steam-link', { method: 'POST', token: A.token, body: { action: 'unlink' } })
ok(unlink.json?.removed === true, 'desligar A pela funcao', unlink.text)
const after = sql(`select (select count(*) from public.steam_user_achievements where user_id = '${A.id}')::int a,
  (select count(*) from public.steam_user_games where user_id = '${A.id}')::int g,
  (select count(*) from public.steam_achievements where app_id = 504230)::int cat,
  (select count(*) from public.steam_user_achievements where user_id = '${B.id}')::int b`)[0]
ok(after.a === 0 && after.g === 0 && after.cat === 2 && after.b === 1, 'so os dados pessoais de A saem; catalogo e B ficam', JSON.stringify(after))
ok(sql(`select steam_id from public.profiles where id = '${A.id}'`)[0].steam_id === SA, 'o SteamID antigo (horas) nao e tocado')
ok(JSON.stringify(sql(`select manual_achievements from public.items where user_id = '${A.id}'`)) === JSON.stringify(legacyBefore), 'manual_achievements intacto')
ok(sql(`select public.steam_link_verified('${A.id}', '${SA}') r`)[0].r === 'linked', 'voltar a ligar A')
ok(sql(`select public.steam_link_verified('${C.id}', '${SA}') r`)[0].r === 'in_use', 'C nao se apropria do SteamID de A')

// ── Limpeza do teste ─────────────────────────────────────────────────────────
for (const u of [A, B, C]) {
  await fetch(`${base}/auth/v1/admin/users/${u.id}`, { method: 'DELETE', headers: { apikey: service, Authorization: `Bearer ${service}` } })
}
const left = sql(`select (select count(*) from public.steam_links where user_id in ('${A.id}','${B.id}','${C.id}'))::int l,
  (select count(*) from public.steam_rate_limits where user_id in ('${A.id}','${B.id}','${C.id}'))::int r`)[0]
ok(left.l === 0 && left.r === 0, 'apagar as contas de teste: dados pessoais em cascata', JSON.stringify(left))
sql(`delete from public.steam_apps where app_id = 504230; delete from public.steam_api_budget;`)

console.log(`\n${passed} ok, ${failed.length} falharam`)
if (failed.length) process.exit(1)
