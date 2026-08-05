# Particionamento de `runs` e `spans`

`runs` e `spans` sao particionadas por mes, por RANGE em `started_at`
(ARCHITECTURE.md secao 2.3, notas de implementacao). E o que adia a necessidade de
ClickHouse ou Timescale e o que faz expurgo por retencao custar um `DROP TABLE` em vez
de um `DELETE` de milhoes de linhas.

O Drizzle nao expressa particionamento declarativo. As definicoes em
`src/schema/telemetry.ts` existem para tipagem e para o repositorio montar query com
coluna conferida em tempo de compilacao. Elas ficam de fora do barrel
`src/schema/index.ts`, que e o que `drizzle.config.ts` enxerga, justamente para o
drizzle-kit nao gerar um `CREATE TABLE` comum das duas. O DDL real e este documento, e
ele entra por migration custom, como ja acontece com RLS, trigger e funcao
(`0002_tenancy_rls.sql`).

Ordem da migration: tipos, tabelas mae, particoes default, indices, RLS, funcoes de
manutencao, particoes do mes corrente e dos dois seguintes, agendamento.

---

## 1. Tabelas mae

Os tres enums abaixo estao declarados em `src/schema/telemetry.ts`. Se o drizzle-kit ja
os tiver gerado na migration anterior, remova os `CREATE TYPE` daqui.

```sql
CREATE TYPE run_status AS ENUM ('running', 'success', 'error', 'timeout', 'cancelled');
CREATE TYPE span_type AS ENUM ('llm', 'tool', 'http', 'retrieval', 'agent', 'decision', 'human');
CREATE TYPE pricing_source AS ENUM ('event', 'catalog', 'unpriced');
```

```sql
CREATE TABLE runs (
  id              uuid        NOT NULL DEFAULT gen_random_uuid(),
  tenant_id       uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id        uuid        NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  external_run_id text        NOT NULL,
  parent_run_id   text,
  status          run_status  NOT NULL,
  started_at      timestamptz NOT NULL,
  ended_at        timestamptz,
  duration_ms     integer,
  end_user_ref    text,
  channel         text,
  input_ref       text,
  output_ref      text,
  tokens_in       integer     NOT NULL DEFAULT 0,
  tokens_out      integer     NOT NULL DEFAULT 0,
  tokens_cached   integer     NOT NULL DEFAULT 0,
  cost_usd        numeric(14, 6),
  cost_brl        numeric(14, 6),
  fx_rate         numeric(14, 6),
  fx_rate_date    date,
  pricing_source  pricing_source NOT NULL DEFAULT 'unpriced',
  error_code      text,
  error_message   text,
  tags            text[]      NOT NULL DEFAULT ARRAY[]::text[],
  metadata        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT runs_id_started_at_pk PRIMARY KEY (id, started_at)
) PARTITION BY RANGE (started_at);
```

```sql
CREATE TABLE spans (
  id             uuid        NOT NULL DEFAULT gen_random_uuid(),
  tenant_id      uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id         uuid        NOT NULL,
  parent_span_id uuid,
  -- Identidade estavel do span, criada pela migration 0012. Anulaveis por causa das
  -- linhas anteriores a ela, que continuam legiveis e ficam fora do upsert.
  source_event_id text,
  source_index    integer,
  seq            integer     NOT NULL DEFAULT 0,
  type           span_type   NOT NULL,
  name           text        NOT NULL,
  started_at     timestamptz NOT NULL,
  duration_ms    integer,
  status         text,
  provider       text,
  model          text,
  tokens_in      integer     NOT NULL DEFAULT 0,
  tokens_out     integer     NOT NULL DEFAULT 0,
  tokens_cached  integer     NOT NULL DEFAULT 0,
  cost_usd       numeric(14, 6),
  payload_ref    text,
  metadata       jsonb       NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT spans_id_started_at_pk PRIMARY KEY (id, started_at)
) PARTITION BY RANGE (started_at);
```

