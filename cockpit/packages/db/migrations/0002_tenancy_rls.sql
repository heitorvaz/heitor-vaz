-- Tenancy: papeis, funcoes de apoio, RLS e as constraints de negocio.
--
-- Nada disso e expressavel no schema do Drizzle, entao vem como migration custom,
-- que continua sendo gerada e versionada pelo drizzle-kit (CLAUDE.md secao 7).
--
-- O modelo de identidade e o do Supabase: o id do usuario chega no JWT em
-- `request.jwt.claims->>'sub'`, que e exatamente o que `auth.uid()` le. As funcoes
-- abaixo leem a mesma claim direto, para que as politicas rodem identicas no Supabase
-- e no Postgres local dos testes, sem depender do schema interno `auth`.

CREATE SCHEMA IF NOT EXISTS app;
--> statement-breakpoint

-- No Supabase estes papeis ja existem. Local, precisam ser criados para que o teste
-- de RLS consiga rodar como usuario comum, e nao como dono das tabelas.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint

GRANT USAGE ON SCHEMA public, app TO anon, authenticated;
--> statement-breakpoint

-- Id do usuario autenticado, ou NULL quando nao ha sessao.
CREATE OR REPLACE FUNCTION app.current_user_id() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(
    COALESCE(
      current_setting('request.jwt.claims', true)::jsonb ->> 'sub',
      current_setting('app.current_user_id', true)
    ),
    ''
  )::uuid;
$$;
--> statement-breakpoint

-- SECURITY DEFINER de proposito: a funcao precisa ler `users` ignorando a RLS da
-- propria `users`, senao a politica se referencia e entra em recursao.
CREATE OR REPLACE FUNCTION app.is_startu_staff() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT COALESCE(
    (SELECT u.is_startu_staff FROM users u WHERE u.id = app.current_user_id()),
    false
  );
$$;
--> statement-breakpoint

-- Tenants em que o usuario tem membership ativa. Mesmo motivo para SECURITY DEFINER.
CREATE OR REPLACE FUNCTION app.tenant_ids() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT m.tenant_id
  FROM memberships m
  WHERE m.user_id = app.current_user_id()
    AND m.status = 'active';
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION app.has_tenant_role(target_tenant uuid, roles membership_role[])
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM memberships m
    WHERE m.user_id = app.current_user_id()
      AND m.tenant_id = target_tenant
      AND m.status = 'active'
      AND m.role = ANY(roles)
  );
$$;
--> statement-breakpoint

-- Visibilidade de agente, resolvida por uniao (ARCHITECTURE.md secao 2.2):
-- acesso direto, acesso por time, ownership. Admin do tenant ve todos.
CREATE OR REPLACE FUNCTION app.visible_agent_ids() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT a.id
  FROM agents a
  WHERE app.has_tenant_role(a.tenant_id, ARRAY['admin']::membership_role[])
     OR app.is_startu_staff()

  UNION

  SELECT aa.agent_id
  FROM agent_access aa
  WHERE aa.user_id = app.current_user_id()

  UNION

  SELECT aa.agent_id
  FROM agent_access aa
  JOIN team_members tm ON tm.team_id = aa.team_id
  WHERE tm.user_id = app.current_user_id()

  UNION

  SELECT a.id
  FROM agents a
  WHERE a.owner_user_id = app.current_user_id();
$$;
--> statement-breakpoint

-- Constraint configuravel de admins por tenant (ARCHITECTURE.md secao 2.2). Nao da
-- para expressar como CHECK porque depende de contagem em outra linha.
CREATE OR REPLACE FUNCTION app.enforce_max_admins() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  limite integer;
  atuais integer;
BEGIN
  IF NEW.role <> 'admin' OR NEW.status = 'revoked' THEN
    RETURN NEW;
  END IF;

  SELECT t.max_admins INTO limite FROM tenants t WHERE t.id = NEW.tenant_id;

  SELECT count(*) INTO atuais
  FROM memberships m
  WHERE m.tenant_id = NEW.tenant_id
    AND m.role = 'admin'
    AND m.status <> 'revoked'
    AND m.id <> NEW.id;

  IF atuais >= limite THEN
    RAISE EXCEPTION
      'tenant % ja tem % admin(s), o limite configurado em max_admins e %',
      NEW.tenant_id, atuais, limite
      USING ERRCODE = 'check_violation', CONSTRAINT = 'memberships_max_admins';
  END IF;

  RETURN NEW;
END
$$;
--> statement-breakpoint

CREATE TRIGGER memberships_enforce_max_admins
BEFORE INSERT OR UPDATE OF role, status ON memberships
FOR EACH ROW EXECUTE FUNCTION app.enforce_max_admins();
--> statement-breakpoint

-- Audit log e imutavel (CLAUDE.md secao 4, regra 4). Bloqueio no banco, nao no app.
CREATE OR REPLACE FUNCTION app.reject_audit_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log e imutavel: % nao e permitido', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint

CREATE TRIGGER audit_log_immutable
BEFORE UPDATE OR DELETE ON audit_log
FOR EACH ROW EXECUTE FUNCTION app.reject_audit_mutation();
--> statement-breakpoint

