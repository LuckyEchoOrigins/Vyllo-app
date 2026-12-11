// Fixtures fictícias do contrato vyllo.activity.v1, para a Life Patterns.
//
//   node supabase/tests/lp_handoff/generate.ts <node_modules com ajv@8 e ajv-formats@3>
//
// Os eventos saem do mesmo buildEvent que o lp-feed usa (functions/_shared/lp.ts),
// a partir de linhas internas inventadas: ids, versões e o corte de "basic" são
// exatamente os do servidor. A chave HMAC, os tokens e os device codes são
// falsos (marcados EXAMPLE) e os títulos são inventados. Cada ficheiro é
// validado contra a definição do esquema congelado (lp_contract_v1.schema.json);
// se algum falhar, nada é escrito.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildEvent,
  CONTRACT,
  hmacKey,
  instant,
  type RawEvent,
  removedId,
} from '../../functions/_shared/lp.ts'

const here = dirname(fileURLToPath(import.meta.url))
const modules = process.argv[2]
if (!modules) throw new Error('uso: generate.ts <node_modules com ajv>')
const require = createRequire(join(modules, 'x.js'))
const Ajv = require('ajv/dist/2020').default ?? require('ajv/dist/2020')
const addFormats = require('ajv-formats').default ?? require('ajv-formats')
const ajv = new Ajv({ strict: false, allErrors: true })
addFormats(ajv)
ajv.addSchema(JSON.parse(readFileSync(join(here, '..', 'lp_contract_v1.schema.json'), 'utf8')))

/** Um valor com o formato certo e claramente falso. */
const fake = (prefix: string, word: string) =>
  prefix + (word + '_EXAMPLE_not_real_').repeat(4).slice(0, 43)

// Segredo HMAC fictício (no servidor, cada ligação tem o seu, aleatório).
const SECRET = '11'.repeat(32)
const SECRET_NEW_CONNECTION = '22'.repeat(32)
const CONNECTION_ID = 'cn_' + 'Ex4mpleConnection0001'.padEnd(22, 'x').slice(0, 22)
const NEW_CONNECTION_ID = 'cn_' + 'Ex4mpleConnection0002'.padEnd(22, 'x').slice(0, 22)

const grant = (over: Partial<Record<string, unknown>> = {}) => ({
  revision: 1,
  scopes: ['games', 'films', 'episodes', 'books'],
  detail: 'titles',
  history_from: '2026-11-11',
  updated_at: '2026-12-01T18:12:44Z',
  ...over,
})

