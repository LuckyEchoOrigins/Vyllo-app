// Vyllo × Life Patterns: conta fictícia para a validação conjunta, só no STAGING.
//
//   node supabase/tests/lp_handoff/joint_account.mjs <modo> <ref> <keys.json> <pasta ligada ao staging> <node_modules com ajv> [ficheiro]
//
// Modos:
//   verify  cria uma conta descartável com os mesmos dados, põe-na no piloto,
//           liga-a como a Life Patterns faria, confirma o feed contra o esquema
//           e as regras, aplica as alterações e volta a confirmar; apaga tudo.
//   create  cria a conta fictícia da validação conjunta com os dados abaixo.
//           NÃO a põe no piloto (isso é um passo à parte, com aprovação).
//           O email e a palavra-passe vão só para [ficheiro] (fora do repositório).
//   pilot   põe a conta de [ficheiro] na lista de piloto (só staging, com aprovação).
//   dates   lista as datas efetivas (hora de Lisboa) de cada acontecimento da conta.
//   reseed  volta a criar os dados com datas contadas a partir de hoje (mantém a
//           conta e o piloto; recusa se houver uma ligação ativa).
//   unpilot tira a conta do piloto (mantém a conta e os dados).
//   change  aplica à conta de [ficheiro] as alterações (episódio desmarcado, data
//           de filme alterada, sessão apagada, livro reaberto), para testar a
//           segunda sincronização.
//   delete  apaga a conta de [ficheiro], os dados, as ligações e a entrada no piloto.
//
// Recusa produção. Nunca imprime chaves, palavras-passe nem tokens.
// Os títulos são inventados. Os dias são dias de Lisboa contados a partir de hoje.

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PRODUCTION = 'awlluazqkdvfpqzbwyfe'
const [mode, ref, keysPath, workdir, modules, file] = process.argv.slice(2)
const MODES = ['verify', 'create', 'pilot', 'dates', 'reseed', 'change', 'unpilot', 'delete']
if (!MODES.includes(mode)) throw new Error('modo: ' + MODES.join(' | '))
if (!ref || ref === PRODUCTION) throw new Error('recusado: nunca em produção')
const linked = readFileSync(`${workdir}/supabase/.temp/project-ref`, 'utf8').trim()
if (linked !== ref) throw new Error(`a pasta está ligada a ${linked}, não a ${ref}`)
if (mode !== 'verify' && !file) throw new Error('falta o ficheiro da conta (fora do repositório)')

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(join(modules, 'x.js'))
const Ajv = require('ajv/dist/2020').default ?? require('ajv/dist/2020')
const addFormats = require('ajv-formats').default ?? require('ajv-formats')
const ajv = new Ajv({ strict: false, allErrors: true })
addFormats(ajv)
ajv.addSchema(JSON.parse(readFileSync(join(here, '..', 'lp_contract_v1.schema.json'), 'utf8')))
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
  if (cond) { passed++; console.log(`  ok   ${name}`) } else { failed.push(name); console.log(`  FAIL ${name} ${detail}`) }
}

