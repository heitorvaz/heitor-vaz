-- RLS das tabelas de ingestao, mais o papel de servico que o ingest usa.
--
-- O ingest nao age em nome de um usuario: ele age em nome de uma chave, que ja
-- resolve tenant e connection. Nao existe JWT de usuario para as politicas lerem,
-- entao ele conecta como `service_role`, que e o mesmo nome que o Supabase usa.
--
-- Esse papel ignora RLS de proposito, e por isso todo acesso do ingest continua
-- filtrando por `tenant_id` explicitamente. A protecao ali e o filtro da aplicacao
-- mais o escopo da propria chave, nao a RLS.

-- Mesmo cuidado da 0005: papel sobrevive ao `pnpm db:reset`, entao o atributo e
-- garantido por um ALTER incondicional e nao pelo CREATE.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint

ALTER ROLE service_role NOLOGIN BYPASSRLS;
--> statement-breakpoint

GRANT USAGE ON SCHEMA public, app TO service_role;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO service_role;
--> statement-breakpoint

ALTER TABLE ingest_keys ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE events_raw ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE ingest_keys FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE events_raw FORCE ROW LEVEL SECURITY;--> statement-breakpoint

GRANT SELECT, INSERT, UPDATE, DELETE ON ingest_keys, events_raw TO authenticated;
--> statement-breakpoint

-- A chave em si nunca sai daqui, mas o admin precisa ver prefixo, uso e revogacao
-- para gerenciar as conexoes dele.
CREATE POLICY ingest_keys_read ON ingest_keys FOR SELECT
  USING (
    app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]) OR app.is_startu_staff()
  );
--> statement-breakpoint
CREATE POLICY ingest_keys_write ON ingest_keys FOR ALL
  USING (
    app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]) OR app.is_startu_staff()
  )
  WITH CHECK (
    app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]) OR app.is_startu_staff()
  );
--> statement-breakpoint

-- O log de recebimento alimenta a tela de conexoes, entao admin le o do proprio
-- tenant. A escrita e so do ingest, que passa por fora via service_role.
CREATE POLICY events_raw_read ON events_raw FOR SELECT
  USING (
    app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]) OR app.is_startu_staff()
  );
