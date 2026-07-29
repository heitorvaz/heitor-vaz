import { randomUUID } from 'node:crypto';
import { createConnection } from '../client';

/**
 * Seed de desenvolvimento.
 *
 * Cria um tenant, um admin, um member e dois agentes, sendo um deles restrito. E o
 * cenario minimo para exercitar a regra de visibilidade por uniao no ambiente local.
 *
 * Idempotente: rodar de novo nao duplica nada.
 */

const TENANT_SLUG = 'acme';
const ADMIN_EMAIL = 'admin@acme.test';
const MEMBER_EMAIL = 'member@acme.test';
const STAFF_EMAIL = 'staff@startu.test';

const sql = createConnection({ max: 1 });

try {
  const [tenant] = await sql<{ id: string }[]>`
    INSERT INTO tenants (slug, name, max_admins)
    VALUES (${TENANT_SLUG}, 'Acme Industria', 1)
    ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
    RETURNING id
  `;

  const tenantId = tenant!.id;

  const upsertUser = async (email: string, name: string, staff = false) => {
    const rows = await sql<{ id: string }[]>`
      INSERT INTO users (id, email, name, is_startu_staff)
      VALUES (${randomUUID()}, ${email}, ${name}, ${staff})
      ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name
      RETURNING id
    `;
    return rows[0]!.id;
  };

  const adminId = await upsertUser(ADMIN_EMAIL, 'Ana Admin');
  const memberId = await upsertUser(MEMBER_EMAIL, 'Marcos Member');
  await upsertUser(STAFF_EMAIL, 'Sofia StartU', true);

  for (const [userId, role] of [
    [adminId, 'admin'],
    [memberId, 'member'],
  ] as const) {
    await sql`
      INSERT INTO memberships (tenant_id, user_id, role, status, accepted_at)
      VALUES (${tenantId}, ${userId}, ${role}, 'active', now())
      ON CONFLICT (tenant_id, user_id) DO NOTHING
    `;
  }

  const [liberado] = await sql<{ id: string }[]>`
    INSERT INTO agents (tenant_id, key, name, platform, status)
    VALUES (${tenantId}, 'sdr-inbound', 'SDR Inbound', 'n8n', 'active')
    ON CONFLICT (tenant_id, key) DO UPDATE SET name = EXCLUDED.name
    RETURNING id
  `;

  await sql`
    INSERT INTO agents (tenant_id, key, name, platform, status)
    VALUES (${tenantId}, 'cobranca', 'Cobranca Automatica', 'n8n', 'active')
    ON CONFLICT (tenant_id, key) DO NOTHING
  `;

  await sql`
    INSERT INTO agent_access (tenant_id, agent_id, user_id, level)
    VALUES (${tenantId}, ${liberado!.id}, ${memberId}, 'view')
    ON CONFLICT DO NOTHING
  `;

  console.log(`Tenant "${TENANT_SLUG}" pronto.`);
  console.log(`  admin:  ${ADMIN_EMAIL} (ve os dois agentes)`);
  console.log(`  member: ${MEMBER_EMAIL} (ve apenas sdr-inbound)`);
  console.log(`  staff:  ${STAFF_EMAIL} (cross-tenant)`);
} finally {
  await sql.end();
}
