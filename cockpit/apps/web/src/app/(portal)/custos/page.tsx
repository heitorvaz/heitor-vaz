import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Download } from 'lucide-react';
import { resolvePortalSession } from '@/server/portal-session';
import { costHref, exportHref, parseCostFilters, type SearchParams } from '@/lib/cost-filters';
import { PERIODOS } from '@/components/portal/period-picker';
import { VolumeCostChart } from '@/components/charts/volume-cost-chart';
import { CostValue } from '@/components/portal/cost-value';
import {
  AgentCostTable,
  ModelCostTable,
  MonthlyComparison,
  ProviderCostTable,
} from '@/components/portal/cost-breakdown';
import { EmptyState } from '@/components/ui/empty-state';
import { Panel, SectionTitle } from '@/components/ui/panel';
import { formatInteger, formatUsd } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * Custos (ARCHITECTURE.md secao 6, quinta tela do portal).
 *
 * A tela responde tres perguntas, nessa ordem, e a ordem e o desenho:
 *
 * 1. **quanto custou e esta subindo?** A frase de abertura e o comparativo mes a mes.
 *    Custo isolado nao diz nada; custo contra o mes anterior diz
 * 2. **onde o dinheiro esta?** Agente, modelo e provedor, os tres recortes que a spec
 *    pede, cada um respondendo a uma decisao diferente: trocar de agente, trocar de
 *    modelo, negociar com o provedor
 * 3. **como se distribuiu no tempo?** A serie diaria, para achar o dia em que algo mudou
 *
 * O que sustenta a honestidade de tudo isso e a mesma coisa do overview: custo nulo,
 * parcial e zero sao tres estados diferentes, e todo total parcial carrega ao lado
 * quantas execucoes ficaram de fora dele.
 *
 * Os dois botoes de export levam o endereco com os filtros atuais, entao o arquivo
 * baixado e sempre este recorte, e nunca o padrao.
 */