// Linhas internas inventadas (os nomes internos nunca saem no feed).
const RAW: RawEvent[] = [
  {
    src: 'pt', src_id: 'a3f1c2e0-0000-4000-8000-000000000001', type: 'game.session',
    item_id: 101, category: 'game', title: 'Lanterna do Norte',
    occurred_at: '2026-12-09T20:14:03.512Z', ended_at: '2026-12-09T21:52:40.004Z', occurred_on: null,
    date_basis: 'measured', date_precision: 'second', recorded_at: '2026-12-09T21:53:10.870Z',
    grp: null, details: { duration_seconds: 5917 }, source: 'playtime', confidence: 'high',
  },
  {
    // Marcado como visto na app: o instante do toque.
    src: 'ew', src_id: 'b7e2d4a1-0000-4000-8000-000000000002', type: 'show.episode',
    item_id: 202, category: 'show', title: 'Maré Alta',
    occurred_at: '2026-12-10T22:41:07Z', ended_at: null, occurred_on: null,
    date_basis: 'marked_at', date_precision: 'action', recorded_at: '2026-12-10T22:41:07Z',
    grp: 'c0ffee00-0000-4000-8000-0000000000aa', details: { season: 2, episode: 5, rewatch: false },
    source: 'app', confidence: 'high',
  },
  {
    // Segundo episódio do mesmo toque (mesmo grupo).
    src: 'ew', src_id: 'b7e2d4a1-0000-4000-8000-000000000003', type: 'show.episode',
    item_id: 202, category: 'show', title: 'Maré Alta',
    occurred_at: '2026-12-10T22:41:07Z', ended_at: null, occurred_on: null,
    date_basis: 'marked_at', date_precision: 'action', recorded_at: '2026-12-10T22:41:07Z',
    grp: 'c0ffee00-0000-4000-8000-0000000000aa', details: { season: 2, episode: 6, rewatch: false },
    source: 'app', confidence: 'high',
  },
  {
    // Declarado com hora: "vi ontem às 21:30" (declared + second).
    src: 'ew', src_id: 'b7e2d4a1-0000-4000-8000-000000000004', type: 'show.episode',
    item_id: 203, category: 'show', title: 'Casa das Dunas',
    occurred_at: '2026-12-08T21:30:00Z', ended_at: null, occurred_on: null,
    date_basis: 'declared', date_precision: 'second', recorded_at: '2026-12-09T08:02:51Z',
    grp: null, details: { season: 1, episode: 3, rewatch: true }, source: 'app', confidence: 'medium',
  },
  {
    // Declarado só com o dia.
    src: 'ew', src_id: 'b7e2d4a1-0000-4000-8000-000000000005', type: 'show.episode',
    item_id: 203, category: 'show', title: 'Casa das Dunas',
    occurred_at: null, ended_at: null, occurred_on: '2026-12-07',
    date_basis: 'declared', date_precision: 'day', recorded_at: '2026-12-09T08:02:51Z',
    grp: null, details: { season: 1, episode: 2, rewatch: false }, source: 'app', confidence: 'medium',
  },
  {
    // Série mista: registo antigo agregado (+3 episódios), sem episódios individuais.
    src: 'al', src_id: '900113', type: 'show.episodes',
    item_id: 204, category: 'show', title: 'Rua dos Correios',
    occurred_at: '2026-11-20T19:05:12Z', ended_at: null, occurred_on: null,
    date_basis: 'marked_at', date_precision: 'action', recorded_at: '2026-11-20T19:05:12Z',
    grp: null, details: { episode_count: 3, last_label: 'T1 E6', rewatch: false },
    source: 'app', confidence: 'medium',
  },
  {
    // Filme concluído com a data de fim declarada.
    src: 'al', src_id: '900214', type: 'film.completed',
    item_id: 305, category: 'film', title: 'O Último Farol',
    occurred_at: null, ended_at: null, occurred_on: '2026-11-28',
    date_basis: 'declared', date_precision: 'day', recorded_at: '2026-11-29T10:44:02Z',
    grp: null, details: {}, source: 'app', confidence: 'medium',
  },
  {
    // Livro concluído sem data declarada: o instante em que foi marcado.
    src: 'al', src_id: '900377', type: 'book.completed',
    item_id: 406, category: 'book', title: 'Cartas de Inverno',
    occurred_at: '2026-12-03T23:10:40Z', ended_at: null, occurred_on: null,
    date_basis: 'marked_at', date_precision: 'action', recorded_at: '2026-12-03T23:10:40Z',
    grp: null, details: {}, source: 'app', confidence: 'medium',
  },
]

const REMOVED = [{ src_id: 'b7e2d4a1-0000-4000-8000-0000000000ff', removed_at: '2026-12-10T09:15:33.201Z' }]

async function events(
  secret: string,
  connectionId: string,
  g: ReturnType<typeof grant>,
  raws: RawEvent[],
  window: { from: string; to: string; tz: string; effective_from: string },
  removed = REMOVED,
) {
  const key = await hmacKey(secret)
  const scope = (r: RawEvent) =>
    ({ 'game.session': 'games', 'show.episode': 'episodes', 'show.episodes': 'episodes',
       'film.completed': 'films', 'book.completed': 'books' } as const)[r.type]
  const inWindow = raws.filter((r) => (g.scopes as string[]).includes(scope(r)))
  return {
    contract: CONTRACT,
    status: 'complete',
    connection_id: connectionId,
    generated_at: '2026-12-11T10:05:00Z',
    grant: g,
    window,
    events: await Promise.all(inWindow.map((r) => buildEvent(r, key, g.detail as 'titles' | 'basic'))),
    removed: await Promise.all(
      removed.map(async (x) => ({ id: await removedId(key, x.src_id), removed_at: instant(x.removed_at)! })),
    ),
  }
}

const error = (code: string, extra: Record<string, number> = {}) => ({ contract: CONTRACT, error: code, ...extra })

type Fixture = {
  file: string
  endpoint: string
  status: number
  headers?: Record<string, string>
  def: string
  note: string
  body: unknown
}