Dois pontos que nao sao obvios:

- **Chave estrangeira saindo da tabela particionada e permitida** (`tenant_id` e
  `agent_id` apontando para tabelas normais). Chave estrangeira **entrando** exigiria a
  chave primaria inteira, incluindo `started_at`. Por isso `spans.run_id` nao tem FK: o
  `started_at` do span nao e o do run, entao nao existe par valido para referenciar. O
  vinculo e responsabilidade do worker, que grava run e spans na mesma transacao
- Os nomes `runs_id_started_at_pk` e `spans_id_started_at_pk` sao os que o Drizzle gera
  para `primaryKey({ columns: [id, startedAt] })`. Manter esses nomes evita que o
  drizzle-kit proponha recriar a constraint na proxima geracao

---

## 2. Chaves primaria e unica

O Postgres exige que **a coluna de particao faca parte de toda chave primaria e de toda
restricao unica** de uma tabela particionada. Sem `started_at` nelas, o `CREATE TABLE`
falha.

```sql
CREATE UNIQUE INDEX runs_tenant_agent_external_key
  ON runs (tenant_id, agent_id, external_run_id, started_at);
```

A unicidade de negocio continua sendo `(tenant_id, agent_id, external_run_id)`, que e o
que da idempotencia ao worker (CLAUDE.md secao 4, regra 6). O `started_at` esta ali por
imposicao do particionamento, e isso abre um buraco real: o mesmo run gravado duas vezes
com `started_at` diferente passa pela unica e vira duas linhas.

Fechar o buraco e responsabilidade do worker, em duas regras:

1. **`started_at` e imutavel depois do primeiro evento do run.** A ordem de derivacao e
   `run.started_at` do evento, depois `ended_at - duration_ms`, depois `ts` do evento.
   Nunca `now()`: o relogio da ingestao espalharia o mesmo run por particoes diferentes
2. **Evento que nao traz `started_at` resolve o run existente antes de inserir**, com
   janela de tempo para o Postgres podar particoes:

```sql
SELECT id, started_at
FROM runs
WHERE tenant_id = $1
  AND agent_id = $2
  AND external_run_id = $3
  AND started_at >= $4::timestamptz - interval '7 days'
  AND started_at <= $4::timestamptz + interval '7 days'
ORDER BY started_at ASC
LIMIT 1;
```

Achou, faz `UPDATE ... WHERE id = ... AND started_at = ...`. Nao achou, insere com
`ON CONFLICT (tenant_id, agent_id, external_run_id, started_at) DO UPDATE`.

O `$4` e o instante do evento. Sem a janela, a consulta varreria todas as particoes.

**A janela e simetrica de proposito.** Olhar so para tras parece bastar, porque evento
anterior do mesmo run aconteceu antes deste, mas o `started_at` gravado nem sempre e o
instante real do inicio: um `run.finished` que chega primeiro grava
`ended_at - duration_ms`, e `duration_ms` arredondado para baixo poe esse valor alguns
milissegundos **depois** do inicio real. O `run.started` seguinte traz um `ts` anterior a
isso, nao acha a linha e insere a segunda, que e exatamente o buraco que esta secao
existe para fechar. Com concorrencia no worker a inversao de ordem dentro de um lote e
comum, entao o caso nao e teorico. O custo da simetria e uma particao a mais na poda.

**A ordem e crescente**, e nao decrescente, para que base que ja acumulou duplicata antes
da correcao convirja sempre para o `started_at` mais antigo, que e o mais proximo do
inicio real.

### 2.1 Precedencia do status no `ON CONFLICT`

O `UPDATE` do upsert nao pode fazer `status = EXCLUDED.status` cru. `step.completed` e
`metric.custom` nao afirmam desfecho nenhum, entao o worker os manda como `running`; um
deles chegando depois do `run.finished` rebaixaria o run de `success` para `running`. Como
`agent_metrics_daily` deriva de `runs.status`, o efeito e a metrica do dia perder o
sucesso e a tela mostrar em andamento um run com custo fechado.

