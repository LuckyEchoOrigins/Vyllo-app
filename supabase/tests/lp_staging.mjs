// Vyllo × Life Patterns no STAGING real: Edge Functions lp-connect e lp-feed por
// HTTP, PostgREST e Auth reais, contas de teste criadas e apagadas aqui. Recusa
// correr em produção. As chaves leem-se de um ficheiro fora do repositório e
// nunca são impressas; os tokens de teste também não.
//
//   node supabase/tests/lp_staging.mjs <ref> <keys.json> <pasta ligada ao staging> <node_modules com ajv@8 e ajv-formats@3>
//
// keys.json: saída de `supabase projects api-keys --project-ref <ref> -o json`.
// Todas as respostas 200 são validadas contra tests/lp_contract_v1.schema.json.

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PRODUCTION = 'awlluazqkdvfpqzbwyfe'
const [ref, keysPath, workdir, modules] = process.argv.slice(2)
if (!ref || ref === PRODUCTION) throw new Error('recusado: nunca em produção')
const linked = readFileSync(`${workdir}/supabase/.temp/project-ref`, 'utf8').trim()
if (linked !== ref) throw new Error(`a pasta está ligada a ${linked}, não a ${ref}`)

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(join(modules, 'x.js'))
const Ajv = require('ajv/dist/2020').default ?? require('ajv/dist/2020')
const addFormats = require('ajv-formats').default ?? require('ajv-formats')
const ajv = new Ajv({ strict: false, allErrors: true })
addFormats(ajv)
ajv.addSchema(JSON.parse(readFileSync(join(here, 'lp_contract_v1.schema.json'), 'utf8')))
const valid = (def, body) => {
  const v = ajv.getSchema(`vyllo.activity.v1#/$defs/${def}`)
  return v(body) ? '' : JSON.stringify(v.errors).slice(0, 300)
}

const keys = JSON.parse(readFileSync(keysPath, 'utf8'))
const anon = keys.find((k) => k.name === 'anon').api_key
const service = keys.find((k) => k.name === 'service_role').api_key
const base = `https://${ref}.supabase.co`
const sha = (s) => createHash('sha256').update(s).digest('hex')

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
  const file = `${workdir}/.query.sql`
  writeFileSync(file, query)
  const cli = process.platform === 'win32' ? 'supabase.cmd' : 'supabase'
  const out = execFileSync(cli, ['db', 'query', '--linked', '--workdir', `"${workdir}"`, '-o', 'json', '-f', `"${file}"`], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32',
  })
  const parsed = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1))
  return parsed.rows ?? []
}

async function http(path, { method = 'GET', token, body, apikey = anon } = {}) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      apikey,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* não JSON */ }
  return { status: r.status, json, text, headers: r.headers }
}