const WINDOW = { from: '2026-11-12', to: '2026-12-11', tz: 'Europe/Lisbon', effective_from: '2026-11-12' }
const fixtures: Fixture[] = []
const add = (f: Fixture) => fixtures.push(f)

// ── lp-connect ───────────────────────────────────────────────────────────────
add({
  file: 'connect/start_request.json', endpoint: 'POST /lp-connect/v1/start', status: 0, def: 'StartRequest',
  note: 'Corpo do pedido. A Life Patterns pede; o utilizador pode dar menos na Vyllo.',
  body: { client: 'life_patterns', scopes: ['games', 'films', 'episodes', 'books'], detail: 'titles' },
})
add({
  file: 'connect/start_200.json', endpoint: 'POST /lp-connect/v1/start', status: 200, def: 'StartResponse',
  note: 'Mostrar user_code ao utilizador. device_code fica só na Life Patterns (nunca se mostra).',
  body: { contract: CONTRACT, user_code: 'KTRV-BQXM', device_code: fake('dc_', 'device'), expires_in: 600, interval: 5 },
})
add({
  file: 'connect/start_400_invalid_request.json', endpoint: 'POST /lp-connect/v1/start', status: 400,
  def: 'ErrorResponse', note: 'client, scopes ou detail inválidos, ou corpo com mais de 4 KB.',
  body: error('invalid_request'),
})
add({
  file: 'connect/start_429_rate_limited.json', endpoint: 'POST /lp-connect/v1/start', status: 429,
  headers: { 'Retry-After': '1800' }, def: 'ErrorResponse',
  note: '10 pedidos por hora por IP, ou demasiados pedidos pendentes no total.',
  body: error('rate_limited', { retry_after: 1800 }),
})
add({
  file: 'connect/token_request.json', endpoint: 'POST /lp-connect/v1/token', status: 0, def: 'TokenRequest',
  note: 'Corpo do pedido, repetido de interval em interval segundos.',
  body: { device_code: fake('dc_', 'device') },
})
for (const [code, note] of [
  ['authorization_pending', 'O utilizador ainda não decidiu. Tentar de novo depois de interval.'],
  ['slow_down', 'Pedido antes de passarem 5 s. Aumentar o intervalo em 5 s (RFC 8628).'],
  ['access_denied', 'O utilizador recusou na Vyllo. Parar.'],
  ['expired_token', 'Código expirado (10 min), já usado, ou device_code desconhecido. Pedir novo start.'],
] as const) {
  add({ file: `connect/token_400_${code}.json`, endpoint: 'POST /lp-connect/v1/token', status: 400, def: 'ErrorResponse', note, body: error(code) })
}
add({
  file: 'connect/token_200.json', endpoint: 'POST /lp-connect/v1/token', status: 200, def: 'TokenResponse',
  note: 'Uma única vez. Guardar access_token no armazenamento seguro; o grant é o que o utilizador deu (aqui: sem filmes, 30 dias).',
  body: {
    contract: CONTRACT,
    access_token: fake('vlp_', 'token'),
    token_type: 'Bearer',
    connection_id: CONNECTION_ID,
    idle_expiry_days: 180,
    grant: grant({ scopes: ['games', 'episodes', 'books'], updated_at: '2026-12-11T10:04:31Z' }),
  },
})

// ── lp-feed: connection ──────────────────────────────────────────────────────
add({
  file: 'feed/connection_200.json', endpoint: 'GET /lp-feed/v1/connection', status: 200, def: 'ConnectionResponse',
  note: 'Para descobrir mudanças de permissão (grant.revision) sem pedir eventos.',
  body: {
    contract: CONTRACT, connection_id: CONNECTION_ID, status: 'active',
    created_at: '2026-12-01T18:12:44Z', last_used_at: '2026-12-11T10:05:00Z',
    expires_if_unused_at: '2027-06-09T10:05:00Z', grant: grant(),
  },
})

