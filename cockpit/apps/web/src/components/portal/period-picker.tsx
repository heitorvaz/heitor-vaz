import Link from 'next/link';
import { cn } from '@/lib/utils';

/**
 * Seletor de periodo.
 *
 * Sao links, e nao um controle com estado no cliente: o periodo faz parte do endereco,
 * entao a tela filtrada e compartilhavel e volta igual pelo historico do navegador.
 * De quebra, a pagina inteira continua sendo Server Component.
 */

export const PERIODOS = [
  { days: 7, label: '7 dias' },
  { days: 30, label: '30 dias' },
  { days: 90, label: '90 dias' },
] as const;

export function PeriodPicker({
  atual,
  basePath,
}: {
  readonly atual: number;
  readonly basePath: string;
}) {
  return (
    <div className="flex items-center gap-1" role="group" aria-label="Periodo exibido">
      {PERIODOS.map((periodo) => {
        const ativo = periodo.days === atual;

        return (
          <Link
            key={periodo.days}
            href={`${basePath}?dias=${periodo.days}`}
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
  );
}

/** Le e valida o parametro de periodo. Valor invalido cai no default em vez de quebrar. */
export function parsePeriodo(value: string | string[] | undefined): 7 | 30 | 90 {
  const bruto = Array.isArray(value) ? value[0] : value;
  const numero = Number(bruto);

  return numero === 7 || numero === 90 ? numero : 30;
}
