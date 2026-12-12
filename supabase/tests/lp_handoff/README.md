# Vyllo × Life Patterns: pacote de integração (staging)

| | |
| --- | --- |
| Contrato | `vyllo.activity.v1`, **revisão 1.0** (congelada na P0.2, sem alterações desde então) |
| Esquema | `schema/lp_contract_v1.schema.json` (JSON Schema draft 2020-12, `$id` `vyllo.activity.v1`) |
| Impressão do esquema | sha256 em `MANIFEST.json` (também a de cada fixture) |
| Ambiente | só staging; em produção as tabelas e as funções ainda não existem |

Tudo aqui é fictício: não há `service_role`, tokens reais, palavras-passe,
contas nem dados pessoais. Os tokens das fixtures dizem `EXAMPLE` e não
funcionam em lado nenhum.

## Conteúdo

| Caminho | O que é |
| --- | --- |
| `schema/lp_contract_v1.schema.json` | O esquema congelado. As definições usadas estão em `$defs`. |
| `fixtures/index.json` | Lista das 34 fixtures: endpoint, estado HTTP, cabeçalhos, definição do esquema e o que fazer. |
| `fixtures/connect/` | `start` e `token`: pedidos, respostas e todos os erros da ligação. |
| `fixtures/feed/` | `connection` e `events`: respostas 200 (títulos, basic, effective_from, vazia, ligação nova) e todos os erros. |
| `fixtures/permissions/` | A mesma ligação em quatro revisões seguidas de `grant`. |
| `fixtures/feed/event_show_episode_declared_second.json` | Episódio declarado com hora: `date_basis: "declared"`, `date_precision: "second"`. |
| `MANIFEST.json` | Revisão do contrato, data do pacote e sha256 de cada ficheiro. |

As fixtures de eventos foram produzidas pelo mesmo código que o `lp-feed` usa,
a partir de linhas inventadas e com um segredo HMAC falso: os ids, as versões e
o corte de `basic` são os do servidor. Todas validam contra o esquema.

## Endpoints

Configuração única: `VYLLO_BASE_URL = https://<ref-do-staging>.supabase.co/functions/v1`

| Método | Caminho | Autenticação | Sucesso | Erros possíveis |
| --- | --- | --- | --- | --- |
| POST | `/lp-connect/v1/start` | nenhuma | 200 `StartResponse` | 400 `invalid_request`, 429 `rate_limited`, 503 `unavailable` |
| POST | `/lp-connect/v1/token` | nenhuma (`device_code` no corpo) | 200 `TokenResponse` | 400 `invalid_request`, `authorization_pending`, `slow_down`, `access_denied`, `expired_token`; 503 |
| POST | `/lp-connect/v1/revoke` | `Bearer vlp_…` | 204 sem corpo, sempre | nenhum |
| GET | `/lp-feed/v1/connection` | `Bearer vlp_…` | 200 `ConnectionResponse` | 401 `invalid_token`, `connection_revoked`, `connection_expired`; 429; 503 |
| GET | `/lp-feed/v1/events?from=AAAA-MM-DD&to=AAAA-MM-DD&tz=<IANA>` | `Bearer vlp_…` | 200 `EventsResponse` | 400 `invalid_request`, `invalid_window`, `invalid_tz`; 401 (como acima); 422 `window_too_long`, `too_many_events`, `day_too_large`; 429; 503 |
| qualquer | caminho desconhecido / método errado | | | 404 `not_found` / 405 `method_not_allowed` |

- Todos os erros têm o corpo `{"contract":"vyllo.activity.v1","error":"<código>"}`
  (mais `retry_after`, `max_days` ou `max_events` quando se aplicam). Uma
  fixture por código em `fixtures/connect/` e `fixtures/feed/`.
- Todas as respostas têm `Cache-Control: no-store`. Os 429 trazem `Retry-After`
  (segundos), igual a `retry_after` no corpo.
- Limites: `start` 10/hora por IP; `events` 30/min e 120/hora por ligação;
  `connection` 120/hora; janela até 31 dias; até 1000 eventos (5000 num só dia).
- 503 é sempre temporário: tentar mais tarde e **não apagar nada**.

## Ligar ao staging

- O `<ref-do-staging>` é entregue pela Vyllo por um canal seguro, fora deste
  pacote e fora do chat.
- **Não é precisa nenhuma chave do Supabase.** As funções estão publicadas sem
  verificação de JWT do Supabase: a única autenticação é o token `vlp_…` em
  `Authorization: Bearer`. Um cabeçalho `apikey` é ignorado. (Verificado: um GET
  sem nada a `/lp-feed/v1/connection` responde `401 invalid_token` da função.)
- Nunca pedir, guardar nem usar a `service_role` nem uma sessão Vyllo: o feed
  recusa ambos (`invalid_token`).
- O `access_token` chega uma única vez (`token_200`). Guardá-lo no
  armazenamento seguro do sistema e nunca o registar em logs; o mesmo para o
  `device_code`.

## Fluxo de ligação

1. `start` com as categorias e o detalhe pretendidos → mostrar `user_code`
   (ex. `KTRV-BQXM`). O `device_code` nunca se mostra.
2. O utilizador abre a Vyllo → Perfil → Ligações → Life Patterns, escreve ou
   cola o código, escolhe categorias, detalhe e histórico (desde hoje, 30 ou
   365 dias; 30 vem marcado) e confirma. Só pode dar o mesmo ou menos do que
   foi pedido.
3. `token` de `interval` em `interval` segundos: `authorization_pending` →
   continuar; `slow_down` → somar 5 s ao intervalo; `access_denied` → parar;
   `expired_token` → pedir um novo `start` (o código vale 10 minutos).
