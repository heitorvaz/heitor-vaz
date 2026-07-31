-- Telemetria: runs e spans particionadas por mes, mais a manutencao das particoes.
--
-- Estas duas tabelas nao passam pelo drizzle-kit. Particionamento declarativo nao e
-- expressavel no schema do Drizzle, e deixar o kit gerar um CREATE TABLE comum aqui
-- produziria uma tabela nao particionada com o nome certo, que e o pior resultado
-- possivel: parece pronta e nao e. Por isso `src/schema/telemetry.ts` fica fora do
-- barrel que `drizzle.config.ts` enxerga, e o DDL real e este arquivo.
--
-- O raciocinio completo esta em packages/db/PARTITIONING.md.

CREATE TYPE run_status AS ENUM ('running', 'success', 'error', 'timeout', 'cancelled');
--> statement-breakpoint
CREATE TYPE span_type AS ENUM ('llm', 'tool', 'http', 'retrieval', 'agent', 'decision', 'human');
--> statement-breakpoint
CREATE TYPE pricing_source AS ENUM ('event', 'catalog', 'unpriced');
--> statement-breakpoint

-- Chave estrangeira SAINDO da tabela particionada e permitida (tenant_id, agent_id).
-- Entrando exigiria a chave primaria inteira, incluindo started_at, e por isso
-- spans.run_id nao tem FK: o started_at do span nao e o do run.
CREATE TABLE runs (
  id              uuid           NOT NULL DEFAULT gen_random_uuid(),
  tenant_id       uuid           NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id        uuid           NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  external_run_id text           NOT NULL,
  parent_run_id   text,
  status          run_status     NOT NULL,
  started_at      timestamptz    NOT NULL,
  ended_at        timestamptz,
  duration_ms     integer,
  end_user_ref    text,
  channel         text,
  input_ref       text,
  output_ref      text,
  tokens_in       integer        NOT NULL DEFAULT 0,
  tokens_out      integer        NOT NULL DEFAULT 0,
  tokens_cached   integer        NOT NULL DEFAULT 0,
  cost_usd        numeric(14, 6),
  cost_brl        numeric(14, 6),
  fx_rate         numeric(14, 6),
  fx_rate_date    date,
  pricing_source  pricing_source NOT NULL DEFAULT 'unpriced',
  error_code      text,
  error_message   text,
  tags            text[]         NOT NULL DEFAULT ARRAY[]::text[],
  metadata        jsonb          NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT runs_id_started_at_pk PRIMARY KEY (id, started_at)
) PARTITION BY RANGE (started_at);
--> statement-breakpoint

