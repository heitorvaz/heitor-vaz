import { cn } from '@/lib/utils';
import { formatDayLabel, formatInteger } from '@/lib/format';

/**
 * Faixa de atividade diaria de um agente.
 *
 * Nao e sparkline decorativo. Ela responde uma pergunta que a pessoa tem olhando a
 * lista: "este agente esta executando de forma continua, ou parou em algum dia?"
 * (DESIGN_BRIEF.md secao 11). Por isso a leitura util e o **buraco**, e nao a curva:
 * dia sem execucao aparece como celula vazia com contorno, e nao como linha no chao,
 * que e o que uma sparkline faria.
 *
 * A altura nao codifica volume porque volume ja esta na coluna ao lado em numero. O
 * que a faixa codifica e presenca.
 */
export function ActivityStrip({
  activity,
  days,
  className,
}: {
  readonly activity: readonly { readonly day: string; readonly runs: number }[];
  readonly days: number;
  readonly className?: string;
}) {
  const byDay = new Map(activity.map((item) => [item.day, item.runs]));
  const maximo = activity.reduce((max, item) => Math.max(max, item.runs), 0);

  const hoje = new Date();
  const celulas = Array.from({ length: days }, (_, index) => {
    const data = new Date(
      Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth(), hoje.getUTCDate() - (days - 1 - index)),
    );
    const day = data.toISOString().slice(0, 10);
    const runs = byDay.get(day) ?? 0;

    return { day, runs };
  });

  if (maximo === 0) {
    return (
      <p className={cn('text-muted-foreground text-xs', className)}>nenhuma execucao no periodo</p>
    );
  }

  return (
    <div className={cn('flex items-end gap-px', className)} role="img" aria-label={resumo(celulas)}>
      {celulas.map((celula) => {
        const proporcao = celula.runs === 0 ? 0 : Math.max(celula.runs / maximo, 0.2);

        return (
          <span
            key={celula.day}
            title={`${formatDayLabel(celula.day)}: ${formatInteger(celula.runs)} execucoes`}
            className={cn(
              'h-6 w-1.5 shrink-0 rounded-[1px]',
              celula.runs === 0 ? 'border-border border border-dashed' : 'bg-series-1',
            )}
            style={celula.runs === 0 ? undefined : { height: `${Math.round(proporcao * 24)}px` }}
          />
        );
      })}
    </div>
  );
}

function resumo(celulas: readonly { readonly day: string; readonly runs: number }[]): string {
  const parados = celulas.filter((celula) => celula.runs === 0).length;

  return `Atividade diaria: ${celulas.length - parados} dias com execucao, ${parados} dias sem nenhuma.`;
}
