import Link from 'next/link';
import { redirect } from 'next/navigation';
import { resolveBrand } from '@cockpit/core/brand';
import { resolvePortalSession } from '@/server/portal-session';
import { ImpersonationBanner } from '@/components/impersonation-banner';
import { EmptyState } from '@/components/ui/empty-state';

/**
 * Shell do portal do cliente.
 *
 * A navegacao lista apenas o que ja existe. Item de menu apontando para tela que nao
 * existe e promessa quebrada na primeira visita, entao Alertas, Time e Conexoes entram
 * junto com os PRs que os constroem.
 */

const NAV = [
  { href: '/', label: 'Visao geral' },
  { href: '/agentes', label: 'Agentes' },
  { href: '/custos', label: 'Custos' },
] as const;

/**
 * Toda tela do portal e por usuario, e nenhuma pode ser prerenderizada.
 *
 * Sem isto o Next decide o modo de renderizacao pelo que a pagina tocou **durante o
 * build**. Quando o build roda sem as variaveis do Supabase, `getSessionUser` devolve
 * null antes de chegar em `cookies()`, nenhuma API dinamica e usada, e o Next
 * congela a tela como estatica no unico resultado que viu: o redirecionamento para o
 * login. Em producao, com Supabase configurado, essa pagina estatica continuaria
 * mandando todo mundo para o login mesmo com sessao valida.
 *
 * O bug so aparece quando o ambiente de build difere do de execucao, que e exatamente
 * o caso de uma publicacao na Vercel com as variaveis definidas so em runtime.
 */
export const dynamic = 'force-dynamic';

export default async function PortalLayout({ children }: { children: React.ReactNode }) {
  const session = await resolvePortalSession();

  if (session === 'sem-login') {
    redirect('/login');
  }

  const brand = resolveBrand();

  if (session === 'sem-membership') {
    return (
      <main className="mx-auto max-w-2xl px-6 py-24">
        <h1 className="mb-6 text-xl font-semibold tracking-tight">{brand.appName}</h1>
        <EmptyState
          title="Sua conta ainda nao esta vinculada a nenhuma empresa"
          description="O acesso comeca sempre por um convite de um administrador. Se voce ja recebeu um convite por e-mail, abra o link dele. Se nao, peca a quem administra a conta da sua empresa para convidar este endereco."
        />
      </main>
    );
  }

  return (
    <div className="min-h-screen">
      <ImpersonationBanner context={session.tenant} tenantName={session.tenantName} />

      <header className="bg-surface sticky top-0 z-10 border-b">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-8 gap-y-3 px-6 py-3">
          <Link href="/" className="text-sm font-semibold tracking-tight">
            {brand.appName}
          </Link>

          <nav aria-label="Secoes do portal" className="flex items-center gap-6">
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
