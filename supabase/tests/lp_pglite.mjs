// Testes das migrações Vyllo × Life Patterns (supabase/pending/20261206*) num
// PostgreSQL isolado em memória (PGlite), nunca numa base real.
//
//   cd <pasta temporaria> && npm i @electric-sql/pglite@0.4.6
//   node <repo>/supabase/tests/lp_pglite.mjs <pasta temporaria>/node_modules
//
// O preâmbulo imita o mínimo do Supabase e as colunas de produção usadas pelo
// feed (items, activity_log, episode_watches, playtime_sessions, games).

import { readFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(join(process.argv[2] ?? join(here, 'node_modules'), 'x.js'))
const { PGlite } = await import(pathToFileURL(require.resolve('@electric-sql/pglite')).href)

const preamble = `
create schema auth;
create table auth.users (id uuid primary key);
create function auth.uid() returns uuid language sql stable
  as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create role anon; create role authenticated; create role service_role;
grant usage on schema public to anon, authenticated, service_role;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
-- Como no Supabase: privilégios por omissão nas tabelas novas do schema public.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;

create table public.items (
  id bigserial primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  title text not null default '', category text not null, status text,
  start_date text, end_date text);
create table public.activity_log (
  id bigserial primary key, user_id uuid, item_id bigint references public.items (id) on delete set null,
  category text, title text, field text, delta real, note text,
  created_at timestamptz default now(), watch_batch uuid);
alter table public.items enable row level security;
alter table public.activity_log enable row level security;
create policy "own items" on public.items for all to public using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own log" on public.activity_log for all to public using (user_id = auth.uid()) with check (user_id = auth.uid());
create table public.games (id uuid primary key default gen_random_uuid(), title text not null);
create table public.playtime_sessions (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users (id) on delete cascade,
  device_id uuid not null default gen_random_uuid(), game_id uuid not null references public.games (id),
  source text not null default 'process', started_at timestamptz not null, ended_at timestamptz not null,
  duration_seconds integer, end_reason text not null default 'exit', steam_credit_seconds integer not null default 0,
  received_at timestamptz not null default now(), item_id bigint references public.items (id) on delete set null);
create table public.episode_watches (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  item_id bigint not null references public.items (id) on delete cascade,
  season smallint not null, episode smallint not null,
  watched_at timestamptz, watched_on date, watched_basis text not null,
  recorded_at timestamptz not null default now(), source text not null,
  rewatch boolean not null default false, batch_id uuid not null,
  state text not null default 'active', removed_at timestamptz, removed_reason text);
`

const read = (f) => readFileSync(join(here, '../pending', f), 'utf8')
const db = new PGlite()
await db.exec(preamble)
for (const f of ['20261206000000_lp_connections.sql', '20261206000001_lp_indexes.sql', '20261206000002_lp_events.sql']) {
  await db.exec(read(f))
}

let passed = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok  ${name}`)
  } catch (error) {
    failures.push(name)
    console.log(`  FAIL ${name}\n       ${error.message}`)
  }
}
const eq = (a, b, msg = '') => {
  const [x, y] = [JSON.stringify(a), JSON.stringify(b)]
  if (x !== y) throw new Error(`${msg} esperado ${y}, veio ${x}`)
}
const ok = (cond, msg) => { if (!cond) throw new Error(msg) }
const q = async (sql, params) => (await db.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
const throwsLike = async (sql, pattern, params) => {
  try {
    await db.query(sql, params)
  } catch (e) {
    if (pattern.test(e.message)) return
    throw new Error(`erro inesperado: ${e.message}`)
  }
  throw new Error(`devia falhar: ${pattern}`)
}
async function as(user, fn) {
  await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${user}', false);`)
  try {
    return await fn()
  } finally {
    await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);`)
  }
}
async function asAnon(fn) {
  await db.exec(`set role anon;`)
  try {
    return await fn()
  } finally {
    await db.exec(`reset role;`)
  }
}
const sha = (s) => createHash('sha256').update(s).digest('hex')
const crock = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const newCode = () => Array.from(randomBytes(8), (b) => crock[b & 31]).join('').replace(/^(.{4})/, '$1-')
const codeHash = (c) => sha('lp-code:' + c.replace(/[^A-Za-z0-9]/g, '').toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1'))

const A = '00000000-0000-0000-0000-00000000000a'
const B = '00000000-0000-0000-0000-00000000000b'
const C = '00000000-0000-0000-0000-00000000000c'
await db.exec(`insert into auth.users values ('${A}'), ('${B}'), ('${C}');
  insert into public.lp_pilot_users (user_id) values ('${A}'), ('${B}');`)

/** Fluxo completo como as Edge Functions: start → aprovar → token. */
async function connect(user, { scopes = ['games', 'films', 'episodes', 'books'], detail = 'titles', grantScopes, grantDetail, history = 0 } = {}) {
  const code = newCode()
  const dc = 'dc_' + randomBytes(32).toString('base64url')
  const token = 'vlp_' + randomBytes(32).toString('base64url')
  eq((await one(`select public.lp_request_create($1, $2, $3, $4, $5) r`, [sha(dc), codeHash(code), scopes, detail, 'ip-' + randomBytes(4).toString('hex')])).r.status, 'created')
  const d = await as(user, () => one(`select public.lp_request_decide($1, true, $2, $3, $4) r`, [code, grantScopes ?? null, grantDetail ?? null, history]))
  eq(d.r.status, 'approved', 'decide')
  const c = await one(`select public.lp_request_claim($1, $2) r`, [sha(dc), sha(token)])
  eq(c.r.status, 'approved', 'claim')
  const conn = await one(`select id from public.lp_connections where token_hash = $1`, [sha(token)])
  return { code, dc, token, hash: sha(token), id: conn.id, publicId: c.r.connection_id, grant: c.r.grant }
}
const events = async (conn, from, to, tz = 'UTC', max = 1000) =>
  (await one(`select public.lp_events_raw($1, $2, $3, $4, $5) r`, [conn, from, to, tz, max])).r

console.log('Life Patterns: migrações em PGlite')

// ── 1. Permissões da plataforma ─────────────────────────────────────────────
await check('anon e authenticated não leem nem escrevem nas tabelas lp_*', async () => {
  for (const t of ['lp_connections', 'lp_connection_requests', 'lp_code_attempts', 'lp_rate_limits', 'lp_revoked_tokens', 'lp_pilot_users']) {
    await as(A, () => throwsLike(`select * from public.${t}`, /permission denied/))
    await asAnon(() => throwsLike(`select * from public.${t}`, /permission denied/))
  }
  await as(A, () => throwsLike(`insert into public.lp_pilot_users (user_id) values ('${C}')`, /permission denied/))
})

await check('funções do servidor fechadas a anon e authenticated', async () => {
  for (const sql of [
    `select public.lp_session('x', 'events')`,
    `select public.lp_request_claim('x', 'y')`,
    `select public.lp_request_create('a', 'b', array['games'], 'titles', 'ip')`,
    `select public.lp_events_raw(gen_random_uuid(), current_date, current_date, 'UTC', 10)`,
    `select public.lp_revoke_token('x')`,
    `select public.lp_rate_hit('k', 60, 1)`,
  ]) {
    await as(A, () => throwsLike(sql, /permission denied/))
    await asAnon(() => throwsLike(sql, /permission denied/))
  }
})

await check('funções da app: só authenticated', async () => {
  await asAnon(() => throwsLike(`select public.lp_request_preview('X')`, /permission denied/))
  await asAnon(() => throwsLike(`select * from public.lp_connections()`, /permission denied/))
  const r = await as(A, () => one(`select public.lp_request_preview('AAAA-AAAA') r`))
  eq(r.r.status, 'invalid_code')
})

// ── 2. Ligação ──────────────────────────────────────────────────────────────
await check('piloto: uma conta fora da lista não vê nem aprova códigos', async () => {
  const r = await as(C, () => one(`select public.lp_request_preview('AAAA-AAAA') r`))
  eq(r.r.status, 'not_available')
  const d = await as(C, () => one(`select public.lp_request_decide('AAAA-AAAA', true) r`))
  eq(d.r.status, 'not_available')
})

await check('fluxo completo: pendente → aprovado → token uma única vez', async () => {
  const code = newCode()
  const dc = 'dc_' + randomBytes(32).toString('base64url')
  await one(`select public.lp_request_create($1, $2, array['games','episodes'], 'titles', 'ip-x')`, [sha(dc), codeHash(code)])
  eq((await one(`select public.lp_request_claim($1, 'h1') r`, [sha(dc)])).r.status, 'authorization_pending')
  eq((await one(`select public.lp_request_claim($1, 'h1') r`, [sha(dc)])).r.status, 'slow_down')
  const p = await as(A, () => one(`select public.lp_request_preview($1) r`, [code.toLowerCase().replace('-', ' ')]))
  eq([p.r.status, p.r.scopes, p.r.detail], ['found', ['games', 'episodes'], 'titles'])
  eq((await as(A, () => one(`select public.lp_request_decide($1, true, array['games'], 'basic', 30) r`, [code]))).r.status, 'approved')
  await db.query(`update public.lp_connection_requests set last_poll_at = null where device_code_hash = $1`, [sha(dc)])
  const c = (await one(`select public.lp_request_claim($1, $2) r`, [sha(dc), sha('tok-flow')])).r
  eq(c.status, 'approved')
  ok(/^cn_[A-Za-z0-9_-]{22}$/.test(c.connection_id), 'connection_id')
  eq([c.grant.revision, c.grant.scopes, c.grant.detail], [1, ['games'], 'basic'])
  eq(c.grant.history_from, (await one(`select to_char((now() at time zone 'UTC')::date - 30, 'YYYY-MM-DD') d`)).d)
  await db.query(`update public.lp_connection_requests set last_poll_at = null where device_code_hash = $1`, [sha(dc)])
  eq((await one(`select public.lp_request_claim($1, 'h2') r`, [sha(dc)])).r.status, 'expired_token')
  eq((await one(`select count(*)::int n from public.lp_connections where token_hash = 'h2'`)).n, 0)
})

await check('recusar; código expirado; device_code desconhecido', async () => {
  const code = newCode()
  const dc = 'dc_' + randomBytes(32).toString('base64url')
  await one(`select public.lp_request_create($1, $2, array['games'], 'titles', 'ip-y')`, [sha(dc), codeHash(code)])
  eq((await as(A, () => one(`select public.lp_request_decide($1, false) r`, [code]))).r.status, 'denied')
  eq((await one(`select public.lp_request_claim($1, 'h') r`, [sha(dc)])).r.status, 'access_denied')
  eq((await as(A, () => one(`select public.lp_request_decide($1, true) r`, [code]))).r.status, 'invalid_code')

  const code2 = newCode()
  const dc2 = 'dc_' + randomBytes(32).toString('base64url')
  await one(`select public.lp_request_create($1, $2, array['games'], 'titles', 'ip-y')`, [sha(dc2), codeHash(code2)])
  await db.query(`update public.lp_connection_requests set expires_at = now() - interval '1 second' where device_code_hash = $1`, [sha(dc2)])
  eq((await as(A, () => one(`select public.lp_request_decide($1, true) r`, [code2]))).r.status, 'invalid_code')
  eq((await one(`select public.lp_request_claim($1, 'h') r`, [sha(dc2)])).r.status, 'expired_token')
  eq((await one(`select public.lp_request_claim('nunca-existiu', 'h') r`)).r.status, 'expired_token')
  await db.query(`delete from public.lp_code_attempts`)
})

await check('aprovação só pode tirar: categorias, detalhe e histórico inválidos', async () => {
  const code = newCode()
  const dc = 'dc_' + randomBytes(32).toString('base64url')
  await one(`select public.lp_request_create($1, $2, array['games'], 'basic', 'ip-z')`, [sha(dc), codeHash(code)])
  for (const [scopes, detail, days] of [[['films'], null, 0], [['games'], 'titles', 0], [['games'], null, 7], [[], null, 0], [['games', 'games'], null, 0]]) {
    const r = await as(A, () => one(`select public.lp_request_decide($1, true, $2, $3, $4) r`, [code, scopes, detail, days]))
    eq(r.r.status, 'invalid_grant', JSON.stringify([scopes, detail, days]))
  }
})

await check('5 códigos errados em 15 min bloqueiam a conta', async () => {
  await db.query(`delete from public.lp_code_attempts`)
  for (let i = 0; i < 5; i++) eq((await as(B, () => one(`select public.lp_request_preview('ZZZZ-ZZZZ') r`))).r.status, 'invalid_code')
  eq((await as(B, () => one(`select public.lp_request_preview('ZZZZ-ZZZZ') r`))).r.status, 'rate_limited')
  await db.query(`update public.lp_code_attempts set attempted_at = now() - interval '16 minutes'`)
  eq((await as(B, () => one(`select public.lp_request_preview('ZZZZ-ZZZZ') r`))).r.status, 'invalid_code')
  await db.query(`delete from public.lp_code_attempts`)
})

await check('start: 10 por hora por IP; âmbito inválido recusado', async () => {
  for (let i = 0; i < 10; i++) {
    eq((await one(`select public.lp_request_create($1, $2, array['games'], 'titles', 'ip-rate') r`, ['d' + i, 'u' + i])).r.status, 'created')
  }
  const r = (await one(`select public.lp_request_create('d10', 'u10', array['games'], 'titles', 'ip-rate') r`)).r
  eq(r.status, 'rate_limited')
  ok(r.retry_after > 0 && r.retry_after <= 3600, 'retry_after')
  eq((await one(`select public.lp_request_create('dx', 'ux', array['notes'], 'titles', 'ip-other') r`)).r.status, 'invalid_request')
})

await check('máximo de 5 ligações ativas por conta', async () => {
  for (let i = 0; i < 4; i++) await connect(B)
  // A conta B já tem 4 aqui; a 5.ª passa, a 6.ª é recusada na aprovação.
  await connect(B)
  const code = newCode()
  await one(`select public.lp_request_create($1, $2, array['games'], 'titles', 'ip-max')`, ['dmax', codeHash(code)])
  eq((await as(B, () => one(`select public.lp_request_decide($1, true) r`, [code]))).r.status, 'too_many_connections')
  await db.query(`update public.lp_connections set revoked_at = now(), revoked_by = 'user' where user_id = $1`, [B])
})

// ── 3. Sessão, revogação e expiração ────────────────────────────────────────
const connA = await connect(A)

await check('sessão: token válido, desconhecido, revogado e expirado', async () => {
  const s = (await one(`select public.lp_session($1, 'connection') r`, [connA.hash])).r
  eq([s.status, s.connection_id, s.grant.revision], ['ok', connA.publicId, 1])
  ok(/^[0-9a-f]{64}$/.test(s.ref_secret), 'ref_secret')
  eq((await one(`select public.lp_session('nao-existe', 'connection') r`)).r.status, 'invalid_token')
  const other = await connect(A)
  eq((await as(A, () => one(`select public.lp_connection_revoke($1) r`, [other.publicId]))).r, true)
  eq((await one(`select public.lp_session($1, 'connection') r`, [other.hash])).r.status, 'connection_revoked')
  const old = await connect(A)
  await db.query(`update public.lp_connections set last_used_at = now() - interval '181 days' where id = $1`, [old.id])
  eq((await one(`select public.lp_session($1, 'connection') r`, [old.hash])).r.status, 'connection_expired')
  await db.query(`update public.lp_connections set revoked_at = now(), revoked_by = 'user' where id = $1`, [old.id])
})

await check('revogação pela Life Patterns: idempotente; outra conta não revoga', async () => {
  const x = await connect(A)
  eq((await as(B, () => one(`select public.lp_connection_revoke($1) r`, [x.publicId]))).r, false)
  await one(`select public.lp_revoke_token($1)`, [x.hash])
  await one(`select public.lp_revoke_token($1)`, [x.hash])
  await one(`select public.lp_revoke_token('desconhecido')`)
  const row = await one(`select revoked_by from public.lp_connections where id = $1`, [x.id])
  eq(row.revoked_by, 'client')
  eq((await one(`select public.lp_events_raw($1, current_date, current_date, 'UTC', 10) r`, [x.id])).r.status, 'connection_revoked')
})

await check('conta apagada: ligações apagadas, o token responde connection_revoked', async () => {
  const D = '00000000-0000-0000-0000-00000000000d'
  await db.exec(`insert into auth.users values ('${D}'); insert into public.lp_pilot_users values ('${D}')`)
  const x = await connect(D)
  await db.query(`delete from auth.users where id = $1`, [D])
  eq((await one(`select count(*)::int n from public.lp_connections where user_id = $1`, [D])).n, 0)
  eq((await one(`select public.lp_session($1, 'events') r`, [x.hash])).r.status, 'connection_revoked')
})

await check('limites do feed: 30 por minuto em events', async () => {
  const x = await connect(A)
  for (let i = 0; i < 30; i++) eq((await one(`select public.lp_session($1, 'events') r`, [x.hash])).r.status, 'ok')
  const r = (await one(`select public.lp_session($1, 'events') r`, [x.hash])).r
  eq(r.status, 'rate_limited')
  ok(r.retry_after >= 1 && r.retry_after <= 60, 'retry_after')
  eq((await one(`select public.lp_session($1, 'connection') r`, [x.hash])).r.status, 'ok')
  await db.query(`update public.lp_connections set revoked_at = now(), revoked_by = 'user' where id = $1`, [x.id])
})

await check('grant: revisão sobe 1 por mudança real; outra conta não muda', async () => {
  const x = await connect(A)
  eq((await as(A, () => one(`select public.lp_connection_update($1, array['books','games']) r`, [x.publicId]))).r, { status: 'updated', revision: 2 })
  eq((await as(A, () => one(`select public.lp_connection_update($1, array['games','books']) r`, [x.publicId]))).r, { status: 'unchanged', revision: 2 })
  eq((await as(A, () => one(`select public.lp_connection_update($1, null, 'basic') r`, [x.publicId]))).r, { status: 'updated', revision: 3 })
  eq((await as(A, () => one(`select public.lp_connection_update($1, array['notes']) r`, [x.publicId]))).r.status, 'invalid_grant')
  eq((await as(B, () => one(`select public.lp_connection_update($1, array['films']) r`, [x.publicId]))).r.status, 'not_found')
  const g = (await one(`select public.lp_session($1, 'connection') r`, [x.hash])).r.grant
  eq([g.revision, g.scopes, g.detail], [3, ['games', 'books'], 'basic'])
  const list = await as(A, () => q(`select public_id, grant_revision from public.lp_connections()`))
  ok(list.some((l) => l.public_id === x.publicId && l.grant_revision === 3), 'lista')
  ok(!JSON.stringify(list).includes('token') && !JSON.stringify(list).includes('secret'), 'sem segredos')
  await db.query(`update public.lp_connections set revoked_at = now(), revoked_by = 'user' where id = $1`, [x.id])
})

// ── 4. Acontecimentos ───────────────────────────────────────────────────────
// Dados de A (e de B, que nunca podem aparecer a A).
await db.exec(`
insert into public.games (id, title) values ('10000000-0000-0000-0000-000000000001', 'Jogo Detetado');
insert into public.items (id, user_id, title, category, status, end_date) values
  (1, '${A}', 'Lanterna do Farol', 'game', 'in_progress', null),
  (2, '${A}', 'Estação Norte', 'show', 'in_progress', null),
  (3, '${A}', 'O Último Comboio', 'film', 'completed', '2026-12-03'),
  (4, '${A}', 'Mapas de Sal', 'book', 'completed', ''),
  (5, '${A}', 'Filme Revisto', 'film', 'completed', '2026-02-30'),
  (6, '${A}', 'Filme Reaberto', 'film', 'in_progress', '2026-12-02'),
  (9, '${B}', 'Segredo de B', 'film', 'completed', '2026-12-03');