function sql(query) {
  const f = `${workdir}/.query.sql`
  writeFileSync(f, query)
  const cli = process.platform === 'win32' ? 'supabase.cmd' : 'supabase'
  const out = execFileSync(cli, ['db', 'query', '--linked', '--workdir', `"${workdir}"`, '-o', 'json', '-f', `"${f}"`], {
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
  return { status: r.status, json, text }
}

const admin = { apikey: service, Authorization: `Bearer ${service}`, 'Content-Type': 'application/json' }

async function createUser(tag) {
  const email = `vyllo-staging-lp-${tag}-${randomBytes(4).toString('hex')}@example.com`
  const password = randomBytes(18).toString('base64url')
  const created = await fetch(`${base}/auth/v1/admin/users`, {
    method: 'POST', headers: admin, body: JSON.stringify({ email, password, email_confirm: true }),
  }).then((r) => r.json())
  if (!created.id) throw new Error('Auth: conta não criada')
  return { id: created.id, email, password }
}

async function signIn(email, password) {
  const s = await fetch(`${base}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: anon, 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
  }).then((r) => r.json())
  if (!s.access_token) throw new Error('Auth: sessão não iniciada')
  return s.access_token
}

// Dia de referência dos dados: hoje ao semear; o dia gravado no ficheiro para change e dates.
let BASE = Date.now()
const day = (offset = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon' }).format(new Date(BASE + offset * 86_400_000))
const at = (offset, hhmm) => `'${day(offset)} ${hhmm}:00+00'`
const q = (s) => `'${String(s).replaceAll("'", "''")}'`

// ── Os dados (todos inventados) ─────────────────────────────────────────────
// Esperado no feed (30 dias, títulos, todas as categorias): 22 eventos e 1 removido.
export const EXPECTED = {
  'game.session': 4, // 3 de Estrela de Vidro + 1 de Pequena Oficina (só no jogo); a de 3 min não conta
  'show.episode': 8, // 6 de Rua dos Correios (1 declarado com hora, 1 declarado só com dia) + 2 de Casa das Dunas
  'show.episodes': 4, // 3 de Maré Alta (1 revisão) + 1 de Casa das Dunas (antes do histórico individual)
  'film.completed': 4, // O Último Farol (data declarada), Cartas de Inverno (sem data), Lanterna do Norte x2
  'book.completed': 2, // A Biblioteca Submersa e Diário de Bordo (datas declaradas)
  removed: 1, // Rua dos Correios T1 E7, desmarcado
}

function seed(uid) {
  const game = randomUUID()
  const device = randomUUID()
  const batch = randomUUID()
  const batch2 = randomUUID()
  sql(`
    insert into public.games (id, title, kind, created_by) values (${q(game)}, 'Pequena Oficina', 'user_created', ${q(uid)});
    insert into public.playtime_devices (id, user_id, name) values (${q(device)}, ${q(uid)}, 'PC de teste');
    insert into public.items (user_id, title, category, status, end_date) values
      (${q(uid)}, 'Estrela de Vidro', 'game', 'in_progress', null),
      (${q(uid)}, 'Rua dos Correios', 'show', 'in_progress', null),
      (${q(uid)}, 'Maré Alta', 'show', 'in_progress', null),
      (${q(uid)}, 'Casa das Dunas', 'show', 'in_progress', null),
      (${q(uid)}, 'O Último Farol', 'film', 'completed', ${q(day(-18))}),
      (${q(uid)}, 'Cartas de Inverno', 'film', 'completed', ''),
      (${q(uid)}, 'Lanterna do Norte', 'film', 'completed', ${q(day(-4))}),
      (${q(uid)}, 'Antes do Histórico', 'film', 'completed', ${q(day(-40))}),
      (${q(uid)}, 'A Biblioteca Submersa', 'book', 'completed', ${q(day(-13))}),
      (${q(uid)}, 'Diário de Bordo', 'book', 'completed', ${q(day(-1))});
  `)
  const it = Object.fromEntries(sql(`select title, id from public.items where user_id = ${q(uid)};`).map((r) => [r.title, r.id]))
  sql(`
    insert into public.playtime_sessions (id, user_id, device_id, game_id, source, started_at, ended_at, end_reason, item_id) values
      (gen_random_uuid(), ${q(uid)}, ${q(device)}, ${q(game)}, 'steam', ${at(-27, '20:00')}, ${at(-27, '21:30')}, 'exit', ${it['Estrela de Vidro']}),
      (gen_random_uuid(), ${q(uid)}, ${q(device)}, ${q(game)}, 'steam', ${at(-15, '19:10')}, ${at(-15, '19:55')}, 'exit', ${it['Estrela de Vidro']}),
      (gen_random_uuid(), ${q(uid)}, ${q(device)}, ${q(game)}, 'steam', ${at(-3, '18:00')}, ${at(-3, '20:00')}, 'exit', ${it['Estrela de Vidro']}),
      (gen_random_uuid(), ${q(uid)}, ${q(device)}, ${q(game)}, 'steam', ${at(-8, '12:00')}, ${at(-8, '12:30')}, 'exit', null),
      (gen_random_uuid(), ${q(uid)}, ${q(device)}, ${q(game)}, 'steam', ${at(-8, '13:00')}, ${at(-8, '13:03')}, 'exit', null);
    insert into public.episode_actions (batch_id, user_id, item_id, kind, request_hash) values
      (${q(batch)}, ${q(uid)}, ${it['Rua dos Correios']}, 'mark', 'lp-joint'),
      (${q(batch2)}, ${q(uid)}, ${it['Casa das Dunas']}, 'mark', 'lp-joint');
    insert into public.episode_watches (user_id, item_id, season, episode, watched_at, watched_on, watched_basis, source, batch_id, state, removed_at, removed_reason) values
      (${q(uid)}, ${it['Rua dos Correios']}, 1, 1, ${at(-20, '21:00')}, null, 'marked_at', 'app', ${q(batch)}, 'active', null, null),
      (${q(uid)}, ${it['Rua dos Correios']}, 1, 2, ${at(-19, '21:40')}, null, 'marked_at', 'app', ${q(batch)}, 'active', null, null),
      (${q(uid)}, ${it['Rua dos Correios']}, 1, 3, ${at(-12, '22:05')}, null, 'marked_at', 'widget', ${q(batch)}, 'active', null, null),
      (${q(uid)}, ${it['Rua dos Correios']}, 1, 4, ${at(-5, '20:30')}, null, 'marked_at', 'web', ${q(batch)}, 'active', null, null),
      (${q(uid)}, ${it['Rua dos Correios']}, 1, 5, ${at(-4, '21:15')}, null, 'declared', 'app', ${q(batch)}, 'active', null, null),
      (${q(uid)}, ${it['Rua dos Correios']}, 1, 6, null, ${q(day(-2))}, 'declared', 'app', ${q(batch)}, 'active', null, null),
      (${q(uid)}, ${it['Rua dos Correios']}, 1, 7, ${at(-1, '22:00')}, null, 'marked_at', 'app', ${q(batch)}, 'removed', now(), 'undo'),
      (${q(uid)}, ${it['Rua dos Correios']}, 1, 8, null, ${q(day(-10))}, 'imported', 'trakt', ${q(batch)}, 'active', null, null),
      (${q(uid)}, ${it['Casa das Dunas']}, 1, 5, ${at(-14, '21:00')}, null, 'marked_at', 'app', ${q(batch2)}, 'active', null, null),
      (${q(uid)}, ${it['Casa das Dunas']}, 1, 6, ${at(-7, '21:00')}, null, 'marked_at', 'app', ${q(batch2)}, 'active', null, null),
      (${q(uid)}, ${it['Casa das Dunas']}, 1, 7, null, ${q(day(-6))}, 'imported', 'trakt', ${q(batch2)}, 'active', null, null);
    insert into public.activity_log (user_id, item_id, category, title, field, delta, note, created_at, watch_batch) values
      (${q(uid)}, ${it['Maré Alta']}, 'show', 'Maré Alta', 'episodes', 3, 'T2 E5', ${at(-25, '22:00')}, null),
      (${q(uid)}, ${it['Maré Alta']}, 'show', 'Maré Alta', 'episodes', 2, 'T2 E7', ${at(-9, '21:30')}, null),
      (${q(uid)}, ${it['Maré Alta']}, 'show', 'Maré Alta', 'episodes_rewatch', 1, 'T1 E1', ${at(-6, '20:00')}, null),
      (${q(uid)}, ${it['Casa das Dunas']}, 'show', 'Casa das Dunas', 'episodes', 4, 'T1 E4', ${at(-22, '21:00')}, null),
      (${q(uid)}, ${it['Casa das Dunas']}, 'show', 'Casa das Dunas', 'episodes', 1, 'T1 E5', ${at(-14, '21:00')}, ${q(batch2)}),
      (${q(uid)}, ${it['Rua dos Correios']}, 'show', 'Rua dos Correios', 'episodes', 1, 'T1 E1', ${at(-20, '21:00')}, ${q(batch)}),
      (${q(uid)}, ${it['Estrela de Vidro']}, 'game', 'Estrela de Vidro', 'hours', 12, 'steam_import', ${at(-16, '10:00')}, null),
      (${q(uid)}, ${it['Estrela de Vidro']}, 'game', 'Estrela de Vidro', 'hours', 1.5, 'playtime', ${at(-27, '21:31')}, null),
      (${q(uid)}, ${it['O Último Farol']}, 'film', 'O Último Farol', 'status', null, 'completed', ${at(-17, '23:10')}, null),
      (${q(uid)}, ${it['Cartas de Inverno']}, 'film', 'Cartas de Inverno', 'status', null, 'completed', ${at(-11, '22:45')}, null),
      (${q(uid)}, ${it['Lanterna do Norte']}, 'film', 'Lanterna do Norte', 'status', null, 'completed', ${at(-26, '23:00')}, null),
      (${q(uid)}, ${it['Lanterna do Norte']}, 'film', 'Lanterna do Norte', 'status', null, 'completed', ${at(-4, '23:30')}, null),
      (${q(uid)}, ${it['Antes do Histórico']}, 'film', 'Antes do Histórico', 'status', null, 'completed', ${at(-40, '21:00')}, null),
      (${q(uid)}, ${it['A Biblioteca Submersa']}, 'book', 'A Biblioteca Submersa', 'status', null, 'completed', ${at(-12, '09:00')}, null),
      (${q(uid)}, ${it['Diário de Bordo']}, 'book', 'Diário de Bordo', 'status', null, 'completed', ${at(-1, '08:30')}, null);
  `)
}

/** Alterações para a segunda sincronização: 4 mudanças, todas visíveis no feed. */
function change(uid) {
  sql(`
    update public.episode_watches set state = 'removed', removed_at = now(), removed_reason = 'undo'
     where user_id = ${q(uid)} and season = 1 and episode = 4
       and item_id = (select id from public.items where user_id = ${q(uid)} and title = 'Rua dos Correios');
    update public.items set end_date = ${q(day(-16))} where user_id = ${q(uid)} and title = 'O Último Farol';
    delete from public.playtime_sessions where user_id = ${q(uid)} and started_at = ${at(-15, '19:10')};
    update public.items set status = 'in_progress' where user_id = ${q(uid)} and title = 'Diário de Bordo';
  `)
}

function wipe(uids, { dataOnly = false } = {}) {
  const ids = uids.map(q).join(', ')
  if (!dataOnly) {
    sql(`
    delete from public.lp_pilot_users where user_id in (${ids});
    delete from public.lp_connections where user_id in (${ids});
    delete from public.lp_connection_requests where user_id in (${ids});`)
  }
  sql(`
    delete from public.activity_log where user_id in (${ids});
    delete from public.episode_watches where user_id in (${ids});
    delete from public.episode_actions where user_id in (${ids});
    delete from public.playtime_sessions where user_id in (${ids});
    delete from public.playtime_devices where user_id in (${ids});
    delete from public.items where user_id in (${ids});
    delete from public.games where created_by in (${ids});
  `)
}

async function deleteUser(id) {
  await fetch(`${base}/auth/v1/admin/users/${id}`, { method: 'DELETE', headers: admin })
}

/** Datas efetivas na hora de Lisboa, por tipo, como o feed as mostra. */
function dates(userId) {
  const uid = q(userId)
  const L = "at time zone 'Europe/Lisbon'"
  const dated = `rn = 1 and i.status = 'completed' and i.end_date ~ '^\\d{4}-\\d{2}-\\d{2}$'`
  const rows = sql(`
    select 'game.session' t, coalesce(i.title, g.title) title, to_char(s.started_at ${L}, 'YYYY-MM-DD HH24:MI') quando,
           'measured' base,
           (coalesce(s.duration_seconds, extract(epoch from s.ended_at - s.started_at)::int) / 60) || ' min' extra,
           case when coalesce(s.duration_seconds, extract(epoch from s.ended_at - s.started_at)::int) >= 300
                then 'sim' else 'não (menos de 5 min)' end aparece
      from public.playtime_sessions s
      left join public.items i on i.id = s.item_id
      left join public.games g on g.id = s.game_id
     where s.user_id = ${uid}
    union all
    select 'show.episode', i.title,
           coalesce(to_char(w.watched_at ${L}, 'YYYY-MM-DD HH24:MI'), to_char(w.watched_on, 'YYYY-MM-DD')),
           w.watched_basis || case when w.watched_on is not null then ' (dia)'
                                   when w.watched_basis = 'declared' then ' (hora)' else '' end,
           'T' || w.season || ' E' || w.episode || ' · ' || w.source,
           case when w.watched_basis not in ('marked_at', 'declared') or w.source not in ('app', 'widget', 'web') then 'não (importado)'
                when w.state = 'removed' then 'em removed' else 'sim' end
      from public.episode_watches w join public.items i on i.id = w.item_id
     where w.user_id = ${uid}
    union all
    select 'show.episodes', i.title, to_char(a.created_at ${L}, 'YYYY-MM-DD HH24:MI'), 'marked_at',
           a.delta::int || ' ep. · ' || coalesce(a.note, '') || case when a.field = 'episodes_rewatch' then ' · revisão' else '' end,
           case when a.watch_batch is null then 'sim' else 'não (espelha episódios individuais)' end
      from public.activity_log a join public.items i on i.id = a.item_id
     where a.user_id = ${uid} and a.field in ('episodes', 'episodes_rewatch')
    union all
    select i.category || '.completed', i.title,
           case when ${dated} then i.end_date else to_char(a.created_at ${L}, 'YYYY-MM-DD HH24:MI') end,
           case when ${dated} then 'declared (dia)' else 'marked_at' end,
           'marcado ' || to_char(a.created_at ${L}, 'YYYY-MM-DD HH24:MI'),
           'sim, se a data estiver no histórico'
      from (select a.*, row_number() over (partition by a.item_id order by a.created_at desc, a.id desc) rn
              from public.activity_log a
             where a.user_id = ${uid} and a.field = 'status' and a.note = 'completed') a
      join public.items i on i.id = a.item_id
    order by 1, 3;`)
  console.log(`Dados semeados a ${day()} (dias de Lisboa). Janela de 30 dias: from = hoje − 29; histórico aprovado: hoje − 30.`)
  console.log('| Tipo | Título | Data efetiva (Lisboa) | Base | Detalhe | No feed |')
  console.log('| --- | --- | --- | --- | --- | --- |')
  for (const r of rows) console.log(`| ${r.t} | ${r.title} | ${r.quando} | ${r.base} | ${r.extra} | ${r.aparece} |`)
}

const count = (events) => events.reduce((m, e) => ({ ...m, [e.type]: (m[e.type] ?? 0) + 1 }), {})

async function verify() {
  const u = await createUser('jointcheck')
  try {
    seed(u.id)
    sql(`insert into public.lp_pilot_users (user_id) values (${q(u.id)});`)
    const jwt = await signIn(u.email, u.password)
    sql(`delete from public.lp_rate_limits where key like 'start:%';`)
    const s = await http('/functions/v1/lp-connect/v1/start', { method: 'POST', body: { client: 'life_patterns', scopes: ['games', 'films', 'episodes', 'books'], detail: 'titles' } })
    const d = await http('/rest/v1/rpc/lp_request_decide', { method: 'POST', token: jwt, body: { p_code: s.json.user_code, p_approve: true, p_scopes: null, p_detail: null, p_history_days: 30, p_today: day() } })
    ok(d.json?.status === 'approved', 'aprovação na Vyllo (30 dias, tudo)')
    const t = await http('/functions/v1/lp-connect/v1/token', { method: 'POST', body: { device_code: s.json.device_code } })
    ok(t.status === 200 && !valid('TokenResponse', t.json), 'token → 200')
    const tok = t.json.access_token
    const window = `events?from=${day(-29)}&to=${day()}&tz=Europe/Lisbon`
    const feed = () => http(`/functions/v1/lp-feed/v1/${window}`, { token: tok })

    const e1 = await feed()
    ok(e1.status === 200 && !valid('EventsResponse', e1.json), '30 dias → 200 válido contra o esquema', valid('EventsResponse', e1.json ?? {}))
    const c1 = count(e1.json.events)
    for (const [type, n] of Object.entries(EXPECTED)) {
      if (type === 'removed') continue
      ok(c1[type] === n, `${type}: ${n}`, `veio ${c1[type] ?? 0}`)
    }
    ok(e1.json.removed.length === EXPECTED.removed, 'removed: 1 (episódio desmarcado)')
    ok(e1.json.events.every((e) => !['imported', 'unknown'].includes(e.date_basis) && e.confidence !== 'low'), 'nenhum evento imported, unknown ou low')
    ok(e1.json.events.every((e) => e.source !== 'app' || e.date_basis !== 'measured'), 'só o Playtime é measured')
    const declared = e1.json.events.filter((e) => e.date_basis === 'declared' && e.date_precision === 'second')
    ok(declared.length === 1 && declared[0].type === 'show.episode' && declared[0].ended_at === null && !('duration_seconds' in declared[0].details), 'episódio declarado com hora: second, sem fim nem duração (não é sessão medida)')
    const titles = new Set(e1.json.events.map((e) => e.item?.title))
    ok(!titles.has('Antes do Histórico'), 'nada antes do início do histórico')
    ok(titles.has('Pequena Oficina'), 'sessão sem item usa o nome do jogo')
    const body = e1.text
    ok(!/steam_import|trakt|PC de teste|"hours"/.test(body), 'nada de horas importadas, origem importada nem dispositivo')

    const e2 = await feed()
    ok(JSON.stringify(e2.json.events.map((e) => [e.id, e.version])) === JSON.stringify(e1.json.events.map((e) => [e.id, e.version])), 'ids e versões estáveis entre leituras')

    change(u.id)
    const e3 = await feed()
    const before = new Map(e1.json.events.map((e) => [e.id, e]))
    const after = new Map(e3.json.events.map((e) => [e.id, e]))
    ok(e3.json.removed.length === 2, 'depois das alterações: 2 removidos')
    ok(e3.json.events.length === e1.json.events.length - 2, 'menos 2 eventos (episódio desmarcado e sessão apagada)')
    const moved = [...after.values()].filter((e) => before.has(e.id) && before.get(e.id).version !== e.version)
    ok(moved.length === 2, 'mesmo id, versão nova: filme com data alterada e livro reaberto', `${moved.length}`)
    ok([...after.keys()].every((id) => before.has(id)), 'nenhum id novo na mesma ligação')

    const cid = (await http('/rest/v1/rpc/lp_connections', { method: 'POST', token: jwt, body: {} })).json[0].public_id
    const upd = await http('/rest/v1/rpc/lp_connection_update', { method: 'POST', token: jwt, body: { p_public_id: cid, p_scopes: ['games', 'episodes'], p_detail: 'basic', p_history_from: null } })
    ok(upd.json?.status === 'updated' && upd.json.revision === 2, 'reduzir permissões → revisão 2')
    const e4 = await feed()
    ok(e4.json.grant.revision === 2 && e4.json.events.every((e) => ['game', 'show'].includes(e.item?.category ?? e.type.split('.')[0]) && !e.item?.title), 'feed com a revisão 2: só jogos e episódios, sem títulos', valid('EventsResponse', e4.json))

    ok((await http('/rest/v1/rpc/lp_connection_revoke', { method: 'POST', token: jwt, body: { p_public_id: cid } })).json === true, 'desligar na Vyllo')
    ok((await feed()).json?.error === 'connection_revoked', 'logo a seguir → connection_revoked')
  } finally {
    wipe([u.id])
    await deleteUser(u.id)
    sql(`delete from public.lp_rate_limits where key like 'start:%' or key like 'events:%' or key like 'connection:%';`)
    const left = sql(`select (select count(*) from auth.users where email like 'vyllo-staging-lp-jointcheck-%')::int u,
                             (select count(*) from public.lp_pilot_users)::int p;`)[0]
    console.log(`  limpeza: contas de verificação ${left.u}, piloto ${left.p}`)
  }
}

if (mode === 'verify') {
  console.log(`Conta conjunta: verificação no staging ${ref}`)
  await verify()
  console.log(`\n${passed} ok, ${failed.length} falhas`)
  if (failed.length) process.exit(1)
} else if (mode === 'create') {
  if (existsSync(file)) throw new Error('o ficheiro já existe: apagar primeiro a conta anterior (delete)')
  const u = await createUser('joint')
  seed(u.id)
  writeFileSync(file, JSON.stringify({ ref, user_id: u.id, email: u.email, password: u.password, created_at: new Date().toISOString(), seeded_on: day() }, null, 2))
  const n = sql(`select count(*)::int n from public.items where user_id = ${q(u.id)};`)[0].n
  console.log(`conta criada: ${u.email} (${n} itens). Palavra-passe só no ficheiro. Não está no piloto.`)
} else {
  const acc = JSON.parse(readFileSync(file, 'utf8'))
  if (acc.ref !== ref) throw new Error('a conta é de outro projeto')
  const uid = q(acc.user_id)
  if (mode !== 'reseed') BASE = Date.parse(`${acc.seeded_on ?? acc.created_at.slice(0, 10)}T12:00:00Z`)
  if (mode === 'pilot') {
    sql(`insert into public.lp_pilot_users (user_id) values (${uid}) on conflict do nothing;`)
    const r = sql(`select (select count(*) from public.lp_pilot_users)::int total,
                          (select count(*) from public.lp_pilot_users where user_id = ${uid})::int conta;`)[0]
    console.log(`piloto: ${r.total} conta(s) no total; a conta fictícia ${r.conta ? 'está' : 'NÃO está'} na lista`)
  } else if (mode === 'unpilot') {
    sql(`delete from public.lp_pilot_users where user_id = ${uid};`)
    console.log('conta fora do piloto (conta e dados mantidos)')
  } else if (mode === 'reseed') {
    const active = sql(`select count(*)::int n from public.lp_connections where user_id = ${uid} and revoked_at is null;`)[0].n
    if (active) throw new Error('há uma ligação ativa: desligar primeiro')
    wipe([acc.user_id], { dataOnly: true })
    seed(acc.user_id)
    acc.seeded_on = day()
    writeFileSync(file, JSON.stringify(acc, null, 2))
    console.log(`dados recriados a partir de ${acc.seeded_on}`)
  } else if (mode === 'dates') {
    dates(acc.user_id)
  } else if (mode === 'change') {
    change(acc.user_id)
    console.log('alterações aplicadas: T1 E4 de Rua dos Correios desmarcado, O Último Farol com nova data, sessão de há 15 dias apagada, Diário de Bordo reaberto')
  } else {
    wipe([acc.user_id])
    await deleteUser(acc.user_id)
    console.log('conta apagada (dados, ligações e piloto)')
  }
}
