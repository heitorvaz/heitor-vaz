'use client';

import { useActionState } from 'react';
import { resolveBrand } from '@cockpit/core/brand';
import { sendMagicLink, type MagicLinkResult } from './actions';

const estadoInicial: MagicLinkResult | null = null;

export default function LoginPage() {
  const brand = resolveBrand({
    NEXT_PUBLIC_APP_NAME: process.env['NEXT_PUBLIC_APP_NAME'],
  });
  const [state, formAction, pending] = useActionState(sendMagicLink, estadoInicial);

  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center gap-6 px-6">
      <div className="space-y-1">
        <h1 className="text-xl font-semibold tracking-tight">{brand.appName}</h1>
        <p className="text-muted-foreground text-sm">
          Informe o e-mail do seu convite. Enviamos um link de acesso, sem senha.
        </p>
      </div>

      <form action={formAction} className="space-y-3">
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">E-mail</span>
          <input
            type="email"
            name="email"
            required
            autoComplete="email"
            className="border-border w-full rounded-lg border px-3 py-2 text-sm"
            placeholder="voce@empresa.com.br"
          />
        </label>

        <button
          type="submit"
          disabled={pending}
          className="bg-foreground text-background w-full rounded-lg px-3 py-2 text-sm font-medium disabled:opacity-60"
        >
          {pending ? 'Enviando...' : 'Enviar link de acesso'}
        </button>
      </form>

      {state !== null && (
        <p
          role="status"
          className={state.ok ? 'text-sm' : 'text-sm text-red-600 dark:text-red-400'}
        >
          {state.message}
        </p>
      )}

      <p className="text-muted-foreground text-xs">
        O acesso comeca sempre por convite de um administrador da sua conta.
      </p>
    </main>
  );
}