insert into public.playtime_sessions (user_id, game_id, item_id, started_at, ended_at, duration_seconds, received_at) values
  ('${A}', '10000000-0000-0000-0000-000000000001', 1, '2026-12-03 20:12:00+00', '2026-12-03 21:47:30+00', 5730, '2026-12-03 21:48:02+00'),
  ('${A}', '10000000-0000-0000-0000-000000000001', 1, '2026-12-03 10:00:00+00', '2026-12-03 10:04:59+00', 299, now()),
  ('${A}', '10000000-0000-0000-0000-000000000001', null, '2026-12-04 23:30:00+00', '2026-12-05 00:30:00+00', 3600, now()),
  ('${B}', '10000000-0000-0000-0000-000000000001', null, '2026-12-03 20:00:00+00', '2026-12-03 21:00:00+00', 3600, now());
insert into public.episode_watches (user_id, item_id, season, episode, watched_at, watched_on, watched_basis, source, batch_id, state, removed_at, removed_reason, rewatch) values
  ('${A}', 2, 2, 5, '2026-12-03 22:41:09+00', null, 'marked_at', 'app', '20000000-0000-0000-0000-000000000001', 'active', null, null, false),
  ('${A}', 2, 2, 6, null, '2026-12-04', 'declared', 'app', '20000000-0000-0000-0000-000000000002', 'active', null, null, true),
  ('${A}', 2, 1, 1, null, '2026-12-03', 'imported', 'trakt', '20000000-0000-0000-0000-000000000003', 'active', null, null, false),
  ('${A}', 2, 1, 2, null, null, 'unknown', 'import', '20000000-0000-0000-0000-000000000003', 'active', null, null, false),
  ('${A}', 2, 2, 7, '2026-12-04 21:00:00+00', null, 'marked_at', 'app', '20000000-0000-0000-0000-000000000004', 'removed', '2026-12-04 22:01:15+00', 'undo', false),
  ('${A}', 2, 2, 8, '2026-12-04 21:05:00+00', null, 'marked_at', 'widget', '20000000-0000-0000-0000-000000000005', 'pending', null, null, false);
