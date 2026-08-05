import { requireConsoleSession } from '@/server/console-session';
import { ConsoleForm, Field } from '@/components/console/console-form';
import { PricingCatalog } from '@/components/console/pricing-catalog';
import { Panel, SectionTitle } from '@/components/ui/panel';
import { createModelPriceAction } from '@/app/admin/actions';

/**
 * Catalogo de precos de modelos (ARCHITECTURE.md secao 6).
 *
 * O formulario chega preenchido quando a pessoa vem da fila de modelos sem preco: a
 * fila sabe provedor e modelo, e repetir a digitacao seria a fonte mais provavel de
 * cadastrar o preco no modelo errado.
 *
 * Nao ha edicao nem exclusao nesta tela, e a ausencia e proposital. Corrigir uma tarifa
 * ja usada mudaria, na proxima reprecificacao, o custo de execucoes antigas. O caminho
 * correto e uma vigencia nova, que e o que o formulario faz (CLAUDE.md secao 4, regra 8).
 */
export default async function PrecosPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireConsoleSession();

  const params = await searchParams;
  const provider = primeiro(params['provider']);
  const model = primeiro(params['model']);

  const precos = await session.caller.console.modelPricing({ provider, model });
  const filtrando = provider !== null || model !== null;

  return (
    <>
      <h1 className="mb-8 text-xl font-semibold tracking-tight">Precos de modelos</h1>

      <Panel className="mb-10 p-6">
        <SectionTitle hint="Valores em dolar por milhao de tokens, com a vigencia a partir da qual passam a valer. O que ja foi precificado nao muda.">
          {filtrando ? `Cadastrar preco de ${model ?? 'modelo'}` : 'Cadastrar vigencia'}
        </SectionTitle>

        <ConsoleForm action={createModelPriceAction} submitLabel="Cadastrar preco">
          <Field
            label="Provedor"
            name="provider"
            required
            defaultValue={provider ?? ''}
            placeholder="openai"
          />
          <Field
            label="Modelo"
            name="model"
            required
            defaultValue={model ?? ''}
            placeholder="gpt-4.1-mini"
          />
          <Field
            label="Vigente a partir de"
            name="effectiveFrom"
            type="date"
            required
            hint="A vigencia aberta anterior deste modelo, se houver, e fechada nesta data."
          />
          <Field label="Entrada por 1M de tokens" name="inputPer1m" required placeholder="0.40" />
          <Field label="Saida por 1M de tokens" name="outputPer1m" required placeholder="1.60" />
          <Field
            label="Cache por 1M de tokens"
            name="cachedInputPer1m"
            placeholder="0.10"
            hint="Deixe vazio quando o provedor nao publica tarifa de cache. Vazio nao e zero: o token servido do cache passa a ser cobrado como entrada cheia."
          />
        </ConsoleForm>
      </Panel>

      <SectionTitle
        hint={
          filtrando
            ? 'Mostrando apenas o modelo que veio da fila. Abra a tela sem filtro para ver o catalogo inteiro.'
            : undefined
        }
      >
        Catalogo
      </SectionTitle>

      <PricingCatalog precos={precos} />
    </>
  );
}

function primeiro(value: string | string[] | undefined): string | null {
  const bruto = Array.isArray(value) ? value[0] : value;

  return bruto === undefined || bruto === '' ? null : bruto;
}
