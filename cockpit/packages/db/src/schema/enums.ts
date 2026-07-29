import { pgEnum } from 'drizzle-orm/pg-core';

/** Papeis dentro de um tenant (ARCHITECTURE.md secao 2.2). */
export const membershipRole = pgEnum('membership_role', ['admin', 'member', 'viewer']);

export const membershipStatus = pgEnum('membership_status', ['invited', 'active', 'revoked']);

export const tenantStatus = pgEnum('tenant_status', ['active', 'suspended', 'archived']);

export const connectionStatus = pgEnum('connection_status', [
  'pending',
  'verifying',
  'active',
  'error',
  'paused',
]);

/**
 * Status de agente.
 *
 * Nota de divergencia na spec: a DDL da secao 2.3 lista apenas active, paused e
 * archived, mas a secao 3, porta 1, exige que o auto provisionamento crie o agente em
 * `discovered` para o admin nomear depois. O enum cobre os quatro, senao o PR 4 nao
 * tem onde escrever.
 */
export const agentStatus = pgEnum('agent_status', ['discovered', 'active', 'paused', 'archived']);

export const agentPlatform = pgEnum('agent_platform', [
  'n8n',
  'leavo',
  'http',
  'openai_assistant',
  'langchain',
  'crewai',
  'custom',
  'paperclip',
]);

export const agentAccessLevel = pgEnum('agent_access_level', ['view', 'operate']);

export const auditActorType = pgEnum('audit_actor_type', ['user', 'startu', 'system', 'api_key']);