insert into public.activity_log (id, user_id, item_id, category, title, field, delta, note, created_at, watch_batch) values
  (100, '${A}', 2, 'show', 'Estação Norte', 'episodes', 3, 'T1 E9', '2026-12-03 21:05:11+00', null),
  (101, '${A}', 2, 'show', 'Estação Norte', 'episodes', 1, 'T2 E5', '2026-12-03 22:41:09+00', '20000000-0000-0000-0000-000000000001'),
  (102, '${A}', 2, 'show', 'Estação Norte', 'episodes', -1, 'T1 E8', '2026-12-03 23:00:00+00', null),
  (103, '${A}', 2, 'show', 'Estação Norte', 'episodes_rewatch', 2, 'T1 E2', '2026-12-04 20:00:00+00', null),
  (110, '${A}', 1, 'game', 'Lanterna do Farol', 'hours', 1.5, 'steam', '2026-12-03 19:00:00+00', null),
  (111, '${A}', 1, 'game', 'Lanterna do Farol', 'hours', 120, 'steam_import', '2026-12-03 19:00:00+00', null),
  (112, '${A}', 1, 'game', 'Lanterna do Farol', 'hours', 1.6, 'playtime', '2026-12-03 21:48:00+00', null),
  (113, '${A}', 1, 'game', 'Lanterna do Farol', 'hours', 2, null, '2026-12-03 18:00:00+00', null),
  (120, '${A}', 3, 'film', 'O Último Comboio', 'status', null, 'completed', '2026-11-20 10:00:00+00', null),
  (121, '${A}', 3, 'film', 'O Último Comboio', 'status', null, 'completed', '2026-12-04 10:14:40+00', null),
  (122, '${A}', 4, 'book', 'Mapas de Sal', 'status', null, 'completed', '2026-12-04 23:20:03+00', null),
  (123, '${A}', 5, 'film', 'Filme Revisto', 'status', null, 'completed', '2026-12-03 12:00:00+00', null),
  (124, '${A}', 6, 'film', 'Filme Reaberto', 'status', null, 'completed', '2026-12-03 13:00:00+00', null),
  (125, '${A}', null, 'film', 'Item Apagado', 'status', null, 'completed', '2026-12-03 14:00:00+00', null),
  (126, '${A}', 4, 'book', 'Mapas de Sal', 'pages', 40, null, '2026-12-03 15:00:00+00', null),
  (127, '${A}', 3, 'film', 'O Último Comboio', 'status', null, 'started', '2026-12-03 09:00:00+00', null),
  (190, '${B}', 9, 'film', 'Segredo de B', 'status', null, 'completed', '2026-12-03 10:00:00+00', null);
