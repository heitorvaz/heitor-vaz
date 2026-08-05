'use client';

import { useActionState } from 'react';
import { cn } from '@/lib/utils';
import type { ConsoleActionResult } from '@/app/admin/actions';

/**
 * Casca comum dos formularios do console.
 *
 * Ela existe por um motivo so, e e de honestidade: toda acao do console precisa dizer o
 * que aconteceu, inclusive quando o resultado foi parcial. Provisionar um cliente cujo
 * primeiro admin ainda nao tem conta e sucesso e pendencia ao mesmo tempo, e um toast
 * verde generico apagaria a segunda metade.
 *
 * Cliente por necessidade, e nao por preferencia: `useActionState` mantem a mensagem na
 * tela depois do envio sem transformar a pagina inteira em componente de cliente.
 */

export type ConsoleFormAction = (
  prev: ConsoleActionResult | null,
  formData: FormData,
) => Promise<ConsoleActionResult>;

export function ConsoleForm({
  action,
  submitLabel,
  children,
}: {
  readonly action: ConsoleFormAction;
  readonly submitLabel: string;
  readonly children: React.ReactNode;
}) {
  const [resultado, submit, pendente] = useActionState<ConsoleActionResult | null, FormData>(
    action,
    null,
  );

  return (
    <form action={submit} className="flex flex-col gap-4">
      {children}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={pendente}
          className="bg-foreground text-background rounded-md px-3 py-1.5 text-sm font-medium disabled:opacity-60"
        >
          {pendente ? 'Enviando' : submitLabel}
        </button>
      </div>

      {resultado !== null && (
        <p
          role="status"
          className={cn(
            'max-w-prose text-sm',
            resultado.ok ? 'text-foreground' : 'text-danger font-medium',
          )}
        >
          {resultado.message}
        </p>
      )}
    </form>
  );
}

export function Field({
  label,
  name,
  hint,
  type = 'text',
  defaultValue,
  required = false,
  placeholder,
}: {
  readonly label: string;
  readonly name: string;
  readonly hint?: string;
  readonly type?: string;
  readonly defaultValue?: string;
  readonly required?: boolean;
  readonly placeholder?: string;
}) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-sm font-medium">{label}</span>
      <input
        name={name}
        type={type}
        defaultValue={defaultValue}
        required={required}
        placeholder={placeholder}
        className="border-border bg-surface rounded-md border px-3 py-1.5 text-sm"
      />
      {hint !== undefined && <span className="text-muted-foreground text-xs">{hint}</span>}
    </label>
  );
}
