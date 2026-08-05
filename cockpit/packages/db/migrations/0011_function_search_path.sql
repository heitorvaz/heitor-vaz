-- Fecha o `search_path` das tres funcoes que ainda o tinham mutavel.
--
-- Apontado pelo linter do Supabase (`function_search_path_mutable`) na primeira
-- publicacao. As funcoes que ja nasceram `SECURITY DEFINER` sempre fixaram o
-- `search_path`, porque ali o risco e obvio: elas rodam com os privilegios do dono. As
-- tres daqui ficaram de fora justamente por **nao** serem DEFINER, e essa e a leitura
-- que estava errada.
--
-- `app.current_user_id` e a mais relevante das tres, e o motivo merece registro: ela e a
-- funcao que a RLS usa para saber **quem** e o ator. Ela aparece direto no `USING` de
-- varias policies, e ali quem manda no `search_path` e a sessao que esta consultando, e
-- nao o dono da funcao. Uma sessao que consiga colocar um schema proprio na frente de
-- `pg_catalog` passa a decidir o que `coalesce` e `nullif` significam dentro do corpo
-- dela, e portanto que id o sistema enxerga. Isso e o isolamento entre tenants inteiro
-- pendurado num parametro de sessao.
--
-- Na configuracao atual do Supabase o papel `authenticated` nao consegue criar schema,
-- entao o ataque nao esta disponivel hoje. A correcao entra assim mesmo: o produto
-- inteiro se apoia nessa funcao, e depender de um privilegio que alguem pode afrouxar
-- mais tarde, num painel, e depender da coisa errada.
--
-- `pg_catalog` vem primeiro de proposito. Toda referencia a objeto proprio no corpo
-- destas funcoes ja e qualificada por schema, entao fixar o caminho nao muda
-- comportamento nenhum.

CREATE OR REPLACE FUNCTION app.current_user_id() RETURNS uuid
LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT NULLIF(
    COALESCE(
      current_setting('request.jwt.claims', true)::jsonb ->> 'sub',
      current_setting('app.current_user_id', true)
    ),
    ''
  )::uuid;
$$;
--> statement-breakpoint

-- Gatilho de imutabilidade do audit_log. Ele nao e DEFINER, mas roda em toda tentativa
-- de UPDATE ou DELETE na auditoria, que e exatamente onde alguem tentando encobrir
-- rastro chegaria.
CREATE OR REPLACE FUNCTION app.reject_audit_mutation() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_has_role(current_user, 'cockpit_maintenance', 'MEMBER') THEN
    RETURN OLD;
  END IF;

  RAISE EXCEPTION 'audit_log e imutavel: % nao e permitido para o papel %', TG_OP, current_user
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint

-- Esta chama `app.ensure_month_partition`, que e SECURITY DEFINER e cria tabela. O
-- caminho ate ela ja e qualificado, e agora tambem e fixo.
CREATE OR REPLACE FUNCTION app.ensure_telemetry_partitions(months_ahead integer DEFAULT 2)
RETURNS SETOF text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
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

-- O `REVOKE`/`GRANT` da 0009 vale para a assinatura, e `CREATE OR REPLACE` preserva os
-- privilegios existentes. A reaplicacao aqui e por seguranca, para o caso de a funcao
-- ser recriada num ambiente que nunca passou pela 0009.
REVOKE EXECUTE ON FUNCTION app.ensure_telemetry_partitions(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.ensure_telemetry_partitions(integer) TO service_role;

-- Nao corrigido de proposito: `citext` instalada no schema `public`.
--
-- O linter tambem aponta isso, e a recomendacao geral do Supabase e por a extensao num
-- schema separado. Aqui ela e anterior a tudo: `tenants.slug`, `users.email` e
-- `agents.key` sao colunas `citext`, e mover a extensao com coluna dependente exige
-- derrubar e recriar essas colunas, com os indices unicos e as chaves estrangeiras que
-- dependem delas. O ganho e organizacional, o risco e de perda de dado, e a troca nao
-- compensa num banco que ja tem schema publicado. Fica registrado como divergencia
-- consciente do linter.
