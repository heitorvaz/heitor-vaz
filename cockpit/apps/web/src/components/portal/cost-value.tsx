import { TriangleAlert } from 'lucide-react';
import { cn } from '@/lib/utils';
import { CUSTO_DESCONHECIDO, formatInteger, formatUsd } from '@/lib/format';

/**
 * Valor de custo com a ressalva que ele exige.
 *
 * Sao tres casos diferentes, e colapsar qualquer par deles produz um numero errado com
 * aparencia de certo (DESIGN_BRIEF.md secao 9.1):
 *
 * - custo conhecido e completo: o numero, e mais nada
 * - custo conhecido mas **parcial**: o numero com sinal explicito de que ha execucao
 *   fora dele. Somar so o que da produziria um total menor que o real
 * - custo desconhecido: rotulo proprio, visualmente distinto de "US$ 0,00"
 *
 * A ressalva nao e nota de rodape: ela fica ao lado do numero, porque quem le o numero
 * e quem precisa dela.
 */
export function CostValue({
  costUsd,
  unpricedRuns,
  className,
  size = 'inline',
}: {
  readonly costUsd: string | null;
  readonly unpricedRuns: number;
  readonly className?: string;
  readonly size?: 'inline' | 'destaque';
}) {
  const incompleto = unpricedRuns > 0;
  const desconhecido = costUsd === null;

  const aviso = desconhecido
    ? `Nenhuma das ${formatInteger(unpricedRuns)} execucoes pode ser precificada: o modelo usado ainda nao esta no catalogo de precos.`
    : `${formatInteger(unpricedRuns)} ${unpricedRuns === 1 ? 'execucao usou modelo' : 'execucoes usaram modelo'} sem preco no catalogo, entao este total e menor que o real.`;

  return (
    <span className={cn('inline-flex flex-wrap items-baseline gap-x-2 gap-y-1', className)}>
      <span
        className={cn(
          'tabular',
          size === 'destaque' ? 'text-2xl font-semibold tracking-tight' : 'font-medium',
          desconhecido && 'text-muted-foreground font-normal italic',
        )}
      >
        {desconhecido ? CUSTO_DESCONHECIDO : formatUsd(costUsd)}
      </span>

      {incompleto && (
        <span
          className="text-warning inline-flex items-center gap-1 text-xs font-medium"
          title={aviso}
        >
          <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
          {desconhecido ? 'sem preco no catalogo' : 'total incompleto'}
        </span>
      )}
      {incompleto && <span className="sr-only">{aviso}</span>}
    </span>
  );
}
