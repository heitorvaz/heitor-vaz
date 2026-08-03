import { cn } from '@/lib/utils';
import { formatDuration, formatTokens, formatUsd } from '@/lib/format';
import { spanTypeLabel } from '@/lib/vocabulary';
import type { SpanRow } from '@cockpit/db';

/**
 * Cascata de latencia dos passos de uma execucao.
 *
 * Tres problemas reais moldam este componente (DESIGN_BRIEF.md secao 6).
 *
 * 1. **A duracao varia em ordens de grandeza.** Um passo de 12 ms ao lado de um de 40 s.
 *    A posicao e a largura sao **lineares**, porque so a escala linear diz a verdade
 *    sobre proporcao: a barra do passo de 40 s precisa parecer mil vezes maior. Escala
 *    log resolveria a visibilidade mentindo sobre a proporcao, que e justamente a
 *    pergunta da tela. O passo curto nao some porque tem largura minima e porque a
 *    duracao esta escrita ao lado, sempre
 * 2. **Pode haver aninhamento.** `parent_span_id` faz disto arvore, e nao lista. O
 *    recuo mostra a profundidade sem esconder passo nenhum
 * 3. **Precisa funcionar no telefone.** O alerta chega no celular e e de la que a
 *    pessoa abre a execucao que falhou. No estreito, os metadados quebram para baixo da
 *    barra em vez de sumirem numa coluna cortada
 *
 * Contraste: nenhum rotulo e escrito **sobre** a barra colorida. Texto fica fora dela,
 * sobre a superficie, que e onde o contraste de 4,5:1 se sustenta.
 */

const TYPE_COLOR: Readonly<Record<string, string>> = {
  llm: 'bg-series-1',
  tool: 'bg-series-2',
  http: 'bg-series-3',
  retrieval: 'bg-series-4',
  agent: 'bg-series-5',
  decision: 'bg-series-4',
  human: 'bg-series-5',
};

/** Largura minima de barra, para que um passo de 12 ms continue clicavel e visivel. */
const LARGURA_MINIMA_PCT = 1.5;

export function SpanWaterfall({
  spans,
  runStartedAt,
  runDurationMs,
}: {
  readonly spans: readonly SpanRow[];
  readonly runStartedAt: Date;
  readonly runDurationMs: number | null;
}) {
  const inicio = runStartedAt.getTime();

  // A janela e a maior entre a duracao declarada do run e o fim do ultimo passo. Um
  // passo que termina depois do fim informado nao pode escapar do grafico.
  const fimDosPassos = spans.reduce((fim, span) => {
    const termino = span.startedAt.getTime() + (span.durationMs ?? 0);
    return Math.max(fim, termino);
  }, inicio);

  const janela = Math.max(fimDosPassos - inicio, runDurationMs ?? 0, 1);
  const profundidades = calcularProfundidades(spans);

  return (
    <ol className="divide-border divide-y">
      {spans.map((span) => {
        const offset = ((span.startedAt.getTime() - inicio) / janela) * 100;
        const largura = ((span.durationMs ?? 0) / janela) * 100;
        const profundidade = profundidades.get(span.id) ?? 0;
        const erro = span.status !== null && span.status !== 'ok';

        return (
          <li key={span.id} className="py-3">
            <div
              className="flex flex-col gap-2 sm:flex-row sm:items-baseline sm:gap-4"
              style={{ paddingLeft: `${Math.min(profundidade, 4) * 16}px` }}
            >
              <div className="min-w-0 sm:w-64 sm:shrink-0">
                <p className="truncate text-sm font-medium" title={span.name}>
                  {span.name}
                </p>
                <p className="text-muted-foreground text-xs">
                  {spanTypeLabel(span.type)}
                  {span.model !== null && ` · ${span.model}`}
                  {erro && <span className="text-danger font-medium"> · {span.status}</span>}
                </p>
              </div>

              <div className="min-w-0 flex-1">
                <div className="bg-muted relative h-2.5 w-full overflow-hidden rounded-full">
                  <div
                    className={cn(
                      'absolute inset-y-0 rounded-full',
                      erro ? 'bg-danger' : (TYPE_COLOR[span.type] ?? 'bg-series-1'),
                    )}
                    style={{
                      left: `${Math.min(Math.max(offset, 0), 100)}%`,
                      width: `${Math.min(Math.max(largura, LARGURA_MINIMA_PCT), 100)}%`,
                    }}
                  />
                </div>
              </div>

              <div className="text-muted-foreground tabular flex shrink-0 flex-wrap gap-x-4 text-xs sm:justify-end">
                <span className="text-foreground font-medium">
                  {formatDuration(span.durationMs)}
                </span>
                {span.type === 'llm' && (
                  <>
                    <span>
                      {formatTokens(span.tokensIn)} entrada / {formatTokens(span.tokensOut)} saida
                    </span>
                    <span className={cn(span.costUsd === null && 'text-warning')}>
                      {span.costUsd === null ? 'sem preco' : formatUsd(span.costUsd)}
                    </span>
                  </>
                )}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Profundidade de cada span na arvore.
 *
 * Percorre subindo pelos pais em vez de descer recursivamente, o que mantem o custo
 * linear e nao estoura a pilha num run de 200 passos. Ciclo em `parent_span_id` nao
 * derruba a tela: o contador de guarda corta.
 */
function calcularProfundidades(spans: readonly SpanRow[]): ReadonlyMap<string, number> {
  const porId = new Map(spans.map((span) => [span.id, span]));
  const profundidades = new Map<string, number>();

  for (const span of spans) {
    let profundidade = 0;
    let atual = span.parentSpanId;

    while (atual !== null && profundidade < spans.length) {
      const pai = porId.get(atual);

      if (pai === undefined) {
        break;
      }

      profundidade += 1;
      atual = pai.parentSpanId;
    }

    profundidades.set(span.id, profundidade);
  }

  return profundidades;
}
