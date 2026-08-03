'use client';

import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { formatDayLabel, formatInteger, formatUsd } from '@/lib/format';

/**
 * Volume e custo no mesmo painel.
 *
 * Os dois contam historias diferentes e as vezes contraditorias: custo sobe e volume
 * cai quando alguem troca de modelo (DESIGN_BRIEF.md secao 6). Separar em dois graficos
 * esconderia exatamente esse cruzamento, que e a pergunta mais util da tela. Ficam
 * sobrepostos, com eixos proprios e formas diferentes, para que ninguem leia a linha de
 * custo na escala de execucoes: barra e contagem, linha e dinheiro.
 *
 * Dia sem preco nenhum sai da linha de custo em vez de virar zero, e a marcacao do que
 * ficou incompleto aparece no tooltip.
 */

export interface VolumeCostPoint {
  readonly day: string;
  readonly runs: number;
  readonly runsError: number;
  readonly costUsd: string | null;
  readonly unpricedRuns: number;
}

interface ChartRow {
  readonly day: string;
  readonly label: string;
  readonly runs: number;
  readonly runsError: number;
  readonly cost: number | null;
  readonly unpricedRuns: number;
}

export function VolumeCostChart({ points }: { readonly points: readonly VolumeCostPoint[] }) {
  const rows: ChartRow[] = points.map((point) => ({
    day: point.day,
    label: formatDayLabel(point.day),
    runs: point.runs,
    runsError: point.runsError,
    cost: point.costUsd === null ? null : Number(point.costUsd),
    unpricedRuns: point.unpricedRuns,
  }));

  return (
    <div className="h-64 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--color-border)" vertical={false} />
          <XAxis
            dataKey="label"
            tickLine={false}
            axisLine={{ stroke: 'var(--color-border)' }}
            tick={{ fill: 'var(--color-muted-foreground)', fontSize: 12 }}
            minTickGap={24}
          />
          <YAxis
            yAxisId="runs"
            tickLine={false}
            axisLine={false}
            width={44}
            tick={{ fill: 'var(--color-muted-foreground)', fontSize: 12 }}
          />
          <YAxis
            yAxisId="cost"
            orientation="right"
            tickLine={false}
            axisLine={false}
            width={56}
            tick={{ fill: 'var(--color-muted-foreground)', fontSize: 12 }}
          />
          <Tooltip
            cursor={{ fill: 'var(--color-muted)' }}
            content={({ active, payload }) => {
              if (active !== true || payload === undefined || payload.length === 0) {
                return null;
              }

              const row = payload[0]?.payload as ChartRow | undefined;

              if (row === undefined) {
                return null;
              }

              return (
                <div className="bg-surface rounded-md border px-3 py-2 text-sm shadow-sm">
                  <p className="font-medium">{row.label}</p>
                  <p className="text-muted-foreground tabular">
                    {formatInteger(row.runs)} execucoes, {formatInteger(row.runsError)} com erro
                  </p>
                  <p className="text-muted-foreground tabular">
                    {row.cost === null ? 'sem preco' : formatUsd(String(row.cost))}
                  </p>
                  {row.unpricedRuns > 0 && (
                    <p className="text-warning mt-1 text-xs">
                      {formatInteger(row.unpricedRuns)} sem preco no catalogo
                    </p>
                  )}
                </div>
              );
            }}
          />
          <Bar
            yAxisId="runs"
            dataKey="runs"
            name="execucoes"
            fill="var(--color-series-1)"
            radius={[3, 3, 0, 0]}
            maxBarSize={28}
          />
          <Bar
            yAxisId="runs"
            dataKey="runsError"
            name="com erro"
            fill="var(--color-danger)"
            radius={[3, 3, 0, 0]}
            maxBarSize={28}
          />
          <Line
            yAxisId="cost"
            type="monotone"
            dataKey="cost"
            name="custo"
            stroke="var(--color-series-2)"
            strokeWidth={2}
            dot={false}
            connectNulls={false}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}
