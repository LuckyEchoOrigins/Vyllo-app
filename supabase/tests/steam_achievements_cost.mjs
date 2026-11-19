// Estimativa de custos do Achievement Tracker (chamadas a Steam, processamento
// e armazenamento Supabase) para 100, 1 000 e 10 000 contas verificadas.
// Os pressupostos estao todos aqui, para serem revistos com dados reais:
//   node supabase/tests/steam_achievements_cost.mjs

const A = {
  steamGamesPerAccount: 40, // jogos Steam na biblioteca Vyllo
  withAchievements: 0.75, // dos quais com conquistas
  achievementsPerApp: 50,
  unlockedShare: 0.35, // das conquistas desses jogos, desbloqueadas
  premiumConsent: 0.2, // contas Premium com consentimento
  freeOpenPerDay: 0.2, // contas que pedem uma atualizacao num dia
  freeGamesPerOpen: 2,
  premiumGamesPlayedPerDay: 1.5,
  periodicDays: 30,
  nonEnglish: 0.6, // contas noutra lingua (um esquema extra por jogo)
  // Jogos distintos no catalogo (cresce menos do que as contas).
  distinctApps: { 100: 300, 1000: 1500, 10000: 6000 },
  appsUsedPerDay: { 100: 60, 1000: 400, 10000: 2000 },
  bytes: { catalogRow: 700, userRow: 200, gameRow: 150 }, // com indices
  functionMsPerCall: 600,
}

const fmt = (n) => Math.round(n).toLocaleString('pt-PT')
const mb = (b) => `${(b / 1024 / 1024).toFixed(1)} MB`

console.log('contas | importacao inicial (chamadas, uma vez) | chamadas/dia depois | % de 50 000 | invocacoes/mes | armazenamento')
for (const n of [100, 1000, 10000]) {
  const games = n * A.steamGamesPerAccount
  const achGames = games * A.withAchievements
  const apps = A.distinctApps[n]
  // Importacao: 1 chamada por jogo da conta + esquema(s) e percentagens por jogo distinto.
  const initial = games + apps * (2 + A.nonEnglish)
  const premium = n * A.premiumConsent
  const daily =
    n * A.freeOpenPerDay * A.freeGamesPerOpen + // a pedido (Free e Premium)
    premium * A.premiumGamesPlayedPerDay + // depois de jogar
    (premium * A.steamGamesPerAccount) / A.periodicDays + // revisao lenta
    A.appsUsedPerDay[n] + // percentagens (24 h, so jogos usados)
    (A.appsUsedPerDay[n] * (1 + A.nonEnglish)) / 7 // esquemas (7 dias)
  const invocations = (daily / 1.5) * 30 + 24 * 30 // pedidos agrupam ~1,5 jogos + cron horario
  const storage =
    apps * A.achievementsPerApp * A.bytes.catalogRow +
    achGames * A.achievementsPerApp * A.unlockedShare * A.bytes.userRow +
    games * A.bytes.gameRow
  console.log(
    `${fmt(n)} | ${fmt(initial)} (${(initial / 50000).toFixed(1)} dias do orcamento) | ${fmt(daily)} | ` +
      `${((daily / 50000) * 100).toFixed(1)} % | ${fmt(invocations)} | ${mb(storage)}` +
      ` | ${fmt((daily * A.functionMsPerCall) / 1000 / 60)} min de funcao/dia`,
  )
}
