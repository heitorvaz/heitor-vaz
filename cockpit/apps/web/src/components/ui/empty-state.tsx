import Link from 'next/link';
import { cn } from '@/lib/utils';

/**
 * Estado vazio.
 *
 * Aqui isto nao e caso de canto: todo cliente comeca com zero de tudo, e um member pode
 * continuar com zero para sempre (DESIGN_BRIEF.md secao 10). Por isso o componente
 * **exige** uma acao ou uma explicacao do que a pessoa faz agora. Um vazio que so diz
 * "nenhum dado" e uma falha de produto, nao um estado neutro.
 */
export function EmptyState({
  title,
  description,
  action,
  tone = 'neutro',
  className,
}: {
  readonly title: string;
  readonly description: string;
  readonly action?: { readonly label: string; readonly href: string };
  /** `atencao` para o vazio que na verdade e um incidente, como agente parado. */
  readonly tone?: 'neutro' | 'atencao';
  readonly className?: string;
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-start gap-2 rounded-md border border-dashed px-5 py-8',
        tone === 'atencao' ? 'border-warning/50 bg-warning/5' : 'border-border',
        className,
      )}
    >
      <p className="text-sm font-medium">{title}</p>
      <p className="text-muted-foreground max-w-prose text-sm">{description}</p>
      {action !== undefined && (
        <Link
          href={action.href}
          className="text-accent mt-1 text-sm font-medium underline underline-offset-4"
        >
          {action.label}
        </Link>
      )}
    </div>
  );
}