```sql
status = CASE
           WHEN EXCLUDED.status = 'running' AND runs.status <> 'running' THEN runs.status
           ELSE EXCLUDED.status
         END
```

Desfecho terminal continua sobrescrevendo desfecho terminal: a origem pode corrigir de
`success` para `error`.

---

## 3. Convencao de nome e particao de exemplo

`<tabela>_AAAA_MM`, sempre em UTC: `runs_2026_07`, `spans_2026_07`. O nome ordena
alfabeticamente na mesma ordem cronologica, o que facilita o expurgo por retencao.

Faixa fechada no inicio e aberta no fim, exatamente um mes:

```sql
CREATE TABLE runs_2026_07 PARTITION OF runs
  FOR VALUES FROM (TIMESTAMPTZ '2026-07-01 00:00:00+00')
  TO            (TIMESTAMPTZ '2026-08-01 00:00:00+00');

CREATE TABLE spans_2026_07 PARTITION OF spans
  FOR VALUES FROM (TIMESTAMPTZ '2026-07-01 00:00:00+00')
  TO            (TIMESTAMPTZ '2026-08-01 00:00:00+00');
```

Os limites levam `+00` explicito de proposito. Sem o fuso, o Postgres interpreta a
string no `TimeZone` da sessao, e uma sessao em `America/Sao_Paulo` criaria a particao
deslocada em tres horas.

---

## 4. Particao default

Rede de seguranca contra evento fora de faixa. Ver secao 8 para o custo dela.

```sql
CREATE TABLE runs_default PARTITION OF runs DEFAULT;
CREATE TABLE spans_default PARTITION OF spans DEFAULT;

REVOKE ALL ON runs_default, spans_default FROM PUBLIC, anon, authenticated, service_role;
```

As duas nascem fora da funcao da secao 5, entao o `REVOKE` precisa ser repetido aqui.
O motivo de ele nomear os papeis, e nao so `PUBLIC`, esta na secao 7.

---

## 5. Funcao de criacao, idempotente

```sql
CREATE OR REPLACE FUNCTION app.ensure_month_partition(base_table text, month_start date)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET timezone = 'UTC'
AS $$
DECLARE
  range_start    timestamptz := date_trunc('month', month_start::timestamptz);
  range_end      timestamptz := date_trunc('month', month_start::timestamptz) + interval '1 month';
  partition_name text;
  app_role       text;
BEGIN
  -- A lista fechada existe porque o nome da tabela entra em EXECUTE format. Sem ela,
  -- a funcao viraria uma porta de execucao de DDL arbitraria.
  IF base_table NOT IN ('runs', 'spans') THEN
    RAISE EXCEPTION 'particionamento mensal so existe para runs e spans, recebido %', base_table;
  END IF;

  partition_name := format('%s_%s', base_table, to_char(range_start, 'YYYY_MM'));

  IF to_regclass(format('public.%I', partition_name)) IS NOT NULL THEN
    RETURN partition_name;
  END IF;

  EXECUTE format(
    'CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
    partition_name, base_table, range_start, range_end
  );

  -- Particao nasce sem privilegio nenhum: ver secao 7. `FROM PUBLIC` sozinho nao basta,
  -- porque privilegio concedido a papel nomeado nao sai por PUBLIC, e no Supabase existe
  -- um ALTER DEFAULT PRIVILEGES que da tudo em tabela nova para anon, authenticated e
  -- service_role. Por isso o REVOKE nomeia os papeis da aplicacao que existirem.
  EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC', partition_name);

  FOR app_role IN
    SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON public.%I FROM %I', partition_name, app_role);
  END LOOP;

  RETURN partition_name;
EXCEPTION
  -- Duas chamadas simultaneas do agendador: quem perdeu a corrida so confirma o nome.
  WHEN duplicate_table THEN
    RETURN partition_name;
END
$$;
```

