# Vyllo × Life Patterns: entrega para o agente Life Patterns (staging)

Contrato: `vyllo.activity.v1` (congelado na P0.2). Tudo aqui é fictício: não há
tokens, chaves, contas nem dados reais. A referência continua a ser o esquema
`../lp_contract_v1.schema.json`.

## O que está nesta pasta

| Caminho | O que é |
| --- | --- |
| `../lp_contract_v1.schema.json` | Esquema JSON congelado (draft 2020-12). As definições usadas abaixo estão em `$defs`. |
| `fixtures/index.json` | Lista de todas as fixtures: endpoint, estado HTTP, cabeçalhos, definição do esquema e nota. |
| `fixtures/connect/` | `start` e `token`: pedidos, respostas e todos os erros da ligação. |
| `fixtures/feed/` | `connection` e `events`: respostas 200 (títulos, basic, effective_from, vazia, ligação nova) e todos os erros. |
| `fixtures/permissions/` | A mesma ligação em quatro revisões seguidas de `grant` (o que fazer em cada uma está em `index.json`). |
| `fixtures/feed/event_show_episode_declared_second.json` | Um episódio declarado com hora: `date_basis: "declared"` e `date_precision: "second"`. |
| `generate.ts` | Gera e valida as fixtures (ver no fim). |

As fixtures de eventos foram produzidas pelo mesmo código que o `lp-feed` usa
(`functions/_shared/lp.ts`), a partir de linhas inventadas e com um segredo
HMAC falso. Os ids, as versões e o corte de `basic` são, por isso, exatamente
os do servidor. Todas validam contra o esquema.

## Configurar o staging

A Life Patterns só precisa de um valor de configuração:

```
VYLLO_BASE_URL = https://<ref-do-staging>.supabase.co/functions/v1
```

Os endpoints ficam em:

| Método | Caminho |
| --- | --- |
| POST | `${VYLLO_BASE_URL}/lp-connect/v1/start` |
| POST | `${VYLLO_BASE_URL}/lp-connect/v1/token` |
| POST | `${VYLLO_BASE_URL}/lp-connect/v1/revoke` (Bearer) |
| GET | `${VYLLO_BASE_URL}/lp-feed/v1/connection` (Bearer) |
| GET | `${VYLLO_BASE_URL}/lp-feed/v1/events?from=AAAA-MM-DD&to=AAAA-MM-DD&tz=<IANA>` (Bearer) |

- O `<ref-do-staging>` e a chave pública (anon) do staging são entregues pela
  Vyllo por um canal seguro, fora do repositório e fora do chat.
- **A chave pública não é obrigatória.** As duas funções estão publicadas sem
  verificação de JWT do Supabase: a autenticação é só o token `vlp_…` em
  `Authorization: Bearer`. Se a Life Patterns quiser enviar a chave pública
  no cabeçalho `apikey`, pode (é ignorada). Verificado em 2026-12-11: um GET
  sem chave nem token a `/lp-feed/v1/connection` responde
  `401 {"error":"invalid_token"}` da própria função.
- Nunca pedir, guardar nem usar a `service_role` nem um token de sessão Vyllo:
  o feed recusa ambos (`invalid_token`).
- Todas as respostas têm `Cache-Control: no-store`. Os erros 429 trazem
  `Retry-After` (segundos), igual a `retry_after` no corpo.
- O `access_token` é entregue uma única vez (`token_200`). Guardá-lo no
  armazenamento seguro do sistema; nunca o registar em logs.
- O `revoke` responde sempre `204` sem corpo (também para tokens já revogados
  ou desconhecidos).

## Fluxo de ligação (resumo)

1. `start` com as categorias e o detalhe pretendidos → mostrar `user_code`
   (ex. `KTRV-BQXM`). O `device_code` nunca se mostra.
2. O utilizador abre a Vyllo → Perfil → Ligações → Life Patterns, escreve ou
   cola o código, escolhe categorias, detalhe e histórico (desde hoje, 30 ou
   365 dias; 30 vem marcado), e confirma. Só pode dar o mesmo ou menos do que
   foi pedido.
3. `token` de `interval` em `interval` segundos: `authorization_pending` →
   continuar; `slow_down` → somar 5 s ao intervalo; `access_denied` → parar;
   `expired_token` → pedir um novo `start` (o código vale 10 minutos).
4. `token_200` → guardar o token e o `grant`.

## Permissões

- Antes de cada sincronização, ler `grant` (em `connection` ou na própria
  resposta de `events`). Se `grant.revision` subiu:
  - categoria retirada → apagar os eventos guardados dessa categoria;
  - `detail` passou a `basic` → apagar títulos, temporadas, episódios e
    `last_label` guardados e voltar a pedir a janela;
  - `history_from` mais tarde → apagar o que for anterior.
- As memórias que o utilizador acrescentou ao diário por iniciativa própria
  são da Life Patterns; a Vyllo não as apaga nem diz que as apaga.
- `connection_revoked` e `connection_expired` → purgar tudo o que veio da
  Vyllo para essa ligação. Uma ligação nova tem ids novos: nunca reaproveitar
  nem deduplicar por título e data.

## Diferenças face à tabela da P0.2 (já no relatório da P1A)

1. Um episódio declarado com hora sai com `date_precision: "second"` (ver a
   fixture dedicada). O esquema já o permitia.
2. `revoke` não tem limite de pedidos; responde sempre `204`.
3. `history_from` na aprovação usa o dia local enviado pela app Vyllo (aceite
   se estiver a um dia do dia UTC), senão o dia UTC.

## Conta fictícia autorizada no piloto (testes conjuntos)

Só as contas em `public.lp_pilot_users` podem aprovar um código; as outras
recebem "ainda não disponível". O piloto está vazio. Quando começarem os
testes conjuntos, e só com aprovação do responsável da Vyllo em cada vez:

1. A Life Patterns cria uma conta **fictícia** no staging, com um email de
   teste que controla (nunca uma conta pessoal real), numa build DEV da Vyllo
   ligada ao staging com `--dart-define=VYLLO_LIFE_PATTERNS=true`.
2. A Vyllo acrescenta essa conta ao piloto, só no staging:

   ```sql
   insert into public.lp_pilot_users (user_id)
   select id from auth.users where email = '<email de teste>';
   ```

3. Confirmar: `select count(*) from public.lp_pilot_users;` (o número de contas
   de teste esperado, e nenhuma outra).
4. No fim dos testes: desligar a ligação na app, depois

   ```sql
   delete from public.lp_pilot_users
    where user_id = (select id from auth.users where email = '<email de teste>');
   ```

   e apagar a conta de teste (apaga em cascata as ligações e deixa o token
   revogado: o feed passa a responder `connection_revoked`).

Nada disto se faz em produção: lá as tabelas e as funções ainda não existem.

## Voltar a gerar as fixtures

```
node supabase/tests/lp_handoff/generate.ts <node_modules com ajv@8 e ajv-formats@3>
```

Se alguma fixture deixar de validar contra o esquema, o script falha e não
escreve nada.
