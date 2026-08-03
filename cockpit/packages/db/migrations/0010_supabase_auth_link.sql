-- Ligacao entre o Supabase Auth e a tabela `users` da aplicacao.
--
-- O problema que esta migration resolve so aparece contra uma instancia real, e por
-- isso passou despercebido ate a primeira publicacao.
--
-- A RLS identifica o ator por `request.jwt.claims->>'sub'`, que e o id do usuario no
-- Supabase Auth, e compara com `users.id`. Mas nada, ate aqui, garantia que existisse
-- uma linha em `users` com aquele id: o seed criava usuarios com `gen_random_uuid()`,
-- e o Supabase gera o proprio uuid ao criar a conta. Os dois nunca coincidiam.
--
-- O efeito era silencioso e enganoso: a pessoa recebia o magic link, o login funcionava,
-- a sessao era valida, e o portal respondia que a conta nao estava vinculada a nenhuma
-- empresa. Parece defeito de permissao, mas e um usuario que existe na autenticacao e
-- nao existe no dominio.
--
-- A correcao e espelhar `auth.users` em `users` no momento em que a conta nasce.
--
-- Isto **nao** concede acesso a nada. Quem da acesso e `memberships`, e ela continua
-- sendo criada apenas por convite de um admin (ARCHITECTURE.md secao 2.2). Uma conta
-- espelhada sem membership enxerga exatamente o que enxergava antes: nada, com o aviso
-- explicito de que falta vinculo. O espelho existe para que o convite tenha em que se
-- apoiar, e nao para substitui-lo.
--
-- Nota operacional: mantenha o cadastro publico desligado no Supabase Auth. O produto
-- nao tem tela de "criar conta" (DESIGN_BRIEF.md secao 12), entao a unica origem
-- legitima de conta e o convite.

CREATE OR REPLACE FUNCTION app.sync_auth_user() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO public.users (id, email, name)
  VALUES (
    NEW.id,
    NEW.email,
    NULLIF(NEW.raw_user_meta_data ->> 'name', '')
  )
  -- Reentrada pelo mesmo id e no-op. O conflito por e-mail nao e tratado aqui de
  -- proposito: trocar o `users.id` de uma linha ja referenciada por `memberships`,
  -- `agent_access` e `audit_log` quebraria as chaves estrangeiras, que sao declaradas
  -- sem ON UPDATE CASCADE. Quando houver uma linha antiga com o mesmo e-mail e outro
  -- id, ela precisa ser reconciliada explicitamente, e nao por gatilho.
  ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email;

  RETURN NEW;
END
$$;
--> statement-breakpoint

-- O schema `auth` so existe no Supabase. No Postgres local dos testes ele nao existe, e
-- criar o gatilho falharia e derrubaria o `pnpm db:reset` inteiro. A guarda mantem a
-- mesma migration valida nos dois ambientes, que e o que permite continuar versionando
-- tudo por Drizzle em vez de aplicar SQL na mao no Studio (CLAUDE.md secao 7).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'auth') THEN
    DROP TRIGGER IF EXISTS auth_users_sync ON auth.users;

    CREATE TRIGGER auth_users_sync
    AFTER INSERT OR UPDATE OF email ON auth.users
    FOR EACH ROW EXECUTE FUNCTION app.sync_auth_user();
  END IF;
END
$$;