`)
const ev = await connect(A, { history: 365 })
const key = (e) => `${e.type}:${e.src}:${e.src_id}`

await check('tipos e fontes: só os cinco tipos; nada de horas, progresso ou importados', async () => {
  const r = await events(ev.id, '2026-12-03', '2026-12-04')
  eq(r.status, 'ok')
  eq(r.events.map(key).sort(), [
    'book.completed:al:122',
    'film.completed:al:121',
    'film.completed:al:123',
    'film.completed:al:124',
    'game.session:pt:' + r.events.find((e) => e.type === 'game.session' && e.details.duration_seconds === 5730).src_id,
    'game.session:pt:' + r.events.find((e) => e.type === 'game.session' && e.details.duration_seconds === 3600).src_id,
    'show.episode:ew:1',
    'show.episode:ew:2',
    'show.episodes:al:100',
    'show.episodes:al:103',
  ].sort())
})

await check('séries mistas: agregado sem watch_batch sai; espelho e desmarcação não', async () => {
  const r = await events(ev.id, '2026-12-03', '2026-12-04')
  const agg = r.events.filter((e) => e.type === 'show.episodes')
  eq(agg.map((e) => e.src_id).sort(), ['100', '103'])
  eq(agg.find((e) => e.src_id === '100').details, { rewatch: false, last_label: 'T1 E9', episode_count: 3 })
  eq(agg.find((e) => e.src_id === '103').details.rewatch, true)
  eq(r.events.filter((e) => e.type === 'show.episode').length, 2)
})

await check('datas: medida, marcação e declarada preservadas', async () => {
  const r = await events(ev.id, '2026-12-03', '2026-12-04')
  const s = r.events.find((e) => e.type === 'game.session' && e.details.duration_seconds === 5730)
  eq([s.date_basis, s.date_precision, s.title, s.item_id, s.confidence], ['measured', 'second', 'Lanterna do Farol', 1, 'high'])
  ok(s.ended_at && s.recorded_at, 'ended_at')
  const unlinked = r.events.find((e) => e.type === 'game.session' && e.details.duration_seconds === 3600)
  eq([unlinked.item_id, unlinked.title], [null, 'Jogo Detetado'])
  const marked = r.events.find((e) => e.src === 'ew' && e.src_id === '1')
  eq([marked.date_basis, marked.date_precision, marked.confidence, marked.details], ['marked_at', 'action', 'high', { season: 2, episode: 5, rewatch: false }])
  const declared = r.events.find((e) => e.src === 'ew' && e.src_id === '2')
  eq([declared.date_basis, declared.date_precision, declared.occurred_on, declared.occurred_at, declared.confidence], ['declared', 'day', '2026-12-04', null, 'medium'])
  const film = r.events.find((e) => e.src_id === '121')
  eq([film.date_basis, film.occurred_on, film.occurred_at], ['declared', '2026-12-03', null])
  const book = r.events.find((e) => e.src_id === '122')
  eq([book.date_basis, book.date_precision, book.occurred_on], ['marked_at', 'action', null])
  // end_date inválida (30 de fevereiro) e item já não concluído: data da marcação.
  eq(r.events.find((e) => e.src_id === '123').date_basis, 'marked_at')
  eq(r.events.find((e) => e.src_id === '124').date_basis, 'marked_at')
})

await check('filme concluído duas vezes: dois acontecimentos; o antigo fica no seu dia', async () => {
  const nov = await events(ev.id, '2026-11-20', '2026-11-20')
  eq(nov.events.map(key), ['film.completed:al:120'])
  eq(nov.events[0].date_basis, 'marked_at')
  const dec4 = await events(ev.id, '2026-12-04', '2026-12-04')
  ok(!dec4.events.some((e) => e.src_id === '121'), 'a marcação de 4/12 passou para o dia declarado (3/12)')
})

await check('sessões: < 300 s não saem; uma sessão pertence ao dia local em que começou', async () => {
  const lisbon = await events(ev.id, '2026-12-04', '2026-12-04', 'Europe/Lisbon')
  ok(lisbon.events.some((e) => e.details?.duration_seconds === 3600 && e.type === 'game.session'), '23:30 UTC = 23:30 Lisboa (4/12)')
  const tokyo = await events(ev.id, '2026-12-05', '2026-12-05', 'Asia/Tokyo')
  ok(tokyo.events.some((e) => e.details?.duration_seconds === 3600), '23:30 UTC = 08:30 de 5/12 em Tóquio')
  const tokyo4 = await events(ev.id, '2026-12-04', '2026-12-04', 'Asia/Tokyo')
  ok(!tokyo4.events.some((e) => e.details?.duration_seconds === 3600), 'não sai em 4/12 em Tóquio')
  const all = await events(ev.id, '2026-12-03', '2026-12-04')
  ok(!all.events.some((e) => e.details?.duration_seconds === 299), '299 s')
})

await check('removed[]: só episódios individuais desmarcados no intervalo; pendentes nunca', async () => {
  const r = await events(ev.id, '2026-12-04', '2026-12-04')
  eq(r.removed.map((x) => x.src_id), ['5'])
  ok(!r.events.some((e) => e.src === 'ew' && ['5', '6'].includes(e.src_id)), 'removido ou pendente nos eventos')
  eq((await events(ev.id, '2026-12-01', '2026-12-01')).removed, [])
})

await check('isolamento: nenhum dado de outra conta', async () => {
  const r = await events(ev.id, '2026-11-01', '2026-12-01')
  const r2 = await events(ev.id, '2026-12-02', '2026-12-05')
  const all = JSON.stringify([r, r2])
  ok(!all.includes('Segredo de B') && !all.includes('"190"'), 'dados de B')
  ok(!r2.events.some((e) => e.type === 'game.session' && e.item_id === null && e.occurred_at?.startsWith('2026-12-03T20:00')), 'sessão de B')
})

await check('âmbito por categoria e detalhe basic na própria leitura', async () => {
  const g = await connect(A, { grantScopes: ['games'], grantDetail: 'basic', history: 365 })
  const r = await events(g.id, '2026-12-03', '2026-12-04')
  ok(r.events.length > 0 && r.events.every((e) => e.type === 'game.session'), 'só jogos')
  ok(r.events.every((e) => e.title === null), 'sem títulos')
  eq(r.removed, [])
  eq([r.grant.scopes, r.grant.detail], [['games'], 'basic'])
  const e = await connect(A, { grantScopes: ['episodes'], grantDetail: 'basic', history: 365 })
  const re = await events(e.id, '2026-12-03', '2026-12-04')
  ok(re.events.every((x) => x.title === null), 'sem títulos')
  eq(re.events.find((x) => x.src === 'ew' && x.src_id === '1').details, { rewatch: false })
  ok(re.events.filter((x) => x.type === 'show.episodes').every((x) => !('last_label' in x.details)), 'sem last_label')
  await db.query(`update public.lp_connections set revoked_at = now(), revoked_by = 'user' where id in ($1, $2)`, [g.id, e.id])
})

await check('redução de permissões aplica-se na leitura seguinte', async () => {
  const x = await connect(A, { history: 365 })
  ok((await events(x.id, '2026-12-03', '2026-12-04')).events.some((e) => e.type === 'film.completed'), 'antes')
  await as(A, () => one(`select public.lp_connection_update($1, array['games','episodes','books'], 'basic') r`, [x.publicId]))
  const r = await events(x.id, '2026-12-03', '2026-12-04')
  ok(!r.events.some((e) => e.type === 'film.completed'), 'sem filmes')
  ok(r.events.every((e) => e.title === null), 'sem títulos')
  eq(r.grant.revision, 2)
  await db.query(`update public.lp_connections set revoked_at = now(), revoked_by = 'user' where id = $1`, [x.id])
})

await check('history_from: effective_from = max(from, history_from); antes dele nada', async () => {
  const x = await connect(A)
  await db.query(`update public.lp_connections set history_from = '2026-12-04' where id = $1`, [x.id])
  const r = await events(x.id, '2026-12-03', '2026-12-04')
  eq(r.effective_from, '2026-12-04')
  ok(!r.events.some((e) => e.src_id === '121'), 'dia declarado 3/12 fora')
  const before = await events(x.id, '2026-10-01', '2026-10-30')
  eq([before.effective_from, before.events, before.removed], ['2026-12-04', [], []])
  await db.query(`update public.lp_connections set revoked_at = now(), revoked_by = 'user' where id = $1`, [x.id])
})

await check('limites: acima do máximo não devolve eventos; intervalo e fuso inválidos', async () => {
  const r = await events(ev.id, '2026-12-03', '2026-12-04', 'UTC', 3)
  eq(r.status, 'too_many')
  ok(!('events' in r), 'sem eventos parciais')
  eq((await events(ev.id, '2026-12-03', '2026-12-04', 'Mars/Base')).status, 'invalid_tz')
  eq((await events(ev.id, '2026-11-01', '2026-12-04')).status, 'invalid_window')
  eq((await events(ev.id, '2026-12-04', '2026-12-03')).status, 'invalid_window')
})

await check('dividir o intervalo: a união das partes é igual ao todo', async () => {
  const whole = (await events(ev.id, '2026-11-15', '2026-12-05', 'Europe/Lisbon')).events.map(key).sort()
  const a = (await events(ev.id, '2026-11-15', '2026-11-25', 'Europe/Lisbon')).events.map(key)
  const b = (await events(ev.id, '2026-11-26', '2026-12-05', 'Europe/Lisbon')).events.map(key)
  eq([...a, ...b].sort(), whole)
})

await check('mudança de dia: o mesmo acontecimento muda de dia, sem duplicar', async () => {
  await db.query(`update public.items set end_date = '2026-12-01' where id = 3`)
  const r = await events(ev.id, '2026-12-01', '2026-12-04')
  eq(r.events.filter((e) => e.src_id === '121').map((e) => e.occurred_on), ['2026-12-01'])
  await db.query(`update public.items set end_date = '2026-12-03' where id = 3`)
})

await check('remoções: linha apagada e item apagado desaparecem', async () => {
  await db.query(`delete from public.activity_log where id = 122`)
  ok(!(await events(ev.id, '2026-12-04', '2026-12-04')).events.some((e) => e.src_id === '122'), 'linha')
  await db.query(`delete from public.items where id = 5`)
  ok(!(await events(ev.id, '2026-12-03', '2026-12-03')).events.some((e) => e.src_id === '123'), 'item')
})

// ── 5. Aplicações antigas e reversão ────────────────────────────────────────
await check('apps antigas: as escritas normais em items e activity_log continuam iguais', async () => {
  await as(A, async () => {
    await db.query(`insert into public.items (id, user_id, title, category, status) values (50, $1, 'Novo', 'film', 'wishlist')`, [A])
    await db.query(`insert into public.activity_log (user_id, item_id, category, title, field, delta, note) values ($1, 50, 'film', 'Novo', 'status', null, 'completed')`, [A])
    await db.query(`update public.items set status = 'completed' where id = 50`)
    await db.query(`delete from public.activity_log where item_id = 50`)
    await db.query(`delete from public.items where id = 50`)
  })
})

await check('rollback: as três reversões aplicam-se e deixam as tabelas existentes intactas', async () => {
  const before = (await one(`select (select count(*) from public.activity_log)::int a, (select count(*) from public.items)::int i`))
  for (const f of ['20261206000002_lp_events_rollback.sql', '20261206000001_lp_indexes_rollback.sql', '20261206000000_lp_connections_rollback.sql']) {
    await db.exec(read(f))
  }
  eq((await one(`select count(*)::int n from pg_tables where schemaname = 'public' and tablename like 'lp\\_%'`)).n, 0)
  eq((await one(`select count(*)::int n from pg_proc where proname like 'lp\\_%'`)).n, 0)
  eq((await one(`select count(*)::int n from pg_indexes where indexname in ('activity_log_user_created', 'playtime_sessions_user_started')`)).n, 0)
  eq(await one(`select (select count(*) from public.activity_log)::int a, (select count(*) from public.items)::int i`), before)
  // E voltam a aplicar-se.
  for (const f of ['20261206000000_lp_connections.sql', '20261206000001_lp_indexes.sql', '20261206000002_lp_events.sql']) {
    await db.exec(read(f))
  }
})

console.log(`\n${passed} ok, ${failures.length} falhas`)
if (failures.length) process.exit(1)
