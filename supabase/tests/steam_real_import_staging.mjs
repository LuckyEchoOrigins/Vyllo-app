// Teste REAL da Steam no STAGING (Achievement Tracker P0). So corre quando o
// staging tem STEAM_API_KEY nos segredos (confirma o NOME, nunca le o
// valor). Recusa producao. Nao imprime chaves, palavras-passe nem o SteamID
// completo. Procedimento: docs/achievement_tracker_real_steam_test.md (Flutter).
//
//   node supabase/tests/steam_real_import_staging.mjs <ref> <keys.json> <pasta ligada ao staging> [--keep]
//
// 1. Cria uma conta de teste do staging e mostra o link oficial da Steam.
// 2. Quem tem a conta Steam autorizada entra na Steam (no browser) e confirma.
// 3. Importa tudo pela funcao (como a app), repete (atualizacao manual) e um
//    jogo a pedido, e mede: jogos, conquistas, datas, raridade, icones,
//    linguas, privados/indisponiveis, duplicados e chamadas gastas.
// 4. Apaga a conta de teste (os dados pessoais saem; o catalogo fica), salvo
//    --keep.

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'

const PRODUCTION = 'awlluazqkdvfpqzbwyfe'
const [ref, keysPath, workdir, flag] = process.argv.slice(2)
if (!ref || ref === PRODUCTION) throw new Error('recusado: nunca em producao')
const linked = readFileSync(`${workdir}/supabase/.temp/project-ref`, 'utf8').trim()
if (linked !== ref) throw new Error(`a pasta esta ligada a ${linked}, nao a ${ref}`)
const keys = JSON.parse(readFileSync(keysPath, 'utf8'))
const anon = keys.find((k) => k.name === 'anon').api_key
const service = keys.find((k) => k.name === 'service_role').api_key
const base = `https://${ref}.supabase.co`
const win = process.platform === 'win32'
const cli = win ? 'supabase.cmd' : 'supabase'
const run = (args) => execFileSync(cli, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: win })
const mask = (s) => (s ? `${s.slice(0, 7)}…${s.slice(-3)}` : null)

