'use server';

import { headers } from 'next/headers';
import { createSupabaseServerClient } from '@/server/auth/supabase';

/** Resultado do envio, para a tela dar retorno honesto em vez de fingir sucesso. */
export interface MagicLinkResult {
  readonly ok: boolean;
  readonly message: string;
}

/**
 * Login por magic link (CLAUDE.md secao 5).
 *
 * `shouldCreateUser: false` de proposito: o produto e multi-tenant e o acesso comeca
 * sempre por convite de um admin. Quem nunca foi convidado nao vira usuario sozinho.
 */
export async function sendMagicLink(_prev: unknown, formData: FormData): Promise<MagicLinkResult> {
  const email = String(formData.get('email') ?? '').trim();

  if (email === '') {
    return { ok: false, message: 'Informe o seu e-mail.' };
  }

  const supabase = await createSupabaseServerClient();

  if (supabase === null) {
    return {
      ok: false,
      message:
        'Supabase Auth nao esta configurado neste ambiente. Defina NEXT_PUBLIC_SUPABASE_URL e NEXT_PUBLIC_SUPABASE_ANON_KEY.',
    };
  }

  const origin = (await headers()).get('origin') ?? '';

  const { error } = await supabase.auth.signInWithOtp({
    email,
    options: {
      shouldCreateUser: false,
      emailRedirectTo: `${origin}/auth/callback`,
    },
  });

  if (error !== null) {
    return { ok: false, message: 'Nao foi possivel enviar o link. Tente novamente.' };
  }

  return {
    ok: true,
    message: 'Link enviado. Confira a sua caixa de entrada, ele vale por uma hora.',
  };
}
