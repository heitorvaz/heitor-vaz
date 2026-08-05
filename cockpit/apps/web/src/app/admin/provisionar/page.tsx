import { requireConsoleSession } from '@/server/console-session';
import { ConsoleForm, Field } from '@/components/console/console-form';
import { Panel, SectionTitle } from '@/components/ui/panel';
import { inviteFirstAdminAction, provisionTenantAction } from '@/app/admin/actions';

/**
 * Provisionamento de cliente e do primeiro administrador (ARCHITECTURE.md secao 6).
 *
 * Sao dois formularios, e nao um passo a passo, porque as duas acoes acontecem em
 * momentos diferentes na vida real: o cliente e criado no dia da assinatura, e o
 * administrador dele entra quando a conta existir no Supabase Auth. Forcar os dois no
 * mesmo envio faria o segundo bloquear o primeiro.
 */
export default async function ProvisionarPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireConsoleSession();

  const params = await searchParams;
  const tenantPedido = primeiro(params['tenantId']);
  const view = await session.caller.console.tenants({ days: 30 });
  const semAdmin = view.tenants.filter((tenant) => tenant.admins === 0);

  return (
    <>
      <h1 className="mb-8 text-xl font-semibold tracking-tight">Provisionar</h1>

      <Panel className="mb-10 p-6">
        <SectionTitle hint="O identificador vira parte do endereco e nao muda depois. Use o nome curto da empresa, em minusculas.">
          Novo cliente
        </SectionTitle>

        <ConsoleForm action={provisionTenantAction} submitLabel="Criar cliente">
          <Field label="Nome da empresa" name="name" required placeholder="Acme Industria" />
          <Field
            label="Identificador"
            name="slug"
            required
            placeholder="acme"
            hint="Minusculas, numeros e hifen."
          />
          <Field label="CNPJ" name="cnpj" placeholder="00.000.000/0001-00" />
          <Field
            label="E-mail do primeiro administrador"
            name="adminEmail"
            type="email"
            placeholder="pessoa@acme.com.br"
            hint="Opcional. O convite so e registrado se ja existir uma conta com este e-mail: identidade nasce no Supabase Auth, nunca aqui."
          />
          <Field
            label="Retencao de payload em dias"
            name="retentionDays"
            type="number"
            defaultValue="90"
          />
          <Field
            label="Limite de administradores"
            name="maxAdmins"
            type="number"
            defaultValue="1"
            hint="Regra de negocio configuravel, imposta por trigger no banco."
          />
        </ConsoleForm>
      </Panel>

      <Panel className="p-6">
        <SectionTitle
          hint={
            semAdmin.length === 0
              ? 'Todos os clientes tem pelo menos um administrador.'
              : `${semAdmin.length} cliente(s) ainda sem administrador.`
          }
        >
          Convidar o primeiro administrador
        </SectionTitle>

        <ConsoleForm action={inviteFirstAdminAction} submitLabel="Registrar convite">
          <label className="flex flex-col gap-1">
            <span className="text-sm font-medium">Cliente</span>
            <select
              name="tenantId"
              required
              defaultValue={tenantPedido ?? ''}
              className="border-border bg-surface rounded-md border px-3 py-1.5 text-sm"
            >
              <option value="" disabled>
                Escolha o cliente
              </option>
              {view.tenants.map((tenant) => (
                <option key={tenant.id} value={tenant.id}>
                  {tenant.name}
                  {tenant.admins === 0 ? ' (sem administrador)' : ''}
                </option>
              ))}
            </select>
          </label>

          <Field label="E-mail" name="adminEmail" type="email" required />
        </ConsoleForm>
      </Panel>
    </>
  );
}

function primeiro(value: string | string[] | undefined): string | null {
  const bruto = Array.isArray(value) ? value[0] : value;

  return bruto === undefined || bruto === '' ? null : bruto;
}