4. `token_200` → guardar o token e o `grant`.

## Regras definitivas (revisão 1.0)

1. **`imported`, `unknown` e `low` não são sugestões.** O esquema aceita estes
   valores para versões futuras, mas a revisão 1.0 nunca os envia: o servidor
   só produz `date_basis` `measured`, `declared` ou `marked_at` e `confidence`
   `high` ou `medium`. Se aparecerem, a Life Patterns guarda-os, se quiser,
   mas nunca os mostra como sugestão.
2. **Um episódio declarado com hora não é uma sessão medida.** Só `game.session`
   (do Vyllo Playtime) é `measured`, com `ended_at` e `duration_seconds`. Um
   `show.episode` com `declared` + `second` tem só o instante que o utilizador
   indicou: sem fim nem duração, `confidence: "medium"`.
3. **A identidade é estável dentro da mesma ligação.** O mesmo acontecimento
   mantém o mesmo `id` e o mesmo `item.ref` em todas as leituras; `version`
   muda quando muda algo exposto (data, título, detalhe). Uma ligação nova tem
   ids novos: nunca reaproveitar nem deduplicar por título e data.
4. **Mudar permissões incrementa `grant.revision`.** Qualquer mudança feita na
   Vyllo (reduzir ou alargar) sobe a revisão; repetir as mesmas permissões não.
   Comparar a revisão antes de cada sincronização (`connection` ou o `grant`
   da própria resposta de `events`, que vem da mesma leitura que os eventos).
5. **A revogação é imediata no servidor.** Logo depois de desligar (na Vyllo
   ou com `revoke`), `connection` e `events` respondem `401
   connection_revoked`; uma leitura em curso também não devolve dados.
6. **A integração é gratuita.** Nenhum endpoint verifica Premium.
7. **Uma resposta 200 de `events` é completa** para os dias pedidos: o que já
   não vem desapareceu (sessão apagada, livro reaberto...). Os episódios
   desmarcados vêm também em `removed`.

## Permissões

- Se `grant.revision` subiu:
  - categoria retirada → apagar os eventos guardados dessa categoria;
  - `detail` passou a `basic` → apagar títulos, temporadas, episódios e
    `last_label` guardados e voltar a pedir a janela;
  - `history_from` mais tarde → apagar o que for anterior.
- As memórias que o utilizador acrescentou ao diário por iniciativa própria
  são da Life Patterns; a Vyllo não as apaga nem diz que as apaga.
- `connection_revoked` e `connection_expired` → purgar tudo o que veio da
  Vyllo para essa ligação.
- Exemplos em `fixtures/permissions/` (rev1 → rev4), com o que fazer em cada
  um em `fixtures/index.json`.

## Diferenças face à tabela da P0.2 (comunicadas na P1A)

1. Um episódio declarado com hora sai com `date_precision: "second"` (ver a
   fixture dedicada). O esquema já o permitia.
2. `revoke` não tem limite de pedidos; responde sempre `204`.
3. `history_from` na aprovação usa o dia local enviado pela app Vyllo (aceite
   se estiver a um dia do dia UTC), senão o dia UTC.

## Teste conjunto

A Vyllo preparou no staging uma conta **fictícia** com atividade inventada
dos últimos 30 dias. Esperado numa ligação com tudo, títulos e 30 dias
(`tz=Europe/Lisbon`):

| Tipo | Eventos | O que cobre |
| --- | --- | --- |
| `game.session` | 4 | Sessões medidas do Playtime; uma de 3 min não aparece; uma sessão sem item usa o nome do jogo |
| `show.episode` | 8 | Episódios marcados (app, widget, web), um declarado com hora, um declarado só com dia; uma série mista |
| `show.episodes` | 4 | Agregados com `episode_count` e `last_label`, um de revisão (`rewatch`) |
| `film.completed` | 4 | Com data declarada, sem data, o mesmo filme visto duas vezes; um filme anterior ao histórico não aparece |
| `book.completed` | 2 | Com data declarada |
| `removed` | 1 | Um episódio desmarcado |

Episódios importados e horas da Steam existem na conta e **não** aparecem.
Depois da primeira sincronização, a Vyllo pode aplicar quatro alterações (um
episódio desmarcado, a data de um filme alterada, uma sessão apagada, um livro
reaberto): na segunda sincronização devem vir 2 em `removed`, 2 eventos a
menos e 2 eventos com o mesmo `id` e `version` nova.

Passos (cada um com o responsável da Vyllo):

1. A Vyllo põe a conta fictícia no piloto do staging (com aprovação).
2. Numa build DEV da Vyllo ligada só ao staging, entrar com essa conta.
3. Na Life Patterns (apontada ao staging): `start` → mostrar o código.
4. Na Vyllo: Perfil → Ligações → Life Patterns → colar o código → escolher →
   Autorizar → confirmar.
5. Na Life Patterns: `token` → `connection` → `events` dos últimos 30 dias.
   Comparar com a tabela acima.
6. A Vyllo aplica as alterações; a Life Patterns sincroniza de novo.
7. Na Vyllo: Alterar (retirar filmes, passar a "Só informação genérica") →
   na Life Patterns, `revision` 2 e a purga correspondente.
8. Na Vyllo: Desligar → na Life Patterns, `connection_revoked` e purga.
9. A Vyllo tira a conta do piloto.

---

No repositório da Vyllo, este pacote gera-se com
`node supabase/tests/lp_handoff/package.mjs <node_modules com ajv@8 e ajv-formats@3>`
(valida, verifica que não há segredos e cria a pasta e o ZIP em `dist/`).