// ── lp-feed: events ──────────────────────────────────────────────────────────
add({
  file: 'feed/events_200_titles.json', endpoint: 'GET /lp-feed/v1/events?from=2026-11-12&to=2026-12-11&tz=Europe/Lisbon',
  status: 200, def: 'EventsResponse',
  note: 'Os 5 tipos, com títulos. Inclui um episódio declarado com hora, uma série mista (agregado antigo) e um evento removido.',
  body: await events(SECRET, CONNECTION_ID, grant(), RAW, WINDOW),
})
add({
  file: 'feed/events_200_basic.json', endpoint: 'GET /lp-feed/v1/events?from=2026-11-12&to=2026-12-11&tz=Europe/Lisbon',
  status: 200, def: 'EventsResponse',
  note: 'As mesmas linhas com detail=basic: sem títulos, sem temporada/episódio nem last_label. Os ids não mudam; as versões sim.',
  body: await events(SECRET, CONNECTION_ID, grant({ revision: 3, detail: 'basic', updated_at: '2026-12-11T09:00:00Z' }), RAW, WINDOW),
})
add({
  file: 'feed/events_200_effective_from.json',
  endpoint: 'GET /lp-feed/v1/events?from=2026-11-12&to=2026-12-11&tz=Europe/Lisbon', status: 200, def: 'EventsResponse',
  note: 'history_from depois de from: effective_from mostra o primeiro dia realmente coberto. Nada antes de 2026-12-01.',
  body: await events(
    SECRET, CONNECTION_ID,
    grant({ revision: 4, history_from: '2026-12-01', updated_at: '2026-12-11T09:30:00Z' }),
    RAW.filter((r) => (r.occurred_on ?? r.occurred_at!.slice(0, 10)) >= '2026-12-01'),
    { ...WINDOW, effective_from: '2026-12-01' }, [],
  ),
})
add({
  file: 'feed/events_200_empty.json', endpoint: 'GET /lp-feed/v1/events?from=2026-12-11&to=2026-12-11&tz=Europe/Lisbon',
  status: 200, def: 'EventsResponse',
  note: 'Dia sem atividade: resposta completa e vazia (não é uma falha).',
  body: await events(SECRET, CONNECTION_ID, grant(), [], { from: '2026-12-11', to: '2026-12-11', tz: 'Europe/Lisbon', effective_from: '2026-12-11' }, []),
})
add({
  file: 'feed/events_200_new_connection.json',
  endpoint: 'GET /lp-feed/v1/events?from=2026-11-12&to=2026-12-11&tz=Europe/Lisbon', status: 200, def: 'EventsResponse',
  note: 'As mesmas linhas numa ligação nova: ids e refs diferentes. Nunca deduplicar por título e data.',
  body: await events(SECRET_NEW_CONNECTION, NEW_CONNECTION_ID, grant({ updated_at: '2026-12-11T11:00:00Z' }), RAW, WINDOW, []),
})

// ── Erros do feed ────────────────────────────────────────────────────────────
for (const [file, status, code, note, extra, headers] of [
  ['feed/events_400_invalid_request.json', 400, 'invalid_request', 'Falta from, to ou tz.', {}, undefined],
  ['feed/events_400_invalid_window.json', 400, 'invalid_window', 'Data mal escrita ou to antes de from.', {}, undefined],
  ['feed/events_400_invalid_tz.json', 400, 'invalid_tz', 'tz tem de ser IANA (Europe/Lisbon). UTC+1, GMT+0 ou +01:00 são recusados.', {}, undefined],
  ['feed/events_422_window_too_long.json', 422, 'window_too_long', 'Mais de 31 dias (inclusive).', { max_days: 31 }, undefined],
  ['feed/events_422_too_many_events.json', 422, 'too_many_events', 'Mais de 1000 eventos em vários dias: pedir janelas menores (nada é cortado).', { max_events: 1000 }, undefined],
  ['feed/events_422_day_too_large.json', 422, 'day_too_large', 'Mais de 5000 eventos num só dia: não há forma de pedir menos; tratar como falha desse dia.', { max_events: 5000 }, undefined],
  ['feed/401_invalid_token.json', 401, 'invalid_token', 'Token em falta, mal formado ou desconhecido (incluindo tokens de sessão Vyllo).', {}, undefined],
  ['feed/401_connection_revoked.json', 401, 'connection_revoked', 'Desligada (na Vyllo ou na Life Patterns) ou conta apagada. Purgar os dados da Vyllo.', {}, undefined],
  ['feed/401_connection_expired.json', 401, 'connection_expired', 'Sem uso há 180 dias. Purgar e pedir nova ligação.', {}, undefined],
  ['feed/429_rate_limited.json', 429, 'rate_limited', 'events: 30/min e 120/h; connection: 120/h. Esperar Retry-After.', { retry_after: 42 }, { 'Retry-After': '42' }],
  ['feed/404_not_found.json', 404, 'not_found', 'Caminho desconhecido.', {}, undefined],
  ['feed/405_method_not_allowed.json', 405, 'method_not_allowed', 'lp-feed só aceita GET; lp-connect só POST.', {}, undefined],
  ['feed/503_unavailable.json', 503, 'unavailable', 'Falha temporária da Vyllo. Tentar mais tarde; não apagar nada.', {}, undefined],
] as const) {
  add({ file, endpoint: 'GET /lp-feed/v1/*', status, def: 'ErrorResponse', note, body: error(code, extra), headers })
}

