import type { ModelPriceRow } from '@cockpit/db';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { formatUsd } from '@/lib/format';

/**
 * Catalogo de precos de modelos (ARCHITECTURE.md secao 6).
 *
 * A tabela mostra a vigencia inteira, e nao so o preco atual, porque e a vigencia que
 * sustenta a regra 8 do CLAUDE.md: o custo de um run de marco foi calculado com o preco
 * de marco, e corrigir o preco hoje nao pode mexer nele. Esconder o historico faria a
 * tela parecer dizer que existe um preco unico por modelo.
 *
 * `sem tarifa de cache` e um estado proprio, distinto de `US$ 0,00`: nulo significa que
 * o provedor nao publica tarifa de cache, e o motor cobra o token servido do cache como
 * entrada cheia.
 */
export function PricingCatalog({ precos }: { readonly precos: readonly ModelPriceRow[] }) {
  if (precos.length === 0) {
    return (
      <EmptyState
        title="Nenhum preco cadastrado"
        description="Sem preco no catalogo, toda execucao que usar modelo fica marcada como sem preco e o custo aparece como desconhecido, nunca como zero. Comece pelos modelos que ja apareceram na fila."
        action={{ label: 'Ver fila de modelos sem preco', href: '/admin/filas' }}
      />
    );
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[46rem] text-sm">
        <thead>
          <tr className="text-muted-foreground border-b text-left text-xs">
            <th className="py-2 pr-4 font-medium">Provedor e modelo</th>
            <th className="py-2 pr-4 font-medium">Vigencia</th>
            <th className="py-2 pr-4 text-right font-medium">Entrada por 1M</th>
            <th className="py-2 pr-4 text-right font-medium">Saida por 1M</th>
            <th className="py-2 text-right font-medium">Cache por 1M</th>
          </tr>
        </thead>
        <tbody className="divide-border divide-y">
          {precos.map((preco) => (
            <tr key={preco.id}>
              <td className="py-2.5 pr-4">
                <span className="font-medium">{preco.model}</span>
                <span className="text-muted-foreground"> · {preco.provider}</span>
              </td>
              <td className="py-2.5 pr-4">
                <span className="tabular text-xs">
                  {preco.effectiveFrom} ate {preco.effectiveTo ?? 'hoje'}
                </span>
                {preco.effectiveTo === null && (
                  <Badge tone="positivo" className="ml-2">
                    vigente
                  </Badge>
                )}
              </td>
              <td className="tabular py-2.5 pr-4 text-right">{formatUsd(preco.inputPer1m)}</td>
              <td className="tabular py-2.5 pr-4 text-right">{formatUsd(preco.outputPer1m)}</td>
              <td className="tabular py-2.5 text-right">
                {preco.cachedInputPer1m === null ? (
                  <span className="text-muted-foreground text-xs italic">sem tarifa de cache</span>
                ) : (
                  formatUsd(preco.cachedInputPer1m)
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
