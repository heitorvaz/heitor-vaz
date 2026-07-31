-- Alinha a criacao de particao mensal com a secao 5 do packages/db/PARTITIONING.md.
--
-- A migration 0007 entregou `app.ensure_month_partition` sem tres coisas que o documento
-- exige, e a falta das tres tem consequencia:
--
-- 1. **`SECURITY DEFINER` e `SET search_path`.** Sem definer, o `CREATE TABLE` interno
--    roda com o papel de quem chamou. `service_role` tem `USAGE` no schema `public` e
--    nunca `CREATE` (migration 0004), entao o job de particao chamado pelo worker pararia
--    com `permission denied for schema public` exatamente na virada de mes, que e o unico
--    dia em que a chamada faz alguma coisa. A lista fechada de tabelas e o `format('%I')`
--    em todo identificador sao o que tornam o definer seguro, e o `search_path` fixo fecha
--    o resto
-- 2. **`REVOKE` nomeando os papeis da aplicacao.** `REVOKE ALL ... FROM PUBLIC` nao tira
--    privilegio concedido a papel nomeado, e todo projeto Supabase carrega um
--    `ALTER DEFAULT PRIVILEGES` no schema `public` que concede tudo em tabela nova para
--    `anon`, `authenticated` e `service_role`. Com ele, cada particao mensal criada em
--    producao nasce com `arwdDxt` para `authenticated`, e ai `SELECT * FROM runs` devolve
--    so o tenant da sessao enquanto `SELECT * FROM runs_2026_10` devolve todos: e o
--    vazamento entre tenants pela porta dos fundos descrito na secao 7. Localmente o
--    buraco nao aparece, porque o Postgres do docker-compose nao tem esse default
--    privilege, e por isso o teste de ACL da 0007 passava com a funcao errada
-- 3. **`REVOKE`/`GRANT EXECUTE` das duas funcoes.** Elas nasceram executaveis por
--    `PUBLIC`, o que da a qualquer papel a porta de criar tabela no schema `public` assim
--    que a funcao virar definer
--
-- Alem de corrigir a funcao, esta migration reaplica o REVOKE nomeado em toda particao ja
-- existente, inclusive `runs_default` e `spans_default`, que nasceram fora da funcao.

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
  -- A lista fechada existe porque o nome da tabela entra em EXECUTE format. Sem ela, a
  -- funcao viraria porta de execucao de DDL arbitraria, e com SECURITY DEFINER isso
  -- passaria a rodar como dono do schema.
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
  -- policy da mae. Nenhum papel da aplicacao recebe grant em particao, e por isso o
  -- REVOKE nomeia os papeis alem de PUBLIC (secao 7 do PARTITIONING.md).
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
--> statement-breakpoint

REVOKE EXECUTE ON FUNCTION app.ensure_month_partition(text, date) FROM PUBLIC;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION app.ensure_telemetry_partitions(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.ensure_month_partition(text, date) TO service_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.ensure_telemetry_partitions(integer) TO service_role;
--> statement-breakpoint

-- Particao criada antes desta migration levou apenas o REVOKE de PUBLIC. Reaplicar o
-- nomeado e o que fecha o invariante tambem para o que ja existe, incluindo as duas
-- particoes default.
DO $$
DECLARE
  partition_name text;
  app_role       text;
BEGIN
  FOR partition_name IN
    SELECT c.relname
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent IN ('public.runs'::regclass, 'public.spans'::regclass)
  LOOP
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC', partition_name);

    FOR app_role IN
      SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role')
    LOOP
      EXECUTE format('REVOKE ALL ON public.%I FROM %I', partition_name, app_role);
    END LOOP;
  END LOOP;
END
$$;