// ── Mudanças de permissão (o mesmo connection, revisões seguidas) ────────────
const steps = [
  ['permissions/rev1_initial.json', grant(), 'Aprovado: tudo, com títulos, desde 2026-11-11.'],
  ['permissions/rev2_without_films.json', grant({ revision: 2, scopes: ['games', 'episodes', 'books'], updated_at: '2026-12-05T08:00:00Z' }),
    'Filmes retirados: purgar os filmes guardados e deixar de os pedir.'],
  ['permissions/rev3_basic.json', grant({ revision: 3, scopes: ['games', 'episodes', 'books'], detail: 'basic', updated_at: '2026-12-11T09:00:00Z' }),
    'Passou a basic: apagar os títulos (e temporada/episódio) guardados em cache; voltar a pedir a janela.'],
  ['permissions/rev4_history.json', grant({ revision: 4, scopes: ['games', 'episodes', 'books'], detail: 'basic', history_from: '2026-12-01', updated_at: '2026-12-11T09:30:00Z' }),
    'Histórico encurtado: apagar o que for anterior a 2026-12-01.'],
] as const
for (const [file, g, note] of steps) {
  add({
    file, endpoint: 'GET /lp-feed/v1/connection', status: 200, def: 'ConnectionResponse', note,
    body: {
      contract: CONTRACT, connection_id: CONNECTION_ID, status: 'active',
      created_at: '2026-12-01T18:12:44Z', last_used_at: '2026-12-11T10:05:00Z',
      expires_if_unused_at: '2027-06-09T10:05:00Z', grant: g,
    },
  })
}

// ── Exemplo isolado: episódio declarado com hora ─────────────────────────────
const declared = (await events(SECRET, CONNECTION_ID, grant(), [RAW[3]], WINDOW, [])).events[0]
add({
  file: 'feed/event_show_episode_declared_second.json', endpoint: '(um elemento de events[])', status: 0, def: 'event',
  note: 'date_basis declared com date_precision second: o utilizador indicou dia e hora. confidence medium.',
  body: declared,
})

// ── Validar tudo e só depois escrever ────────────────────────────────────────
const failures: string[] = []
for (const f of fixtures) {
  const validate = ajv.getSchema(`${CONTRACT}#/$defs/${f.def}`)
  if (!validate) throw new Error(`definição em falta: ${f.def}`)
  if (!validate(f.body)) failures.push(`${f.file}: ${ajv.errorsText(validate.errors)}`)
  const text = JSON.stringify(f.body)
  for (const forbidden of ['service_role', 'eyJ']) {
    if (text.includes(forbidden)) failures.push(`${f.file}: contém ${forbidden}`)
  }
}
if (failures.length) {
  console.error(failures.join('\n'))
  process.exit(1)
}

const out = join(here, 'fixtures')
rmSync(out, { recursive: true, force: true })
for (const f of fixtures) {
  mkdirSync(dirname(join(out, f.file)), { recursive: true })
  writeFileSync(join(out, f.file), JSON.stringify(f.body, null, 2) + '\n')
}
writeFileSync(
  join(out, 'index.json'),
  JSON.stringify(
    fixtures.map(({ file, endpoint, status, headers, def, note }) => ({
      file, endpoint, http_status: status || null, headers: headers ?? null, schema: `#/$defs/${def}`, note,
    })),
    null, 2,
  ) + '\n',
)
console.log(`${fixtures.length} fixtures válidas contra o esquema congelado → ${out}`)