O `SET timezone = 'UTC'` vale para todo o corpo, inclusive para a conversao de
`month_start` e para o `to_char` do nome. Sem ele, o resultado dependeria do fuso de
quem chamou.

O `SECURITY DEFINER` nao e enfeite. Quem chama a funcao no dia a dia e o worker, que
entra como `service_role`, e `service_role` tem `USAGE` no schema `public`, nunca
`CREATE` (migration `0004`). Sem definer, o fallback da secao seguinte para com
`permission denied for schema public` no `CREATE TABLE` interno, justamente na virada de
mes em que a particao ainda nao existe. A lista fechada de tabelas e o `format('%I')` em
todo identificador sao o que tornam o definer seguro, e o `SET search_path` fecha o
resto. Pelo mesmo motivo o `EXECUTE` fica explicito logo abaixo, em vez de sobrar para
`PUBLIC`.

```sql
CREATE OR REPLACE FUNCTION app.ensure_telemetry_partitions(months_ahead integer DEFAULT 2)
RETURNS SETOF text
LANGUAGE plpgsql
SET timezone = 'UTC'
AS $$
DECLARE
  base_table    text;
  month_offset  integer;
BEGIN
  FOREACH base_table IN ARRAY ARRAY['runs', 'spans'] LOOP
    FOR month_offset IN 0..months_ahead LOOP
      RETURN NEXT app.ensure_month_partition(
        base_table,
        (date_trunc('month', now()) + make_interval(months => month_offset))::date
      );
    END LOOP;
  END LOOP;
END
$$;
```

Quem pode chamar as duas:

```sql
REVOKE EXECUTE ON FUNCTION app.ensure_month_partition(text, date) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app.ensure_telemetry_partitions(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ensure_month_partition(text, date) TO service_role;
GRANT EXECUTE ON FUNCTION app.ensure_telemetry_partitions(integer) TO service_role;
```

Chamada uma vez na propria migration, para o mes corrente ja existir antes do primeiro
evento:

```sql
SELECT app.ensure_telemetry_partitions(2);
```

E agendada. Com `pg_cron` disponivel (e o caso no Supabase):

```sql
SELECT cron.schedule(
  'cockpit_ensure_telemetry_partitions',
  '0 3 * * *',
  $$SELECT app.ensure_telemetry_partitions(2)$$
);
```

Sem `pg_cron`, o worker roda `SELECT app.ensure_telemetry_partitions(2)` no job diario de
rollup. A funcao e idempotente, entao rodar todo dia nao custa nada, e a folga de dois
meses cobre um agendador parado por semanas sem ninguem perceber.

---

## 6. Indices: quais e em qual nivel

**Na mae.** O Postgres propaga para toda particao existente e para toda particao futura,
que ja nasce com os indices prontos. Criar por particao a mao seria garantia de
esquecimento no mes seguinte.

```sql
CREATE INDEX runs_tenant_started_idx        ON runs (tenant_id, started_at);
CREATE INDEX runs_tenant_agent_started_idx  ON runs (tenant_id, agent_id, started_at);
CREATE INDEX runs_tenant_status_started_idx ON runs (tenant_id, status, started_at);
CREATE INDEX runs_unpriced_idx              ON runs (tenant_id, started_at)
  WHERE pricing_source = 'unpriced';

CREATE INDEX spans_tenant_run_seq_idx  ON spans (tenant_id, run_id, seq);
CREATE INDEX spans_tenant_started_idx  ON spans (tenant_id, started_at);

CREATE UNIQUE INDEX spans_source_identity_key
  ON spans (tenant_id, run_id, source_event_id, source_index, started_at)
  WHERE source_event_id IS NOT NULL;
```

