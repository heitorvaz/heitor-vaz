import { cookies } from 'next/headers';
import type { TenantRole } from '@cockpit/core';
import type { TenantContext } from '@cockpit/db';
import { createSupabaseServerClient } from './supabase';

/**
 * Resolucao da sessao para um `TenantContext`.
 *
 * O tenant vem da membership do usuario, nunca de subdominio (ARCHITECTURE.md secao
 * 5.1). Quando ha mais de uma, um cookie guarda a escolhida.
 */

export const ACTIVE_TENANT_COOKIE = 'cockpit_tenant';
export const IMPERSONATION_COOKIE = 'cockpit_impersonating';

export interface SessionUser {
  readonly id: string;
  readonly email: string;
}

export async function getSessionUser(): Promise<SessionUser | null> {
  const supabase = await createSupabaseServerClient();

  if (supabase === null) {
    return null;
  }

  // `getUser` valida o token no servidor. `getSession` apenas le o cookie e por isso
  // nao serve para decisao de autorizacao.
  const { data, error } = await supabase.auth.getUser();

  if (error !== null || data.user === null || data.user.email === undefined) {
    return null;
  }

  return { id: data.user.id, email: data.user.email };
}

export interface ResolveContextInput {
  readonly user: SessionUser;
  readonly memberships: readonly {
    readonly tenant_id: string;
    readonly role: TenantRole;
  }[];
  readonly isStartuStaff: boolean;
  readonly requestedTenantId?: string | null;
  readonly impersonating?: boolean;
  readonly ip?: string | null;
}

/**
 * Monta o `TenantContext` a partir das memberships.
 *
 * Funcao pura de proposito, para ser testavel sem Supabase e sem banco. Devolve null
 * quando o usuario nao tem acesso ao tenant pedido, que a rota traduz em 404.
 */
export function resolveTenantContext(input: ResolveContextInput): TenantContext | null {
  if (input.impersonating === true && input.isStartuStaff && input.requestedTenantId) {
    return {
      tenantId: input.requestedTenantId,
      userId: input.user.id,
      role: null,
      isStartuStaff: true,
      impersonating: true,
      ip: input.ip ?? null,
    };
  }

  const requested = input.requestedTenantId;

  const chosen =
    typeof requested === 'string' && requested !== ''
      ? input.memberships.find((m) => m.tenant_id === requested)
      : input.memberships[0];

  if (chosen === undefined) {
    return null;
  }

  return {
    tenantId: chosen.tenant_id,
    userId: input.user.id,
    role: chosen.role,
    isStartuStaff: input.isStartuStaff,
    impersonating: false,
    ip: input.ip ?? null,
  };
}

export async function readTenantCookies(): Promise<{
  readonly tenantId: string | null;
  readonly impersonating: boolean;
}> {
  const store = await cookies();

  return {
    tenantId: store.get(ACTIVE_TENANT_COOKIE)?.value ?? null,
    impersonating: store.get(IMPERSONATION_COOKIE)?.value === '1',
  };
}
