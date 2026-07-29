import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';

/**
 * Supabase Auth (CLAUDE.md secao 5).
 *
 * A sessao vive em cookie, para que o Server Component leia sem round trip. O id do
 * usuario que sai daqui e o mesmo `users.id` do nosso banco, que e o que faz
 * `request.jwt.claims->>'sub'` casar com as politicas de RLS.
 */

export interface SupabaseEnv {
  readonly url: string;
  readonly anonKey: string;
}

export function readSupabaseEnv(env: NodeJS.ProcessEnv = process.env): SupabaseEnv | null {
  const url = env['NEXT_PUBLIC_SUPABASE_URL']?.trim();
  const anonKey = env['NEXT_PUBLIC_SUPABASE_ANON_KEY']?.trim();

  if (!url || !anonKey) {
    return null;
  }

  return { url, anonKey };
}

/**
 * Cliente de servidor amarrado aos cookies da requisicao.
 *
 * Devolve null quando o Supabase nao esta configurado, em vez de lancar. O ambiente de
 * desenvolvimento precisa subir sem credencial, e a tela mostra estado vazio explicito
 * dizendo o que falta (CLAUDE.md secao 4, regra 9).
 */
export async function createSupabaseServerClient() {
  const env = readSupabaseEnv();

  if (env === null) {
    return null;
  }

  const cookieStore = await cookies();

  return createServerClient(env.url, env.anonKey, {
    cookies: {
      getAll: () => cookieStore.getAll(),
      setAll: (toSet) => {
        try {
          for (const { name, value, options } of toSet) {
            cookieStore.set(name, value, options);
          }
        } catch {
          // Server Component nao pode escrever cookie. A renovacao de sessao acontece
          // no middleware, entao ignorar aqui e o comportamento correto.
        }
      },
    },
  });
}
