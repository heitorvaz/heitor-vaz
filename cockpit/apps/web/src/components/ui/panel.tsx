import { cn } from '@/lib/utils';

/**
 * Superficie de conteudo.
 *
 * Elevacao declarada uma vez: borda de 1px, sem sombra. Borda sob sombra larga e o
 * cartao fantasma que o piso de qualidade reprova. Raio de 14px, dentro da faixa de
 * 12 a 16 (DESIGN_BRIEF.md secao 11).
 *
 * O componente existe para agrupar, e nao para ser a estrutura da pagina: uma grade de
 * paineis do mesmo tamanho e exatamente o default recusado pelo briefing.
 */
export function Panel({
  children,
  className,
}: {
  readonly children: React.ReactNode;
  readonly className?: string;
}) {
  return <section className={cn('bg-surface rounded-lg border', className)}>{children}</section>;
}

/**
 * Titulo de secao.
 *
 * Mais espaco acima do que abaixo, e sem kicker: o titulo carrega o proprio peso.
 */
export function SectionTitle({
  children,
  hint,
  className,
}: {
  readonly children: React.ReactNode;
  readonly hint?: React.ReactNode;
  readonly className?: string;
}) {
  return (
    <div className={cn('mb-4', className)}>
      <h2 className="text-base font-semibold tracking-tight">{children}</h2>
      {hint !== undefined && <p className="text-muted-foreground mt-1 text-sm">{hint}</p>}
    </div>
  );
}