Todos comecam por `tenant_id` porque nenhuma consulta do produto existe sem ele
(CLAUDE.md secao 4, regra 1). `runs_unpriced_idx` e parcial: alimenta a fila de modelos
sem preco do console StartU (ARCHITECTURE.md secao 6), que e um punhado de linhas dentro
de uma tabela muito grande.

`spans_source_identity_key` merece a mesma ressalva que a unica de `runs`: ela carrega
`started_at` por imposicao do particionamento, e nesse caso a coluna **nao** e estavel,
porque passo sem instante proprio herda o do run e o do run pode recuar. Por isso o
`upsertSpans` nao usa `ON CONFLICT` contra ela: ele procura pela identidade sem prender o
`started_at` e move a linha quando ela mudou de mes. O indice fica como rede contra
duplicata dentro da particao e como registro da chave no schema.

Nao ha indice so em `started_at`. A poda de particao ja resolve o recorte por mes, e o
recorte fino dentro do mes sai dos indices compostos acima.

**Por particao, apenas em dois casos:**

1. Indice novo em tabela ja grande. `CREATE INDEX` na mae pega ACCESS EXCLUSIVE e nao
   aceita `CONCURRENTLY`. O caminho sem bloqueio longo e criar invalido na mae, criar
   concorrente em cada particao e anexar. O indice da mae fica valido sozinho quando a
   ultima particao e anexada:

```sql
CREATE INDEX runs_channel_idx ON ONLY runs (tenant_id, channel, started_at);

CREATE INDEX CONCURRENTLY runs_2026_07_channel_idx
  ON runs_2026_07 (tenant_id, channel, started_at);
ALTER INDEX runs_channel_idx ATTACH PARTITION runs_2026_07_channel_idx;
-- repetir para cada particao existente
```

2. Indice sazonal, que so faz sentido em um mes especifico (investigacao de incidente,
   por exemplo). Criar direto na particao e derrubar depois, sem sujar a mae.

---

## 7. RLS, privilegios e o risco novo

`ENABLE` e `FORCE ROW LEVEL SECURITY` vao na mae, junto das policies, na migration de
RLS da telemetria. O padrao e o de `0002_tenancy_rls.sql`: filtro por
`app.tenant_ids()` mais `app.visible_agent_ids()` em `runs`, porque member so enxerga os
agentes aos quais tem acesso.

O detalhe que morde: **particao e uma tabela com ACL propria**. Consulta que entra pela
mae tem privilegio e policy verificados na mae, mas quem tem `SELECT` direto na particao
le a particao sem passar por nada disso. Tres regras:

- A funcao da secao 5 revoga tudo em cada particao nova, de `PUBLIC` **e de cada papel
  da aplicacao**. Nenhum papel recebe grant em particao: `authenticated` e `service_role`
  acessam sempre pela mae
- **`REVOKE ... FROM PUBLIC` sozinho nao cumpre esse invariante.** Privilegio concedido a
  papel nomeado nao sai por `PUBLIC`, e todo projeto Supabase ja vem com um
  `ALTER DEFAULT PRIVILEGES` no schema `public` concedendo tudo em tabela nova para
  `anon`, `authenticated` e `service_role`. Com ele, a particao criada pelo dono da
  migration nasce com `arwdDxt` para `authenticated`, e ai a conta fecha do jeito errado:
  `SELECT count(*) FROM runs` devolve so o tenant da sessao e
  `SELECT count(*) FROM runs_2026_07` devolve a tabela inteira, de todos os tenants. E
  vazamento entre tenants pela porta dos fundos
- **Nunca mais rodar `GRANT ... ON ALL TABLES IN SCHEMA public`** depois que houver
  particao. As migrations `0002` e `0004` usam essa forma, e ela e inofensiva enquanto
  nao existe tabela particionada. Daqui em diante, grant tabela a tabela

A verificacao cabe em uma consulta, e vale como teste de regressao depois de cada
criacao de particao:

