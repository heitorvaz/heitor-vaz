-- Caminho sancionado de expurgo do audit_log.
--
-- O gatilho da migration 0002 bloqueia qualquer UPDATE ou DELETE, o que torna o log
-- imutavel mas tambem impede duas coisas que a spec exige (ARCHITECTURE.md secao 8):
-- retencao por tenant e exclusao a pedido do titular sob a LGPD. Sem uma saida, a
-- unica forma de atender um pedido de exclusao seria desligar o gatilho na mao em
-- producao, que e exatamente o que nao se quer.
--
-- A saida e estreita de proposito:
--
-- - UPDATE continua proibido sem excecao. Adulterar registro nunca e legitimo, e o
--   papel de manutencao nem sequer recebe o grant de UPDATE, entao esbarra na
--   permissao antes mesmo de chegar ao gatilho
-- - DELETE e permitido apenas para quem e membro de `cockpit_maintenance`
--
-- Nem `authenticated` nem `service_role` sao membros desse papel, entao nem o portal
-- nem o ingest conseguem apagar auditoria. O job de retencao e a rotina de exclusao
-- por titular assumem esse papel explicitamente, e a propria assuncao fica registrada
-- no log do banco.

-- O ALTER e incondicional de proposito: papel nao vive dentro de schema, entao
-- sobrevive ao `pnpm db:reset`. Um CREATE IF NOT EXISTS sozinho jamais corrigiria o
-- atributo de um papel que ja existisse sem ele.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cockpit_maintenance') THEN
    CREATE ROLE cockpit_maintenance NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint

-- BYPASSRLS porque o expurgo e cross-tenant por natureza: o job de retencao varre
-- todos os tenants e nao age em nome de nenhum usuario.
ALTER ROLE cockpit_maintenance NOLOGIN BYPASSRLS;
--> statement-breakpoint

GRANT USAGE ON SCHEMA public TO cockpit_maintenance;
--> statement-breakpoint
GRANT SELECT, DELETE ON audit_log TO cockpit_maintenance;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION app.reject_audit_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_has_role(current_user, 'cockpit_maintenance', 'MEMBER') THEN
    RETURN OLD;
  END IF;

  RAISE EXCEPTION 'audit_log e imutavel: % nao e permitido para o papel %', TG_OP, current_user
    USING ERRCODE = 'insufficient_privilege';
END
$$;