export default async function CostsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const session = await resolvePortalSession();

  if (typeof session === 'string') {
    redirect(session === 'sem-login' ? '/login' : '/');
  }

  const filtros = parseCostFilters(await searchParams);

  const [breakdown, agentes] = await Promise.all([
    session.caller.portal.costs({
      days: filtros.days,
      agentId: filtros.agentId,
      months: filtros.months,
    }),
    session.caller.portal.agents({ days: filtros.days }),
  ]);

  const { totals } = breakdown;
  const agenteFiltrado =
    filtros.agentId === null ? null : agentes.find((linha) => linha.id === filtros.agentId);

  // Um agente que saiu de vista, ou um id de link antigo, nao pode virar tela em branco
  // sem explicacao: o recorte pedido nao existe, e a tela diz isso.
  const filtroPerdido = filtros.agentId !== null && agenteFiltrado === undefined;

  return (
    <>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-xl font-semibold tracking-tight">Custos</h1>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1" role="group" aria-label="Periodo exibido">
            {PERIODOS.map((periodo) => {
              const ativo = periodo.days === filtros.days;

              return (
                <Link
                  key={periodo.days}
                  href={costHref(filtros, { days: periodo.days })}
                  aria-current={ativo ? 'true' : undefined}
                  className={cn(
                    'rounded-md px-2.5 py-1 text-sm transition-colors',
                    ativo
                      ? 'bg-muted text-foreground font-medium'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {periodo.label}
                </Link>
              );
            })}
          </div>

          <span aria-hidden className="text-border">
            |
          </span>

          <a
            href={exportHref(filtros, 'csv')}
            className="hover:bg-muted inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-sm font-medium transition-colors"
          >
            <Download aria-hidden className="size-3.5" />
            CSV
          </a>
          <a
            href={exportHref(filtros, 'pdf')}
            className="hover:bg-muted inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-sm font-medium transition-colors"
          >
            <Download aria-hidden className="size-3.5" />
            PDF
          </a>
        </div>
      </div>

      {/*
        O filtro por agente e um formulario GET, e nao um controle com estado no cliente:
        o recorte fica no endereco, o link e compartilhavel, e a tela continua sendo
        Server Component inteira. O periodo viaja junto no campo escondido para escolher
        um agente nao jogar fora a janela escolhida.
      */}
      <form method="get" action="/custos" className="mb-8 flex flex-wrap items-end gap-3">
        <input type="hidden" name="dias" value={filtros.days} />

        <div className="flex flex-col gap-1">
          <label htmlFor="agente" className="text-muted-foreground text-xs font-medium">
            Recorte por agente
          </label>
          <select
            id="agente"
            name="agente"
            defaultValue={filtros.agentId ?? ''}
            className="bg-surface min-w-56 rounded-md border px-2.5 py-1.5 text-sm"
          >
            <option value="">Todos os agentes visiveis para voce</option>
            {agentes.map((agente) => (
              <option key={agente.id} value={agente.id}>
                {agente.name ?? agente.key}
              </option>
            ))}
          </select>
        </div>

        <button
          type="submit"
          className="hover:bg-muted rounded-md border px-3 py-1.5 text-sm font-medium transition-colors"
        >
          Aplicar
        </button>

        {filtros.agentId !== null && (
          <Link
            href={costHref(filtros, { agentId: null })}
            className="text-muted-foreground hover:text-foreground py-1.5 text-sm underline underline-offset-4"
          >
            Limpar recorte
          </Link>
        )}
      </form>

      {filtroPerdido && (
        <EmptyState
          className="mb-8"
          tone="atencao"
          title="O agente deste link nao esta mais visivel para voce"
          description="Ou ele foi arquivado, ou o seu acesso a ele mudou. Os numeros abaixo sao do recorte pedido, que hoje esta vazio."
          action={{
            label: 'Ver o custo de todos os agentes',
            href: costHref(filtros, { agentId: null }),
          }}
        />
      )}

      {totals.visibleAgents === 0 ? (
        <EmptyState
          title="Nenhum agente visivel para voce ainda"
          description="Sem agente nao ha custo a apurar. Ou a empresa ainda nao conectou nenhuma origem de telemetria, ou os agentes que existem nao foram liberados para o seu acesso. Nos dois casos quem resolve e um administrador da conta."
        />
      ) : (
        <>
          <p className="max-w-prose text-lg leading-relaxed text-balance">
            {totals.runs === 0 ? (
              <>
                Nenhuma execucao{' '}
                {agenteFiltrado === undefined || agenteFiltrado === null
                  ? ''
                  : `de ${agenteFiltrado.name ?? agenteFiltrado.key} `}
                nos ultimos {formatInteger(filtros.days)} dias, entao nao ha custo a apurar neste
                recorte.
              </>
            ) : (
              <>
                Nos ultimos {formatInteger(filtros.days)} dias,{' '}
                {agenteFiltrado === undefined || agenteFiltrado === null
                  ? 'os agentes visiveis para voce custaram'
                  : `${agenteFiltrado.name ?? agenteFiltrado.key} custou`}{' '}
                <CostValue costUsd={totals.costUsd} unpricedRuns={totals.unpricedRuns} /> em{' '}
                <strong className="font-semibold">{formatInteger(totals.runs)} execucoes</strong>
                {totals.costUsd !== null && totals.runs > 0 && (
                  <>
                    , uma media de {formatUsd(String(Number(totals.costUsd) / totals.runs))} por
                    execucao
                  </>
                )}
                .
              </>
            )}
          </p>

          <section className="mt-10">
            <SectionTitle
              hint={`Os ultimos ${formatInteger(filtros.months)} meses fechados e o mes corrente. Esta tabela nao segue o filtro de dias: comparar mes a mes com recorte de uma semana nao compararia nada.`}
            >
              Mes a mes
            </SectionTitle>
            <MonthlyComparison meses={breakdown.byMonth} />
          </section>

          <section className="mt-10">
            <SectionTitle hint="Ordenado pelo custo do periodo. Agente sem preco no catalogo desce para o fim em vez de contar como zero.">
              Custo por agente
            </SectionTitle>
            <AgentCostTable linhas={breakdown.byAgent} />
          </section>

          <div className="mt-10 grid gap-10 lg:grid-cols-2">
            <section>
              <SectionTitle hint="Sai dos passos de LLM de cada execucao. Custo em real nao aparece por modelo porque a taxa de cambio fica congelada na execucao, e nao no passo.">
                Custo por modelo
              </SectionTitle>
              <ModelCostTable linhas={breakdown.byModel} />
            </section>

            <section>
              <SectionTitle hint="A mesma origem do recorte por modelo, consolidada por quem cobra a conta.">
                Custo por provedor
              </SectionTitle>
              <ProviderCostTable linhas={breakdown.byProvider} />
            </section>
          </div>

          <Panel className="mt-10 p-6">
            <SectionTitle hint="Barra e contagem de execucoes, linha e custo em dolar. Dia sem execucao precificada nao aparece com custo zero: ele aparece sem custo.">
              Custo por dia
            </SectionTitle>

            {breakdown.byDay.length === 0 ? (
              <EmptyState
                title="Nenhuma execucao no periodo escolhido"
                description="Isto pode ser o filtro, e nao o agente. Experimente ampliar a janela para 90 dias antes de concluir que nada rodou."
              />
            ) : (
              <VolumeCostChart points={breakdown.byDay} />
            )}
          </Panel>

          <p className="text-muted-foreground mt-8 max-w-prose text-sm">
            O CSV e o PDF saem desta mesma leitura, com o filtro que estiver aplicado agora. Valores
            em dolar vem do catalogo de precos vigente na data de cada execucao, e valores em real
            usam a taxa congelada em cada execucao, entao corrigir um preco hoje nao muda o custo de
            ontem.
          </p>
        </>
      )}
    </>
  );
}
