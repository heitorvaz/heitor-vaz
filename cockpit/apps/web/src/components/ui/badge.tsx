import { cn } from '@/lib/utils';
import type { Tone } from '@/lib/vocabulary';

/**
 * Marcador de estado.
 *
 * Quatro tons, e nao um por estado. A cor entra como tinta sobre a superficie do
 * proprio tom, e nunca cinza sobre superficie colorida, que e onde o contraste
 * costuma quebrar (DESIGN_BRIEF.md secao 11).
 *
 * Elevacao declarada uma vez: so borda, sem sombra.
 */

const TONE_CLASS: Readonly<Record<Tone, string>> = {
  neutro: 'border-border bg-muted text-muted-foreground',
  positivo: 'border-success/35 bg-success/10 text-success',
  atencao: 'border-warning/40 bg-warning/12 text-warning',
  critico: 'border-danger/35 bg-danger/10 text-danger',
};

export function Badge({
  tone = 'neutro',
  children,
  className,
}: {
  readonly tone?: Tone;
  readonly children: React.ReactNode;
  readonly className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-medium whitespace-nowrap',
        TONE_CLASS[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}
