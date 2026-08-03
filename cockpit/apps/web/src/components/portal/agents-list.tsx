import Link from 'next/link';
import type { PortalAgentRow } from '@cockpit/db';
import { ActivityStrip } from '@/components/portal/activity-strip';
import { CostValue } from '@/components/portal/cost-value';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { cn } from '@/lib/utils';
import { estaSilencioso, formatInteger, formatSince } from '@/lib/format';
import { agentStatusLabel, platformLabel } from '@/lib/vocabulary';

/**
 * Lista de agentes, sem sessao e sem acesso a dado.
 *
 * Ela recebe as linhas ja filtradas por permissao e apenas desenha. A separacao existe
 * para que o teste consiga renderizar a tela de verdade com o recorte de um member e o
 * de um admin, sem precisar de navegador nem de instancia do Supabase: o que importa
 * provar e que o agente restrito nao aparece no HTML entregue.
 *
 * Densidade: no telefone cada agente vira um bloco empilhado em vez de linha que rola
 * na horizontal. O alerta chega no celular, entao esta tela precisa servir de la.
 */
export function AgentsList({
  agentes,
  dias,
}: {
  readonly agentes: readonly PortalAgentRow[];
  readonly dias: number;
}) {
  if (agentes.length === 0) {
    return (
      <EmptyState
        title="Nenhum agente visivel para voce"
        description="Agentes aparecem sozinhos aqui assim que a primeira telemetria chega de uma conexao configurada. Se a empresa ja recebe eventos, pode ser que os agentes existentes ainda nao tenham sido liberados para o seu acesso: peca a um administrador."
      />
    );
  }

  return (
    <ul className="divide-border divide-y border-y">
      {agentes.map((agente) => {
        const status = agentStatusLabel(agente.status);
        const silencioso = agente.status === 'active' && estaSilencioso(agente.lastSeenAt);

        return (
          <li key={agente.id} className="py-4">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:gap-6">
              <div className="min-w-0 lg:flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Link
                    href={`/agentes/${agente.id}`}
                    className="truncate text-sm font-medium hover:underline"
                  >
                    {agente.name ?? agente.key}
                  </Link>
                  <Badge tone={status.tone}>{status.label}</Badge>
                </div>

                <p className="text-muted-foreground mt-1 truncate text-xs">
                  {agente.name === null ? (
                    <>chave {agente.key}</>
                  ) : (
                    <>
                      {agente.key} · {platformLabel(agente.platform)}
                    </>
                  )}
                  {agente.ownerName !== null && <> · dono: {agente.ownerName}</>}
                </p>
              </div>

              <div className="lg:w-40 lg:shrink-0">
                <p className="text-muted-foreground text-xs">Ultima execucao</p>
                <p
                  className={cn(
                    'text-sm',
                    silencioso ? 'text-warning font-medium' : 'text-foreground',
                  )}
                >
                  {formatSince(agente.lastSeenAt)}
                </p>
              </div>

              <div className="lg:w-32 lg:shrink-0">
                <p className="text-muted-foreground text-xs">Execucoes</p>
                <p className="tabular text-sm">
                  {formatInteger(agente.runs)}
                  {agente.runsError > 0 && (
                    <span className="text-danger"> · {formatInteger(agente.runsError)} erro</span>
                  )}
                </p>
              </div>

              <div className="lg:w-44 lg:shrink-0">
                <p className="text-muted-foreground text-xs">Custo no periodo</p>
                <CostValue
                  costUsd={agente.costUsd}
                  unpricedRuns={agente.unpricedRuns}
                  className="text-sm"
                />
              </div>

              <div className="lg:w-32 lg:shrink-0">
                <p className="text-muted-foreground mb-1 text-xs">Atividade</p>
                <ActivityStrip activity={agente.activity} days={Math.min(dias, 30)} />
              </div>
            </div>

            {agente.status === 'discovered' && (
              <p className="text-muted-foreground mt-3 max-w-prose text-xs">
                Este agente foi criado pela propria telemetria e ainda nao foi nomeado. Ate la ele
                aparece pela chave tecnica em toda tela e em todo alerta.
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}
