import { redirect } from 'next/navigation';
import { resolvePortalSession } from '@/server/portal-session';
import { PeriodPicker, parsePeriodo } from '@/components/portal/period-picker';
import { AgentsList } from '@/components/portal/agents-list';

/**
 * Lista de agentes (ARCHITECTURE.md secao 6).
 *
 * A lista ja chega filtrada por permissao: a RLS restringe por
 * `app.visible_agent_ids()` e o repositorio ainda filtra por `tenant_id` na aplicacao.
 * Nao ha filtro de visibilidade nesta camada, e isso e proposital: tela nao e lugar de
 * decidir quem ve o que.
 */
export default async function AgentesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await resolvePortalSession();

  if (typeof session === 'string') {
    redirect(session === 'sem-login' ? '/login' : '/');
  }

  const params = await searchParams;
  const dias = parsePeriodo(params['dias']);
  const agentes = await session.caller.portal.agents({ days: dias });

  return (
    <>
      <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-xl font-semibold tracking-tight">Agentes</h1>
        <PeriodPicker atual={dias} basePath="/agentes" />
      </div>

      <AgentsList agentes={agentes} dias={dias} />
    </>
  );
}
