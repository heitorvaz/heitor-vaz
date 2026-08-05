import type { CostBreakdown, CostMonthRow } from '@cockpit/db';
import { CostValue } from '@/components/portal/cost-value';
import { EmptyState } from '@/components/ui/empty-state';
import { monthVariation, monthStatusLabel } from '@/lib/cost-report';
import { formatInteger, formatMonthLabel, formatTokens } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * As tabelas da tela de Custos.
 *
 * Elas leem exatamente o que `getCostBreakdown` devolve, e e o mesmo objeto que vira CSV
 * e PDF. Nenhuma soma acontece aqui: componente que recalcula total e a forma mais comum
 * de a tela e o arquivo divergirem sem ninguem perceber.
 *
 * Custo aparece sempre por `CostValue`, entao nulo, parcial e zero continuam sendo tres
 * coisas diferentes ate o ultimo pixel (DESIGN_BRIEF.md secao 9.1).
 */

function Tabela({
  columns,
  children,
  minWidth = '44rem',
}: {
  readonly columns: readonly { readonly label: string; readonly numeric?: boolean }[];
  readonly children: React.ReactNode;
  readonly minWidth?: string;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm" style={{ minWidth }}>
        <thead>
          <tr className="text-muted-foreground border-b text-left text-xs">
            {columns.map((coluna) => (
              <th
                key={coluna.label}
                className={cn('py-2 pr-4 font-medium', coluna.numeric === true && 'text-right')}
              >
                {coluna.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-border divide-y">{children}</tbody>
      </table>
    </div>
  );
}

/**
 * Comparativo mes a mes.
 *
 * A variacao vem ao lado do valor, e nao numa coluna isolada de percentual, porque a
 * pergunta e sempre "mudou em relacao ao mes passado?". Mes ainda em andamento e marcado:
 * comparar meio mes com um mes inteiro produziria uma queda que nunca aconteceu, e essa e
 * a leitura errada mais facil de fazer nesta tabela.
 */
export function MonthlyComparison({ meses }: { readonly meses: readonly CostMonthRow[] }) {
  if (meses.length === 0) {
    return (
      <EmptyState
        title="Ainda nao ha historico mensal"
        description="O comparativo aparece assim que houver execucao registrada em pelo menos um mes."
      />
    );
  }

  const semNenhumaExecucao = meses.every((mes) => mes.runs === 0 && mes.unpricedRuns === 0);

  if (semNenhumaExecucao) {
    return (
      <EmptyState
        title="Nenhuma execucao nos meses cobertos pelo comparativo"
        description="Os meses existem na tabela, mas nenhum deles recebeu telemetria. Vale conferir se a origem dos eventos continua enviando."
      />
    );
  }

  return (
    <Tabela
      minWidth="36rem"
      columns={[
        { label: 'Mes' },
        { label: 'Execucoes', numeric: true },
        { label: 'Custo', numeric: true },
        { label: 'Variacao' },
        { label: 'Situacao' },
      ]}
    >
      {meses.map((mes, indice) => {
        const anterior = meses[indice - 1];
        const variacao = monthVariation(mes, anterior);
        const vazio = mes.runs === 0 && mes.unpricedRuns === 0;

        return (
          <tr key={mes.month}>
            <td className="tabular py-2.5 pr-4 font-medium">{formatMonthLabel(mes.month)}</td>
            <td className="tabular py-2.5 pr-4 text-right">{formatInteger(mes.runs)}</td>
            <td className="py-2.5 pr-4 text-right">
              {vazio ? (
                <span className="text-muted-foreground text-sm italic">nenhuma execucao</span>
              ) : (
                <CostValue
                  costUsd={mes.costUsd}
                  unpricedRuns={mes.unpricedRuns}
                  className="justify-end"
                />
              )}
            </td>
            <td className="py-2.5 pr-4">
              {variacao === null ? (
                <span className="text-muted-foreground text-xs">
                  {anterior === undefined ? 'sem mes anterior' : 'sem base de comparacao'}
                </span>
              ) : (
                <span
                  className={cn(
                    'tabular text-sm font-medium',
                    variacao > 0 ? 'text-warning' : variacao < 0 ? 'text-accent' : undefined,
                  )}
                >
                  {variacao > 0 ? '+' : variacao < 0 ? '-' : ''}
                  {Math.abs(variacao).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%
                </span>
              )}
            </td>
            <td className="text-muted-foreground py-2.5 text-xs">{monthStatusLabel(mes)}</td>
          </tr>
        );
      })}
    </Tabela>
  );
}

export function AgentCostTable({ linhas }: { readonly linhas: CostBreakdown['byAgent'] }) {
  if (linhas.length === 0) {
    return (
      <EmptyState
        title="Nenhum agente executou no periodo escolhido"
        description="Isto pode ser o filtro, e nao o agente. Experimente ampliar a janela para 90 dias antes de concluir que nada rodou."
        action={{ label: 'Ver a lista de agentes', href: '/agentes' }}
      />
    );
  }

  return (
    <Tabela
      columns={[
        { label: 'Agente' },
        { label: 'Execucoes', numeric: true },
        { label: 'Com erro', numeric: true },
        { label: 'Custo', numeric: true },
      ]}
    >
      {linhas.map((agente) => (
        <tr key={agente.agentId}>
          <td className="py-2.5 pr-4">
            <a href={`/agentes/${agente.agentId}`} className="font-medium hover:underline">
              {agente.name ?? agente.key}
            </a>
            {agente.name !== null && (
              <span className="text-muted-foreground"> &middot; {agente.key}</span>
            )}
          </td>
          <td className="tabular py-2.5 pr-4 text-right">{formatInteger(agente.runs)}</td>
          <td
            className={cn(
              'tabular py-2.5 pr-4 text-right',
              agente.runsError > 0 && 'text-danger font-medium',
            )}
          >
            {formatInteger(agente.runsError)}
          </td>
          <td className="py-2.5 text-right">
            <CostValue
              costUsd={agente.costUsd}
              unpricedRuns={agente.unpricedRuns}
              className="justify-end"
            />
          </td>
        </tr>
      ))}
    </Tabela>
  );
}

/**
 * Vazio compartilhado por modelo e provedor.
 *
 * Os dois recortes saem dos mesmos passos de LLM, entao quando um esta vazio o outro
 * tambem esta, e a explicacao e a mesma: a origem nao reportou o bloco de uso.
 */
function SemPassoDeModelo() {
  return (
    <EmptyState
      title="Nenhuma execucao do periodo trouxe passo de modelo"
      description="O recorte por modelo e por provedor sai dos passos de LLM de cada execucao. Sem eles nao ha o que separar, e quem resolve isso e a origem da telemetria, que precisa reportar o bloco de uso."
    />
  );
}

export function ModelCostTable({ linhas }: { readonly linhas: CostBreakdown['byModel'] }) {
  if (linhas.length === 0) {
    return <SemPassoDeModelo />;
  }

  return (
    <Tabela
      columns={[
        { label: 'Modelo e provedor' },
        { label: 'Execucoes', numeric: true },
        { label: 'Tokens', numeric: true },
        { label: 'Custo', numeric: true },
      ]}
    >
      {linhas.map((linha) => (
        <tr key={`${linha.provider ?? 'sem-provedor'}/${linha.model ?? 'sem-modelo'}`}>
          <td className="py-2.5 pr-4">
            <span className="font-medium">{linha.model ?? 'modelo nao informado'}</span>
            <span className="text-muted-foreground">
              {' '}
              &middot; {linha.provider ?? 'provedor nao informado'}
            </span>
          </td>
          <td className="tabular py-2.5 pr-4 text-right">{formatInteger(linha.runs)}</td>
          <td className="tabular py-2.5 pr-4 text-right">
            {formatTokens(linha.tokensIn + linha.tokensOut)}
          </td>
          <td className="py-2.5 text-right">
            <CostValue
              costUsd={linha.costUsd}
              unpricedRuns={linha.unpricedRuns}
              className="justify-end"
            />
          </td>
        </tr>
      ))}
    </Tabela>
  );
}

export function ProviderCostTable({ linhas }: { readonly linhas: CostBreakdown['byProvider'] }) {
  if (linhas.length === 0) {
    return <SemPassoDeModelo />;
  }

  return (
    <Tabela
      minWidth="32rem"
      columns={[
        { label: 'Provedor' },
        { label: 'Modelos', numeric: true },
        { label: 'Tokens', numeric: true },
        { label: 'Custo', numeric: true },
      ]}
    >
      {linhas.map((linha) => (
        <tr key={linha.provider ?? 'sem-provedor'}>
          <td className="py-2.5 pr-4 font-medium">{linha.provider ?? 'provedor nao informado'}</td>
          <td className="tabular py-2.5 pr-4 text-right">{formatInteger(linha.models)}</td>
          <td className="tabular py-2.5 pr-4 text-right">
            {formatTokens(linha.tokensIn + linha.tokensOut)}
          </td>
          <td className="py-2.5 text-right">
            <CostValue
              costUsd={linha.costUsd}
              unpricedRuns={linha.unpricedRuns}
              className="justify-end"
            />
          </td>
        </tr>
      ))}
    </Tabela>
  );
}
