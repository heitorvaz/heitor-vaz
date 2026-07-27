import { resolveBrand } from '@cockpit/core/brand';

export default function HomePage() {
  const brand = resolveBrand();

  return (
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center gap-4 px-6">
      <h1 className="text-2xl font-semibold tracking-tight">{brand.appName}</h1>
      <p className="text-muted-foreground text-sm">
        Ambiente de desenvolvimento no ar. Ainda nao ha nenhuma tela de produto: o portal comeca no
        PR 7, com Overview, Agentes e detalhe de execucao.
      </p>
      <p className="text-muted-foreground text-sm">
        Para conferir a API interna, chame{' '}
        <code className="bg-muted rounded px-1.5 py-0.5 text-xs">/api/trpc/health.ping</code>.
      </p>
    </main>
  );
}