// 0. A chave existe? (so os nomes dos segredos)
const names = JSON.parse(run(['secrets', 'list', '--project-ref', ref, '-o', 'json']).replace(/^[^[]*/, '')).map((s) => s.name)
if (!names.includes('STEAM_API_KEY')) {
  console.log('O staging ainda nao tem STEAM_API_KEY. Ver docs/achievement_tracker_real_steam_test.md.')
  process.exit(2)
}

function sql(query) {
  const file = `${workdir}/.query-real.sql`
  writeFileSync(file, query)
  const out = run(['db', 'query', '--linked', '--workdir', `"${workdir}"`, '-o', 'json', '-f', `"${file}"`])
  const a = out.indexOf('{')
  return a < 0 ? [] : JSON.parse(out.slice(a, out.lastIndexOf('}') + 1)).rows
}
const fn = async (name, token, body) => {
  const r = await fetch(`${base}/functions/v1/${name}`, {
    method: 'POST',
    headers: { apikey: anon, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: r.status, json: await r.json().catch(() => null) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 1. Conta de teste
const email = `vyllo-staging-real-${randomBytes(4).toString('hex')}@example.com`
const password = randomBytes(18).toString('base64url')
const created = await fetch(`${base}/auth/v1/admin/users`, {
  method: 'POST',
  headers: { apikey: service, Authorization: `Bearer ${service}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password, email_confirm: true }),
}).then((r) => r.json())
const login = async () => (await fetch(`${base}/auth/v1/token?grant_type=password`, {
  method: 'POST', headers: { apikey: anon, 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password }),
}).then((r) => r.json())).access_token
let token = await login()
const user = created.id
try {
  const start = await fn('steam-link', token, { action: 'start' })
  console.log('\nAbre este link (pagina oficial da Steam) e confirma com a conta autorizada:\n')
  console.log(start.json?.url)
  console.log('\nA aguardar a confirmacao (ate 10 min)...')
  let steamId = null
  for (let i = 0; i < 120 && !steamId; i++) {
    await sleep(5000)
    const s = await fn('steam-achievements', token, { action: 'status' })
    if (s.json?.verified) steamId = s.json.steamId
  }
  if (!steamId) throw new Error('a ligacao nao foi confirmada')
  console.log(`Identidade Steam verificada: ${mask(steamId)}`)

  const counters = () => sql(`select
      (select json_build_object('hour', hour_calls, 'day', day_calls) from steam_links where user_id = '${user}') account,
      (select calls from steam_api_budget where day = current_date) global`)[0]
  const before = counters()

  // 2. Importacao inicial (como a app: lotes ate acabar ou parar)
  const t0 = Date.now()
  const batches = []
  for (let i = 0; i < 400; i++) {
    token = await login()
    const r = await fn('steam-achievements', token, { action: 'import', lang: 'pt' })
    batches.push({ status: r.status, stopped: r.json?.stopped, remaining: r.json?.remaining, library: r.json?.library })
    if (r.status !== 200 || r.json?.stopped && r.json.stopped !== 'time' || (r.json?.remaining ?? 0) === 0) break
    await sleep(300)
  }
  const afterImport = counters()
  const stats = () => sql(`select
      (select json_object_agg(status, n) from (select status, count(*) n from steam_user_games where user_id = '${user}' group by status) s) games,
      (select count(*) from steam_user_games where user_id = '${user}' and owned) owned,
      (select count(*) from steam_user_achievements where user_id = '${user}' and relocked_at is null) unlocked,
      (select count(*) from steam_user_achievements where user_id = '${user}' and unlocked_at is not null) dated,
      (select count(*) from steam_user_achievements where user_id = '${user}' and unlocked_at is null) undated,
      (select count(*) from steam_user_achievements u join steam_achievements a using (app_id, api_name)
        where u.user_id = '${user}' and a.global_percent is not null) with_rarity,
      (select count(*) from steam_user_achievements u join steam_achievements a using (app_id, api_name)
        where u.user_id = '${user}' and a.icon is not null) with_icon,
      (select count(*) from steam_user_achievements u join steam_achievements a using (app_id, api_name)
        where u.user_id = '${user}' and a.texts ? 'portuguese') with_pt,
      (select count(*) from steam_user_achievements where user_id = '${user}'
         and unlocked_at > now() - interval '1 day' and first_seen_at > now() - interval '1 day') dated_today,
      (select json_agg(x) from (select app_id, api_name, first_seen_at from steam_user_achievements
         where user_id = '${user}' order by app_id, api_name limit 50) x) sample`)[0]
  const s1 = stats()

  // 3. Repetir: atualizacao manual e um jogo a pedido (duas vezes)
  token = await login()
  const refresh = await fn('steam-achievements', token, { action: 'import', lang: 'pt', refresh: true })
  const okGame = sql(`select app_id from steam_user_games where user_id = '${user}' and status = 'ok' limit 1`)[0]?.app_id
  const g1 = okGame ? await fn('steam-achievements', token, { action: 'sync_game', appid: okGame, lang: 'en' }) : null
  const g2 = okGame ? await fn('steam-achievements', token, { action: 'sync_game', appid: okGame, lang: 'en' }) : null
  const s2 = stats()
  const after = counters()

  const sameRows = JSON.stringify(s1.sample) === JSON.stringify(s2.sample) && s1.unlocked === s2.unlocked
  console.log('\n── Resultado (Steam real, staging) ──')
  console.log(JSON.stringify({
    lotes: batches.length, ultima: batches.at(-1), segundos: Math.round((Date.now() - t0) / 1000),
    jogos: s1.games, na_biblioteca_steam: s1.owned,
    desbloqueadas: s1.unlocked, com_data: s1.dated, sem_data: s1.undated,
    com_raridade: s1.with_rarity, com_icone: s1.with_icon, com_texto_pt: s1.with_pt,
    desbloqueadas_nas_ultimas_24h_confirmar: s1.dated_today,
    repeticao: { refresh: refresh.status, jogo_1: g1?.json?.result ?? null, jogo_2: g2?.json?.result ?? null, sem_duplicados: sameRows },
    chamadas: {
      conta_importacao: (afterImport.account?.day ?? 0) - (before.account?.day ?? 0),
      conta_total: (after.account?.day ?? 0) - (before.account?.day ?? 0),
      global_total: (after.global ?? 0) - (before.global ?? 0),
    },
  }, null, 2))
} finally {
  if (flag !== '--keep') {
    await fetch(`${base}/auth/v1/admin/users/${user}`, {
      method: 'DELETE', headers: { apikey: service, Authorization: `Bearer ${service}` },
    })
    console.log('Conta de teste apagada (dados pessoais em cascata; o catalogo fica).')
  }
}