CREATE TABLE spans (
  id             uuid        NOT NULL DEFAULT gen_random_uuid(),
  tenant_id      uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id         uuid        NOT NULL,
  parent_span_id uuid,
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
--> statement-breakpoint

-- Quarentena para evento fora de faixa. A expectativa e que fique sempre vazia: ver a
-- secao 8 do PARTITIONING.md para o preco de ter linha aqui dentro.
CREATE TABLE runs_default PARTITION OF runs DEFAULT;
--> statement-breakpoint
CREATE TABLE spans_default PARTITION OF spans DEFAULT;
--> statement-breakpoint

-- Mesmo REVOKE que `app.ensure_month_partition` aplica em toda particao mensal. Estas
-- duas nascem fora da funcao, entao o invariante da secao 7 do PARTITIONING.md (nenhum
-- papel chega na particao por fora da mae) precisa ser repetido aqui.
REVOKE ALL ON runs_default FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON spans_default FROM PUBLIC;
--> statement-breakpoint

-- A unicidade de negocio e (tenant_id, agent_id, external_run_id). O started_at entra
-- por imposicao do particionamento, e o buraco que isso abre (mesmo run com started_at
-- diferente virando duas linhas) e fechado pelo worker, que trata started_at como
-- imutavel depois do primeiro evento.
CREATE UNIQUE INDEX runs_tenant_agent_external_key
  ON runs (tenant_id, agent_id, external_run_id, started_at);
--> statement-breakpoint

-- Indices na mae: o Postgres propaga para toda particao existente e futura. Criar por
-- particao seria garantia de esquecer no mes seguinte.
-- Todos comecam por tenant_id porque nenhuma consulta do produto existe sem ele.
CREATE INDEX runs_tenant_started_idx        ON runs (tenant_id, started_at);
--> statement-breakpoint
CREATE INDEX runs_tenant_agent_started_idx  ON runs (tenant_id, agent_id, started_at);
--> statement-breakpoint
CREATE INDEX runs_tenant_status_started_idx ON runs (tenant_id, status, started_at);
--> statement-breakpoint

-- Parcial: alimenta a fila de modelos sem preco do console StartU, que e um punhado de
-- linhas dentro de uma tabela muito grande.
CREATE INDEX runs_unpriced_idx ON runs (tenant_id, started_at)
  WHERE pricing_source = 'unpriced';
--> statement-breakpoint

CREATE INDEX spans_tenant_run_seq_idx ON spans (tenant_id, run_id, seq);
--> statement-breakpoint
CREATE INDEX spans_tenant_started_idx ON spans (tenant_id, started_at);
--> statement-breakpoint

-- Criacao idempotente de particao mensal.
--
-- A lista fechada de tabelas existe porque o nome entra em EXECUTE format. Sem ela, a
-- funcao viraria porta de execucao de DDL arbitraria para quem puder chama-la.
CREATE OR REPLACE FUNCTION app.ensure_month_partition(base_table text, month_start date)
RETURNS text
LANGUAGE plpgsql
SET timezone = 'UTC'
AS $$
DECLARE
  range_start    timestamptz := date_trunc('month', month_start::timestamptz);
  range_end      timestamptz := date_trunc('month', month_start::timestamptz) + interval '1 month';
  partition_name text;
BEGIN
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

  -- Particao e tabela com ACL propria: quem tiver SELECT direto nela le sem passar pela
  -- policy da mae. Nenhum papel da aplicacao recebe grant em particao.
  EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC', partition_name);

  RETURN partition_name;
EXCEPTION
  -- Duas chamadas simultaneas do agendador: quem perdeu a corrida so confirma o nome.
  WHEN duplicate_table THEN
    RETURN partition_name;
END
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION app.ensure_telemetry_partitions(months_ahead integer DEFAULT 2)
RETURNS SETOF text
LANGUAGE plpgsql
SET timezone = 'UTC'
AS $$
DECLARE
  base_table   text;
  month_offset integer;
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
--> statement-breakpoint

-- O mes corrente precisa existir antes do primeiro evento. A folga de dois meses cobre
-- um agendador parado por semanas sem ninguem perceber.
SELECT app.ensure_telemetry_partitions(2);
--> statement-breakpoint

ALTER TABLE runs ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE spans ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE runs FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE spans FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- Grant tabela a tabela, nunca ON ALL TABLES IN SCHEMA: a forma coletiva alcancaria as
-- particoes e daria acesso direto a elas, por fora da policy da mae.
GRANT SELECT ON runs, spans TO authenticated;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON runs, spans TO service_role;--> statement-breakpoint

-- DELETE so em spans, e so para o worker: reprocessar um run apaga e regrava os spans
-- dele, senao a waterfall duplicaria. Run nunca e apagado linha a linha, o expurgo dele
-- e DROP de particao inteira (secao 9 do PARTITIONING.md), entao runs nao leva DELETE.
-- BYPASSRLS do service_role dispensa a policy, nunca o privilegio: sem este GRANT o
-- replaceSpans do repositorio para com permissao negada.
GRANT DELETE ON spans TO service_role;--> statement-breakpoint

-- Leitura de execucao segue a mesma uniao de visibilidade dos agentes: member so
-- enxerga run de agente ao qual tem acesso.
CREATE POLICY runs_read ON runs FOR SELECT
  USING (
    (tenant_id IN (SELECT app.tenant_ids()) AND agent_id IN (SELECT app.visible_agent_ids()))
    OR app.is_startu_staff()
  );
--> statement-breakpoint

CREATE POLICY spans_read ON spans FOR SELECT
  USING (
    tenant_id IN (SELECT app.tenant_ids())
    AND run_id IN (
      SELECT r.id FROM runs r
      WHERE r.tenant_id = spans.tenant_id
        AND r.agent_id IN (SELECT app.visible_agent_ids())
    )
  );
--> statement-breakpoint

CREATE POLICY spans_staff_read ON spans FOR SELECT USING (app.is_startu_staff());
--> statement-breakpoint

-- Escrita de telemetria e exclusiva do worker, que entra por service_role. Nenhuma
-- policy de escrita para authenticated: o portal nunca cria nem edita execucao.
CREATE POLICY runs_service_write ON runs FOR ALL
  TO service_role USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY spans_service_write ON spans FOR ALL
  TO service_role USING (true) WITH CHECK (true);
