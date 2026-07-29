import { NextResponse } from 'next/server';
import { createSupabaseServerClient } from '@/server/auth/supabase';

/**
 * Retorno do magic link e do convite.
 *
 * O Supabase manda um `code` de uso unico, que aqui vira sessao em cookie.
 */
export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const next = url.searchParams.get('next') ?? '/';

  if (code === null) {
    return NextResponse.redirect(new URL('/login?erro=link_invalido', url.origin));
  }

  const supabase = await createSupabaseServerClient();

  if (supabase === null) {
    return NextResponse.redirect(new URL('/login?erro=auth_nao_configurado', url.origin));
  }

  const { error } = await supabase.auth.exchangeCodeForSession(code);

  if (error !== null) {
    return NextResponse.redirect(new URL('/login?erro=link_expirado', url.origin));
  }

  // `next` so pode apontar para dentro da aplicacao, senao vira open redirect.
  const destino = next.startsWith('/') && !next.startsWith('//') ? next : '/';

  return NextResponse.redirect(new URL(destino, url.origin));
}
