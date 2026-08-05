'use server';

import { revalidatePath } from 'next/cache';
import { TRPCError } from '@trpc/server';
import { requireConsoleSession } from '@/server/console-session';

/**
 * Acoes mutantes do console (ARCHITECTURE.md secao 6).
 *
 * Toda acao passa por `requireConsoleSession`, que devolve 404 para quem nao e staff, e
 * depois pelo mesmo router tRPC das leituras, que reconfere o papel no banco e escreve
 * o `audit_log` dentro da transacao. Nao ha caminho de escrita que fuja disso.
 *
 * O retorno e um resultado com mensagem, e nao uma excecao borbulhando ate a tela: erro
 * de negocio, como slug repetido ou conta que ainda nao existe, precisa virar texto que
 * diz o que fazer, e nao pagina de erro.
 */

export interface ConsoleActionResult {
  readonly ok: boolean;
  readonly message: string;
}

export async function provisionTenantAction(
  _prev: unknown,
  formData: FormData,
): Promise<ConsoleActionResult> {
  const { caller } = await requireConsoleSession();

  const slug = texto(formData, 'slug').toLowerCase();
  const name = texto(formData, 'name');
  const adminEmail = texto(formData, 'adminEmail');
  const cnpj = texto(formData, 'cnpj');
  const retentionDays = Number(texto(formData, 'retentionDays') || '90');
  const maxAdmins = Number(texto(formData, 'maxAdmins') || '1');

  try {
    const criado = await caller.console.provisionTenant({
      slug,
      name,
      cnpj: cnpj === '' ? null : cnpj,
      plan: 'consulting',
      maxAdmins,
      retentionDays,
      adminEmail: adminEmail === '' ? null : adminEmail,
    });

    revalidatePath('/admin');

    if (criado.firstAdmin === null) {
      return {
        ok: true,
        message: `Cliente ${criado.name} criado. Ele ainda nao tem administrador: convide um antes de configurar conexoes.`,
      };
    }

    if (criado.firstAdmin.status === 'account_missing') {
      return {
        ok: true,
        message: `Cliente ${criado.name} criado, mas o convite nao foi enviado: ${criado.firstAdmin.email} ainda nao tem conta. A conta nasce no Supabase Auth e e espelhada aqui; crie a conta por la e repita o convite pela lista de clientes.`,
      };
    }

    return {
      ok: true,
      message: `Cliente ${criado.name} criado e convite de administrador registrado. O vinculo fica pendente ate a pessoa aceitar.`,
    };
  } catch (error) {
    return { ok: false, message: descreverFalha(error) };
  }
}

export async function inviteFirstAdminAction(
  _prev: unknown,
  formData: FormData,
): Promise<ConsoleActionResult> {
  const { caller } = await requireConsoleSession();

  const tenantId = texto(formData, 'tenantId');
  const email = texto(formData, 'adminEmail');

  try {
    const resultado = await caller.console.inviteFirstAdmin({ tenantId, email });

    revalidatePath('/admin');

    switch (resultado.status) {
      case 'invited':
        return { ok: true, message: `Convite de administrador registrado para ${email}.` };
      case 'already_member':
        return { ok: true, message: `${email} ja tem vinculo com este cliente.` };
      default:
        return {
          ok: false,
          message: `${email} ainda nao tem conta. A conta nasce no Supabase Auth e e espelhada aqui; crie a conta por la e repita o convite.`,
        };
    }
  } catch (error) {
    return { ok: false, message: descreverFalha(error) };
  }
}

export async function createModelPriceAction(
  _prev: unknown,
  formData: FormData,
): Promise<ConsoleActionResult> {
  const { caller } = await requireConsoleSession();

  const provider = texto(formData, 'provider');
  const model = texto(formData, 'model');
  const cached = texto(formData, 'cachedInputPer1m');

  try {
    const criado = await caller.console.createModelPrice({
      provider,
      model,
      effectiveFrom: texto(formData, 'effectiveFrom'),
      inputPer1m: texto(formData, 'inputPer1m'),
      outputPer1m: texto(formData, 'outputPer1m'),
      cachedInputPer1m: cached === '' ? null : cached,
      currency: 'USD',
    });

    revalidatePath('/admin/precos');
    revalidatePath('/admin/filas');

    return {
      ok: true,
      message: `Preco de ${criado.provider} ${criado.model} vigente a partir de ${criado.effectiveFrom}. Execucoes ja precificadas nao mudam: o custo delas ficou congelado no registro.`,
    };
  } catch (error) {
    return { ok: false, message: descreverFalha(error) };
  }
}

function texto(formData: FormData, campo: string): string {
  return String(formData.get(campo) ?? '').trim();
}

/**
 * Traduz a falha para o operador sem vazar detalhe interno.
 *
 * Erro de validacao do Zod e de conflito ja vem com texto util e escrito para humano.
 * Qualquer outra coisa vira uma frase generica, porque mensagem de driver de banco na
 * tela nao ajuda ninguem e as vezes carrega dado.
 */
function descreverFalha(error: unknown): string {
  if (error instanceof TRPCError) {
    if (error.code === 'BAD_REQUEST') {
      return primeiraMensagemDeValidacao(error) ?? 'Confira os campos preenchidos.';
    }

    if (error.code === 'CONFLICT') {
      return error.message;
    }
  }

  return 'Nao foi possivel concluir a acao. Tente novamente.';
}

interface ZodIssueLike {
  readonly message?: unknown;
}

function primeiraMensagemDeValidacao(error: TRPCError): string | null {
  const causa = error.cause;

  if (causa === undefined || causa === null || !('issues' in causa)) {
    return null;
  }

  const issues = (causa as { issues?: unknown }).issues;

  if (!Array.isArray(issues) || issues.length === 0) {
    return null;
  }

  const mensagem = (issues[0] as ZodIssueLike).message;

  return typeof mensagem === 'string' ? mensagem : null;
}
