// Horas de jogo a partir dos minutos inteiros da Steam (playtime_forever), a
// uma casa decimal. A MESMA conta em todas as funcoes que leem a Steam (steam,
// que a app usa ao abrir, e steam-cron, de hora a hora).
//
// Antes, a app arredondava com toFixed(1) e o steam-cron com
// Math.round(h * 10) / 10. Nos minutos que dao ,x5 h (6,7% de todos, ex.:
// 54 363 min = 906,05 h) davam valores diferentes (906,0 e 906,1): a app
// baixava as horas ao abrir (sem registo) e o steam-cron voltava a sobe-las,
// registando +0,1 h "jogadas" a hora da sincronizacao, sem ninguem jogar.
//
// minutos / 6 = decimas de hora. A divisao e exata nos empates (,5), por isso
// o arredondamento nao depende da representacao binaria de 906,05.
export const steamHours = (minutes: number | null | undefined): number =>
  Math.round((minutes ?? 0) / 6) / 10

// [stored] ja e um arredondamento a uma casa destes minutos, a 3 min (0,05 h)
// ou menos do total da Steam? Entao nao ha horas novas nem correcao: so
// arredondamento (ex.: 906,0 ou 906,1 para 54 363 min). Fora disto a diferenca
// e real, para cima ou para baixo, por pequena que seja (54 372 min contra
// 906,3 h e uma correcao real de 0,1 h e aplica-se).
export const isRoundingOf = (stored: number, minutes: number): boolean =>
  Math.abs(stored * 60 - minutes) <= 3 + 1e-6