```sql
SELECT c.relname, a.grantee::regrole::text AS papel, a.privilege_type
FROM pg_class c
JOIN pg_inherits i ON i.inhrelid = c.oid
CROSS JOIN LATERAL aclexplode(c.relacl) a
WHERE i.inhparent IN ('runs'::regclass, 'spans'::regclass)
  AND a.grantee <> c.relowner
  AND a.grantee <> 0;
```

Qualquer linha aqui e defeito: alguem que nao e o dono tem privilegio direto na
particao, ou seja, existe caminho de leitura que nao passa pela policy da mae. A
comparacao e por concessionario, e nao por `relacl IS NOT NULL`, porque o proprio
`REVOKE` materializa a ACL do dono e deixaria a consulta acusando particao correta.

---

## 8. Evento com `started_at` fora de qualquer particao

Sem particao default, o `INSERT` falha com SQLSTATE `23514`:

```
no partition of relation "runs" found for row
```

As causas reais sao tres: relogio adiantado na origem, que manda um run no futuro;
backfill de historico antigo em cliente novo; e agendador de particao parado por tempo
demais.

Como nao perder dado, em camadas:

1. **Particao default existe** (secao 4). A linha cai nela e nada se perde. E uma
   quarentena, nao um destino: a expectativa e que esteja sempre vazia
2. **Monitoramento.** Alerta quando a default deixa de estar vazia. A consulta e barata:

```sql
SELECT count(*) FROM runs_default;
SELECT count(*) FROM spans_default;
```

3. **Falha de insercao nunca vira descarte.** Se por qualquer motivo o `INSERT` falhar,
   o job volta para a fila e termina na DLQ, com `events_raw.error` preenchido. O evento
   bruto continua em object storage e pode ser reprocessado
4. **Data absurda e recusada, nunca corrigida.** `started_at` a mais de 48 horas no
   futuro e sintoma de relogio errado na origem. O worker marca o evento com erro
   explicito e nao o processa. Ajustar a data para caber na particao seria inventar
   dado, que e exatamente o que a regra 9 do CLAUDE.md proibe

O preco da default e este: **enquanto ela contiver linhas de um mes, a particao daquele
mes nao pode ser criada.** O `CREATE TABLE ... PARTITION OF` falha com
`updated partition constraint for default partition ... would be violated by some row`.
Drenar antes, em transacao unica:

```sql
BEGIN;

-- DETACH pega ACCESS EXCLUSIVE na mae. Rodar em janela de baixo trafego.
ALTER TABLE runs DETACH PARTITION runs_default;

SELECT app.ensure_month_partition('runs', DATE '2026-09-01');

WITH moved AS (
  DELETE FROM runs_default
  WHERE started_at >= TIMESTAMPTZ '2026-09-01 00:00:00+00'
    AND started_at <  TIMESTAMPTZ '2026-10-01 00:00:00+00'
  RETURNING *
)
INSERT INTO runs SELECT * FROM moved;

ALTER TABLE runs ATTACH PARTITION runs_default DEFAULT;

COMMIT;
```

O `ATTACH` no fim revalida a default inteira, e por isso a drenagem precisa acontecer
antes dele, dentro da mesma transacao. O mesmo bloco vale para `spans`, trocando os
nomes.

Manter a folga de dois meses da secao 5 e o que faz esse procedimento ser excecao, e nao
rotina.

---

## 9. Retencao

Expurgo de mes inteiro e desanexar e derrubar, nao `DELETE`:

```sql
ALTER TABLE runs DETACH PARTITION runs_2025_01;
DROP TABLE runs_2025_01;
```

Metrica agregada nao e afetada: `agent_metrics_daily` nao e particionada e fica para
sempre, enquanto payload em object storage tem TTL proprio por tenant
(ARCHITECTURE.md secao 8). Dropar particao de `runs` apaga o detalhe da execucao, nunca
o historico de custo do cliente.