const users = []
async function user(tag) {
  const email = `vyllo-staging-lp-${tag}-${randomBytes(4).toString('hex')}@example.com`
  const password = randomBytes(18).toString('base64url')
  const created = await fetch(`${base}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: service, Authorization: `Bearer ${service}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, email_confirm: true }),
  }).then((r) => r.json())
  const session = await fetch(`${base}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: anon, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  }).then((r) => r.json())
  if (!created.id || !session.access_token) throw new Error('Auth: conta de teste não criada')
  users.push(created.id)
  return { id: created.id, jwt: session.access_token }
}

const rpcAs = (u, fn, args) => http(`/rest/v1/rpc/${fn}`, { method: 'POST', token: u.jwt, body: args })
const start = (scopes = ['games', 'films', 'episodes', 'books'], detail = 'titles') =>
  http('/functions/v1/lp-connect/v1/start', { method: 'POST', body: { client: 'life_patterns', scopes, detail } })
const claim = (dc) => http('/functions/v1/lp-connect/v1/token', { method: 'POST', body: { device_code: dc } })
const feed = (path, token) => http(`/functions/v1/lp-feed/v1/${path}`, { token })
const pollReset = (dc) => sql(`update public.lp_connection_requests set last_poll_at = null where device_code_hash = '${sha(dc)}';`)

/** start → aprovar na Vyllo → token. */
async function connect(u, grant = {}) {
  const s = await start()
  if (s.status !== 200) throw new Error(`start ${s.status}`)
  const d = await rpcAs(u, 'lp_request_decide', {
    p_code: s.json.user_code, p_approve: true, p_scopes: grant.scopes ?? null,
    p_detail: grant.detail ?? null, p_history_days: grant.history ?? 30,
  })
  if (d.json?.status !== 'approved') throw new Error(`decide ${d.text}`)
  const t = await claim(s.json.device_code)
  if (t.status !== 200) throw new Error(`token ${t.status}`)
  return t.json
}

const lisbonDay = (offsetDays = 0) => {
  const d = new Date(Date.now() + offsetDays * 86_400_000)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon' }).format(d)
}

console.log(`Life Patterns no staging ${ref}`)
// Os testes anteriores (o mesmo IP) não podem gastar o limite de start desta corrida.
sql(`delete from public.lp_rate_limits where key like 'start:%';`)

const functionsBefore = JSON.stringify(sql(`select count(*)::int n from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'public' and p.proname not like 'lp\\_%';`))

try {
  const u1 = await user('a')
  const u2 = await user('b')
  const outsider = await user('c')
  sql(`insert into public.lp_pilot_users (user_id) values ('${u1.id}'), ('${u2.id}');`)

  // ── Rotas ────────────────────────────────────────────────────────────────
  ok((await http('/functions/v1/lp-connect/v1/nada', { method: 'POST', body: {} })).json?.error === 'not_found', 'rota desconhecida → 404 not_found')
  ok((await http('/functions/v1/lp-connect/v1/start')).status === 405, 'GET em start → 405')
  ok((await http('/functions/v1/lp-feed/v1/events', { method: 'POST', body: {} })).status === 405, 'POST em events → 405')

  // ── Ligação ──────────────────────────────────────────────────────────────
  const bad = await http('/functions/v1/lp-connect/v1/start', { method: 'POST', body: { client: 'life_patterns', scopes: ['notes'], detail: 'titles' } })
  ok(bad.status === 400 && bad.json?.error === 'invalid_request' && !valid('ErrorResponse', bad.json), 'start com âmbito inválido → 400 invalid_request')
  const s1 = await start()
  ok(s1.status === 200 && !valid('StartResponse', s1.json), 'start → 200 StartResponse', valid('StartResponse', s1.json ?? {}))
  ok(s1.headers.get('cache-control') === 'no-store', 'Cache-Control: no-store')
  const p1 = await claim(s1.json.device_code)
  ok(p1.status === 400 && p1.json?.error === 'authorization_pending', 'token antes da decisão → authorization_pending')
  const p2 = await claim(s1.json.device_code)
  ok(p2.status === 400 && p2.json?.error === 'slow_down', 'token antes do intervalo → slow_down')
  ok((await rpcAs(outsider, 'lp_request_preview', { p_code: s1.json.user_code })).json?.status === 'not_available', 'conta fora do piloto → not_available')
  const pv = await rpcAs(u1, 'lp_request_preview', { p_code: s1.json.user_code.toLowerCase().replace('-', ' ') })
  ok(pv.json?.status === 'found' && pv.json.scopes.length === 4, 'pré-visualização na Vyllo (código em minúsculas, com espaço)')

  // Concorrência: duas contas aprovam o mesmo código ao mesmo tempo.
  const race = await Promise.all([
    rpcAs(u1, 'lp_request_decide', { p_code: s1.json.user_code, p_approve: true, p_scopes: ['games', 'films', 'episodes', 'books'], p_detail: 'titles', p_history_days: 30, p_today: lisbonDay() }),
    rpcAs(u2, 'lp_request_decide', { p_code: s1.json.user_code, p_approve: true, p_history_days: 30 }),
  ])
  const statuses = race.map((r) => r.json?.status).sort()
  ok(JSON.stringify(statuses) === '["approved","invalid_code"]', 'aprovação concorrente: exatamente uma ganha', JSON.stringify(statuses))
  const winner = race[0].json?.status === 'approved' ? u1 : u2
  sql(`delete from public.lp_code_attempts where user_id in ('${u1.id}', '${u2.id}');`)
  pollReset(s1.json.device_code)
  const t1 = await claim(s1.json.device_code)
  ok(t1.status === 200 && !valid('TokenResponse', t1.json), 'token → 200 TokenResponse', valid('TokenResponse', t1.json ?? {}))
  pollReset(s1.json.device_code)
  ok((await claim(s1.json.device_code)).json?.error === 'expired_token', 'device_code usado outra vez → expired_token')
  const owner = sql(`select user_id from public.lp_connections where token_hash = '${sha(t1.json.access_token)}';`)
  ok(owner[0]?.user_id === winner.id, 'a ligação pertence a quem aprovou')
  const stored = sql(`select count(*)::int n from public.lp_connections where token_hash = '${t1.json.access_token}' or encode(ref_secret, 'hex') = '${t1.json.access_token}';`)
  ok(stored[0].n === 0, 'o token nunca fica guardado em claro')

  // A partir daqui u1 é o dono dos dados de teste; se u2 ganhou, revoga e liga u1.
  let conn = t1.json
  if (winner.id !== u1.id) {
    await http('/functions/v1/lp-connect/v1/revoke', { method: 'POST', token: conn.access_token })
    conn = await connect(u1)
  }
  const tok = conn.access_token

  const c1 = await feed('connection', tok)
  ok(c1.status === 200 && !valid('ConnectionResponse', c1.json), 'connection → 200 ConnectionResponse', valid('ConnectionResponse', c1.json ?? {}))
  ok(JSON.stringify(c1.json?.grant) === JSON.stringify(conn.grant), 'o grant de connection é igual ao do token')

  // ── Dados de teste de u1 (e de u2) ───────────────────────────────────────
  const today = lisbonDay()
  const yday = lisbonDay(-1)
  const old = lisbonDay(-10)
  sql(`
    insert into public.games (id, title, kind, created_by) values ('${u1.id}', 'LP Jogo Detetado', 'user_created', '${u1.id}');
    insert into public.playtime_devices (id, user_id, name) values ('${u1.id}', '${u1.id}', 'lp-test');
    insert into public.items (user_id, title, category, status, end_date) values
      ('${u1.id}', 'LP Jogo', 'game', 'in_progress', null),
      ('${u1.id}', 'LP Série', 'show', 'in_progress', null),
      ('${u1.id}', 'LP Filme', 'film', 'completed', '${yday}'),
      ('${u1.id}', 'LP Livro', 'book', 'completed', ''),
      ('${u2.id}', 'LP Segredo de B', 'film', 'completed', '${yday}');
  `)
  const it = Object.fromEntries(sql(`select title, id from public.items where user_id in ('${u1.id}', '${u2.id}');`).map((r) => [r.title, r.id]))
  sql(`
    insert into public.playtime_sessions (id, user_id, device_id, game_id, source, started_at, ended_at, end_reason, item_id) values
      (gen_random_uuid(), '${u1.id}', '${u1.id}', '${u1.id}', 'steam', '${yday} 20:00:00+00', '${yday} 21:30:00+00', 'exit', ${it['LP Jogo']}),
      (gen_random_uuid(), '${u1.id}', '${u1.id}', '${u1.id}', 'steam', '${yday} 10:00:00+00', '${yday} 10:02:00+00', 'exit', ${it['LP Jogo']});
    insert into public.episode_actions (batch_id, user_id, item_id, kind, request_hash) values
      ('${u1.id}', '${u1.id}', ${it['LP Série']}, 'mark', 'lp-test');
    insert into public.episode_watches (user_id, item_id, season, episode, watched_at, watched_on, watched_basis, source, batch_id, state, removed_at, removed_reason) values
      ('${u1.id}', ${it['LP Série']}, 1, 1, '${yday} 22:00:00+00', null, 'marked_at', 'app', '${u1.id}', 'active', null, null),
      ('${u1.id}', ${it['LP Série']}, 1, 2, null, '${yday}', 'declared', 'app', '${u1.id}', 'active', null, null),
      ('${u1.id}', ${it['LP Série']}, 1, 3, null, '${yday}', 'imported', 'trakt', '${u1.id}', 'active', null, null),
      ('${u1.id}', ${it['LP Série']}, 1, 4, '${yday} 22:30:00+00', null, 'marked_at', 'app', '${u1.id}', 'removed', now(), 'undo');
    insert into public.activity_log (user_id, item_id, category, title, field, delta, note, created_at, watch_batch) values
      ('${u1.id}', ${it['LP Série']}, 'show', 'LP Série', 'episodes', 2, 'T1 E2', '${yday} 22:00:00+00', '${u1.id}'),
      ('${u1.id}', ${it['LP Série']}, 'show', 'LP Série', 'episodes', 3, 'T0 E9', '${old} 21:00:00+00', null),
      ('${u1.id}', ${it['LP Jogo']}, 'game', 'LP Jogo', 'hours', 1.5, 'steam', '${yday} 19:00:00+00', null),
      ('${u1.id}', ${it['LP Jogo']}, 'game', 'LP Jogo', 'hours', 80, 'steam_import', '${yday} 19:00:00+00', null),
      ('${u1.id}', ${it['LP Jogo']}, 'game', 'LP Jogo', 'hours', 1.5, 'playtime', '${yday} 21:31:00+00', null),
      ('${u1.id}', ${it['LP Jogo']}, 'game', 'LP Jogo', 'hours', 2, null, '${yday} 18:00:00+00', null),
      ('${u1.id}', ${it['LP Filme']}, 'film', 'LP Filme', 'status', null, 'completed', '${today} 09:00:00+00', null),
      ('${u1.id}', ${it['LP Livro']}, 'book', 'LP Livro', 'status', null, 'completed', '${yday} 23:00:00+00', null),
      ('${u2.id}', ${it['LP Segredo de B']}, 'film', 'LP Segredo de B', 'status', null, 'completed', '${yday} 10:00:00+00', null);
  `)

  // ── Acontecimentos ───────────────────────────────────────────────────────
  const from = lisbonDay(-29)
  const e1 = await feed(`events?from=${from}&to=${today}&tz=Europe/Lisbon`, tok)
  ok(e1.status === 200 && !valid('EventsResponse', e1.json), 'janela de 30 dias → 200 EventsResponse', `${e1.status} ${valid('EventsResponse', e1.json ?? {})}`)
  const evs = e1.json?.events ?? []
  const types = evs.map((e) => e.type).sort()
  ok(JSON.stringify(types) === JSON.stringify(['book.completed', 'film.completed', 'game.session', 'show.episode', 'show.episode', 'show.episodes'].sort()),
    'só os cinco tipos; sem horas Steam/importadas/manuais, sem importados, sem espelho', JSON.stringify(types))
  const session = evs.find((e) => e.type === 'game.session')
  ok(session?.details.duration_seconds === 5400 && session.date_basis === 'measured' && session.ended_at, 'sessão medida de 90 min (a de 2 min fica de fora)')
  const film = evs.find((e) => e.type === 'film.completed')
  ok(film?.date_basis === 'declared' && film.occurred_on === yday && film.occurred_at === null, 'filme: data declarada (end_date), não a da marcação')
  ok(evs.some((e) => e.type === 'show.episode' && e.date_basis === 'declared' && e.occurred_on === yday), 'episódio declarado ao dia')
  ok(evs.some((e) => e.type === 'show.episodes' && e.details.episode_count === 3 && e.details.last_label === 'T0 E9'), 'série mista: agregado antigo sai')
  ok(e1.json?.removed.length === 1, 'removed[]: o episódio desmarcado')
  ok(!JSON.stringify(e1.json).includes('LP Segredo de B'), 'isolamento: nada da outra conta')
  ok(evs.every((e) => /^ev_/.test(e.id) && !String(e.id).includes(String(it['LP Filme']))), 'ids opacos')
  const e1b = await feed(`events?from=${from}&to=${today}&tz=Europe/Lisbon`, tok)
  ok(JSON.stringify(e1b.json?.events.map((e) => [e.id, e.version])) === JSON.stringify(evs.map((e) => [e.id, e.version])), 'ids e versões estáveis entre pedidos')
  ok(e1.json?.window.effective_from === from, 'effective_from = from (dentro do histórico de 30 dias)')

  // Dividir: a união das metades é igual ao todo.
  const mid = lisbonDay(-15)
  const midNext = lisbonDay(-14)
  const h1 = await feed(`events?from=${from}&to=${mid}&tz=Europe/Lisbon`, tok)
  const h2 = await feed(`events?from=${midNext}&to=${today}&tz=Europe/Lisbon`, tok)
  ok(JSON.stringify([...h1.json.events, ...h2.json.events].map((e) => e.id).sort()) === JSON.stringify(evs.map((e) => e.id).sort()), 'a união das partes é igual ao todo')

  // ── Erros do intervalo ───────────────────────────────────────────────────
  const tooLong = await feed(`events?from=${lisbonDay(-31)}&to=${today}&tz=Europe/Lisbon`, tok)
  ok(tooLong.status === 422 && tooLong.json?.error === 'window_too_long' && tooLong.json.max_days === 31, '32 dias → 422 window_too_long')
  ok((await feed(`events?from=${today}&to=${yday}&tz=UTC`, tok)).json?.error === 'invalid_window', 'to < from → invalid_window')
  ok((await feed(`events?from=${today}&to=${today}&tz=Mars/Base`, tok)).json?.error === 'invalid_tz', 'fuso inválido → invalid_tz')
  ok((await feed(`events?from=${today}&to=${today}&tz=%2B01:00`, tok)).json?.error === 'invalid_tz', 'desvio +01:00 → invalid_tz')
  ok((await feed(`events?from=${today}`, tok)).json?.error === 'invalid_request', 'parâmetros em falta → invalid_request')

  // ── Permissões ───────────────────────────────────────────────────────────
  const cid = conn.connection_id
  const upd = await rpcAs(u1, 'lp_connection_update', { p_public_id: cid, p_scopes: ['games', 'episodes', 'books'], p_detail: 'basic' })
  ok(upd.json?.status === 'updated' && upd.json.revision === 2, 'reduzir permissões na Vyllo → revisão 2')
  const e2 = await feed(`events?from=${from}&to=${today}&tz=Europe/Lisbon`, tok)
  ok(e2.json?.grant.revision === 2 && !e2.json.events.some((e) => e.type === 'film.completed'), 'sem filmes logo no pedido seguinte')
  ok(e2.json?.events.every((e) => e.item.title === null) && !JSON.stringify(e2.json).includes('LP '), 'basic: nenhum título na resposta')
  ok(e2.json?.events.filter((e) => e.type === 'show.episode').every((e) => !('season' in e.details)), 'basic: sem temporada/episódio')
  ok(!valid('EventsResponse', e2.json), 'resposta basic válida', valid('EventsResponse', e2.json ?? {}))
  ok(e2.json.events.find((e) => e.type === 'game.session').id === session.id, 'mesmo id depois de mudar o detalhe')
  ok((await feed('connection', tok)).json?.grant.revision === 2, 'connection mostra a mesma revisão')
  ok((await rpcAs(u2, 'lp_connection_update', { p_public_id: cid, p_scopes: ['films'] })).json?.status === 'not_found', 'outra conta não muda o grant')

  // ── Token errado e acesso direto ─────────────────────────────────────────
  ok((await feed('connection', u1.jwt)).json?.error === 'invalid_token', 'JWT de sessão Vyllo no feed → invalid_token')
  ok((await feed('connection', anon)).json?.error === 'invalid_token', 'chave pública no feed → invalid_token')
  ok((await feed('connection', service)).json?.error === 'invalid_token', 'chave de serviço no feed → invalid_token')
  ok((await feed('connection', 'vlp_' + randomBytes(32).toString('base64url'))).json?.error === 'invalid_token', 'token inventado → invalid_token')
  const rest = await http('/rest/v1/items?select=title', { token: tok })
  ok(rest.status === 401, 'token vlp no PostgREST → 401', String(rest.status))
  const restAnon = await http('/rest/v1/rpc/lp_session', { method: 'POST', body: { p_token_hash: sha(tok), p_endpoint: 'events' } })
  ok(restAnon.status >= 400 && !restAnon.text.includes('ref_secret'), 'anon não chama lp_session', String(restAnon.status))
  const restUser = await rpcAs(u1, 'lp_events_raw', { p_connection: '00000000-0000-0000-0000-000000000000', p_from: today, p_to: today, p_tz: 'UTC', p_max: 10 })
  ok(restUser.status >= 400, 'utilizador não chama lp_events_raw', String(restUser.status))
  const tableUser = await http('/rest/v1/lp_connections?select=*', { token: u1.jwt })
  ok(tableUser.status >= 400 || (Array.isArray(tableUser.json) && tableUser.json.length === 0), 'utilizador não lê lp_connections', String(tableUser.status))
  const list = await rpcAs(u1, 'lp_connections', {})
  ok(list.status === 200 && list.json.length >= 1 && !list.text.includes('token') && !list.text.includes('secret'), 'a lista da app não tem segredos')

  // ── Limites de pedidos ───────────────────────────────────────────────────
  const conn2 = await connect(u2)
  let limited = null
  for (let i = 0; i < 31; i++) {
    const r = await feed(`events?from=${today}&to=${today}&tz=UTC`, conn2.access_token)
    if (r.status === 429) { limited = r; break }
  }
  ok(limited?.json?.error === 'rate_limited' && Number(limited.headers.get('retry-after')) > 0, '31.º pedido num minuto → 429 com Retry-After')

  // ── Limites de acontecimentos ────────────────────────────────────────────
  sql(`insert into public.activity_log (user_id, item_id, category, title, field, delta, note, created_at)
       select '${u2.id}', ${it['LP Segredo de B']}, 'film', 'LP Segredo de B', 'status', null, 'completed', '${yday} 12:00:00+00'::timestamptz + make_interval(secs => g)
       from generate_series(1, 1001) g;
       delete from public.lp_rate_limits where key like 'events:%';`)
  const many = await feed(`events?from=${lisbonDay(-2)}&to=${today}&tz=Europe/Lisbon`, conn2.access_token)
  ok(many.status === 422 && many.json?.error === 'too_many_events' && many.json.max_events === 1000 && !('events' in many.json), '1002 eventos em vários dias → 422 too_many_events, nenhum evento')
  const oneDay = await feed(`events?from=${yday}&to=${yday}&tz=Europe/Lisbon`, conn2.access_token)
  ok(oneDay.status === 200 && oneDay.json.events.length >= 1001 && !valid('EventsResponse', oneDay.json), 'o mesmo num só dia (≤ 5000) → 200 completo', String(oneDay.status))
  sql(`insert into public.activity_log (user_id, item_id, category, title, field, delta, note, created_at)
       select '${u2.id}', ${it['LP Segredo de B']}, 'film', 'LP Segredo de B', 'status', null, 'completed', '${yday} 13:00:00+00'::timestamptz + make_interval(secs => g)
       from generate_series(1, 4000) g;`)
  const huge = await feed(`events?from=${yday}&to=${yday}&tz=Europe/Lisbon`, conn2.access_token)
  ok(huge.status === 422 && huge.json?.error === 'day_too_large' && huge.json.max_events === 5000, '5002 num só dia → 422 day_too_large')

  // ── Revogação ────────────────────────────────────────────────────────────
  ok((await rpcAs(u1, 'lp_connection_revoke', { p_public_id: cid })).json === true, 'desligar na Vyllo')
  const rv = await feed(`events?from=${today}&to=${today}&tz=UTC`, tok)
  ok(rv.status === 401 && rv.json?.error === 'connection_revoked', 'logo a seguir → 401 connection_revoked')
  ok((await feed('connection', tok)).json?.error === 'connection_revoked', 'connection → connection_revoked')
  const r1 = await http('/functions/v1/lp-connect/v1/revoke', { method: 'POST', token: conn2.access_token })
  const r2 = await http('/functions/v1/lp-connect/v1/revoke', { method: 'POST', token: conn2.access_token })
  const r3 = await http('/functions/v1/lp-connect/v1/revoke', { method: 'POST', token: 'vlp_' + randomBytes(32).toString('base64url') })
  ok([r1.status, r2.status, r3.status].join() === '204,204,204', 'revoke pela Life Patterns: 204 sempre')
  ok((await feed('connection', conn2.access_token)).json?.error === 'connection_revoked', 'depois de revoke → connection_revoked')

  // ── Ligação nova: ids novos ──────────────────────────────────────────────
  const conn3 = await connect(u1)
  const e3 = await feed(`events?from=${from}&to=${today}&tz=Europe/Lisbon`, conn3.access_token)
  const s3 = e3.json?.events.find((e) => e.type === 'game.session')
  ok(s3 && s3.id !== session.id && s3.item.ref !== session.item.ref, 'ligação nova → ids e refs novos')

  // ── Apps antigas ─────────────────────────────────────────────────────────
  const ins = await http('/rest/v1/items', { method: 'POST', token: u1.jwt, body: { user_id: u1.id, title: 'LP Antiga', category: 'film', status: 'wishlist' } })
  const newItem = sql(`select id from public.items where user_id = '${u1.id}' and title = 'LP Antiga';`)[0]?.id
  const log = await http('/rest/v1/activity_log', { method: 'POST', token: u1.jwt, body: { user_id: u1.id, item_id: newItem, category: 'film', title: 'LP Antiga', field: 'status', note: 'completed' } })
  const del = await http(`/rest/v1/activity_log?item_id=eq.${newItem}`, { method: 'DELETE', token: u1.jwt })
  ok([ins.status, log.status, del.status].every((s) => s >= 200 && s < 300), 'app antiga: criar item, registar e apagar atividade como antes', [ins.status, log.status, del.status].join())

  const functionsAfter = JSON.stringify(sql(`select count(*)::int n from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'public' and p.proname not like 'lp\\_%';`))
  ok(functionsBefore === functionsAfter, 'nenhuma função existente mudou de número')
} finally {
  // ── Limpeza: dados e contas de teste ─────────────────────────────────────
  if (users.length) {
    const ids = users.map((u) => `'${u}'`).join(', ')
    sql(`
      delete from public.lp_connections where user_id in (${ids});
      delete from public.lp_revoked_tokens where revoked_at > now() - interval '1 hour';
      delete from public.lp_connection_requests where user_id in (${ids}) or created_at > now() - interval '1 hour';
      delete from public.activity_log where user_id in (${ids});
      delete from public.episode_watches where user_id in (${ids});
      delete from public.episode_actions where user_id in (${ids});
      delete from public.playtime_sessions where user_id in (${ids});
      delete from public.playtime_devices where user_id in (${ids});
      delete from public.items where user_id in (${ids});
      delete from public.games where created_by in (${ids});
      delete from public.lp_rate_limits where key like 'start:%' or key like 'events:%' or key like 'connection:%';
    `)
    for (const id of users) {
      await fetch(`${base}/auth/v1/admin/users/${id}`, { method: 'DELETE', headers: { apikey: service, Authorization: `Bearer ${service}` } })
    }
    const left = sql(`select (select count(*) from auth.users where email like 'vyllo-staging-lp-%')::int u,
                             (select count(*) from public.lp_connections)::int c,
                             (select count(*) from public.lp_pilot_users)::int p;`)[0]
    console.log(`  limpeza: contas de teste ${left.u}, ligações ${left.c}, piloto ${left.p}`)
  }
}

console.log(`\n${passed} ok, ${failed.length} falhas`)
if (failed.length) process.exit(1)