-- RLS em toda tabela com tenant_id, mais users, que e cross-tenant por natureza.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE users ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE teams ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE team_members ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE connections ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agents ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_access ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;--> statement-breakpoint

-- FORCE faz a RLS valer inclusive para o dono da tabela. Sem isso, a aplicacao
-- conectando com o usuario dono passaria por cima de tudo e a defesa seria decorativa.
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE users FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE teams FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE team_members FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE connections FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agents FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_access FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;--> statement-breakpoint

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
--> statement-breakpoint

CREATE POLICY tenants_read ON tenants FOR SELECT
  USING (id IN (SELECT app.tenant_ids()) OR app.is_startu_staff());
--> statement-breakpoint
CREATE POLICY tenants_write ON tenants FOR ALL
  USING (app.is_startu_staff())
  WITH CHECK (app.is_startu_staff());
--> statement-breakpoint

-- Usuario enxerga a si mesmo e a quem divide tenant com ele.
CREATE POLICY users_read ON users FOR SELECT
  USING (
    id = app.current_user_id()
    OR app.is_startu_staff()
    OR EXISTS (
      SELECT 1 FROM memberships m
      WHERE m.user_id = users.id AND m.tenant_id IN (SELECT app.tenant_ids())
    )
  );
--> statement-breakpoint
CREATE POLICY users_self_update ON users FOR UPDATE
  USING (id = app.current_user_id() OR app.is_startu_staff())
  WITH CHECK (id = app.current_user_id() OR app.is_startu_staff());
--> statement-breakpoint

CREATE POLICY memberships_read ON memberships FOR SELECT
  USING (
    user_id = app.current_user_id()
    OR tenant_id IN (SELECT app.tenant_ids())
    OR app.is_startu_staff()
  );
--> statement-breakpoint
CREATE POLICY memberships_write ON memberships FOR ALL
  USING (
    app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]) OR app.is_startu_staff()
  )
  WITH CHECK (
    app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]) OR app.is_startu_staff()
  );
--> statement-breakpoint

CREATE POLICY teams_read ON teams FOR SELECT
  USING (tenant_id IN (SELECT app.tenant_ids()) OR app.is_startu_staff());
--> statement-breakpoint
CREATE POLICY teams_write ON teams FOR ALL
  USING (
    app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]) OR app.is_startu_staff()
  )
  WITH CHECK (
    app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]) OR app.is_startu_staff()
  );
--> statement-breakpoint

CREATE POLICY team_members_read ON team_members FOR SELECT
  USING (tenant_id IN (SELECT app.tenant_ids()) OR app.is_startu_staff());
--> statement-breakpoint
CREATE POLICY team_members_write ON team_members FOR ALL
  USING (
    app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]) OR app.is_startu_staff()
  )
  WITH CHECK (
    app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]) OR app.is_startu_staff()
  );
--> statement-breakpoint

CREATE POLICY connections_read ON connections FOR SELECT
  USING (tenant_id IN (SELECT app.tenant_ids()) OR app.is_startu_staff());
--> statement-breakpoint
CREATE POLICY connections_write ON connections FOR ALL
  USING (
    app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]) OR app.is_startu_staff()
  )
  WITH CHECK (
    app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]) OR app.is_startu_staff()
  );
--> statement-breakpoint

-- Aqui mora a regra que separa admin de member: o filtro por tenant nao basta, o
-- agente precisa estar na uniao de visibilidade do usuario.
CREATE POLICY agents_read ON agents FOR SELECT
  USING (
    tenant_id IN (SELECT app.tenant_ids())
    AND id IN (SELECT app.visible_agent_ids())
  );
--> statement-breakpoint
CREATE POLICY agents_staff_read ON agents FOR SELECT USING (app.is_startu_staff());
--> statement-breakpoint
CREATE POLICY agents_write ON agents FOR ALL
  USING (
    app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]) OR app.is_startu_staff()
  )
  WITH CHECK (
    app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]) OR app.is_startu_staff()
  );
--> statement-breakpoint

CREATE POLICY agent_access_read ON agent_access FOR SELECT
  USING (
    (tenant_id IN (SELECT app.tenant_ids()) AND user_id = app.current_user_id())
    OR app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[])
    OR app.is_startu_staff()
  );
--> statement-breakpoint
CREATE POLICY agent_access_write ON agent_access FOR ALL
  USING (
    app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]) OR app.is_startu_staff()
  )
  WITH CHECK (
    app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]) OR app.is_startu_staff()
  );
--> statement-breakpoint

-- Audit log so e legivel por admin do tenant e pela StartU. Insert e liberado para
-- qualquer sessao autenticada porque toda acao mutante precisa conseguir registrar.
CREATE POLICY audit_log_read ON audit_log FOR SELECT
  USING (
    (tenant_id IS NOT NULL
      AND app.has_tenant_role(tenant_id, ARRAY['admin']::membership_role[]))
    OR app.is_startu_staff()
  );
--> statement-breakpoint
CREATE POLICY audit_log_insert ON audit_log FOR INSERT
  WITH CHECK (app.current_user_id() IS NOT NULL OR app.is_startu_staff());
