import Link from 'next/link';
import { resolveBrand } from '@cockpit/core/brand';
import { requireConsoleSession } from '@/server/console-session';

/**
 * Shell do Console StartU (ARCHITECTURE.md secao 6, bloco Console StartU).
 *
 * A guarda esta aqui e tambem em cada pagina. Nao e redundancia por descuido: layout
 * protege por composicao, e composicao e uma promessa do framework, nao uma invariante
 * do nosso codigo. O criterio de aceite fala em **toda rota**, entao cada rota decide
 * por conta propria.
 *
 * A recusa e 404. Nao existe ramo neste arquivo que produza 403.
 */

const NAV = [
  { href: '/admin', label: 'Clientes' },
  { href: '/admin/provisionar', label: 'Provisionar' },
  { href: '/admin/precos', label: 'Precos de modelos' },
  { href: '/admin/filas', label: 'Filas' },
] as const;

/**
 * O console e por usuario e nunca pode ser prerenderizado.
 *
 * Sem isto, um build sem as variaveis do Supabase congelaria a resposta 404 como pagina
 * estatica, e o console ficaria inacessivel em producao para quem tem direito a ele.
 */
export const dynamic = 'force-dynamic';

export default async function ConsoleLayout({ children }: { children: React.ReactNode }) {
  const session = await requireConsoleSession();
  const brand = resolveBrand();

  return (
    <div className="min-h-screen">
      <header className="bg-surface sticky top-0 z-10 border-b">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-8 gap-y-3 px-6 py-3">
          <Link href="/admin" className="text-sm font-semibold tracking-tight">
            {brand.appName} · console
          </Link>

          <nav aria-label="Secoes do console" className="flex flex-wrap items-center gap-6">
            {NAV.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                className="text-muted-foreground hover:text-foreground text-sm transition-colors"
              >
                {item.label}
              </Link>
            ))}
          </nav>

          <p className="text-muted-foreground ml-auto truncate text-sm">{session.user.email}</p>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-6 py-10">{children}</main>
    </div>
  );
}
