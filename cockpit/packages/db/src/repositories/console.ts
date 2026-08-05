import type { Money } from '@cockpit/core';
import type { Sql, TransactionSql } from 'postgres';
import { withUserSession, type TenantContext } from '../context';
import { writeAuditLog } from './audit';
import { NotStartuStaffError } from './impersonation';
import { inviteMember } from './memberships';

/**
 * Console StartU, area cross tenant (ARCHITECTURE.md secao 6, bloco Console StartU).
 *
 * Este e o unico repositorio do sistema cuja leitura atravessa tenants, e por isso ele e
 * o unico que **nao** recebe `TenantContext`. Recebe `ConsoleContext`, que carrega so o
 * ator, e o recorte por tenant deixa de existir de proposito. Tres camadas seguram isso:
 *
 * 1. a guarda da rota, que devolve 404 para quem nao e staff (a existencia do console
 *    nao e revelada, DESIGN_BRIEF.md secao 6)
 * 2. `withConsoleSession`, que confere `users.is_startu_staff` **no banco** antes de
 *    qualquer leitura. O contexto que chega da aplicacao nunca e a fonte da verdade
 * 3. a RLS, cujas politicas ja abrem excecao para `app.is_startu_staff()` desde as
 *    migrations 0002, 0004, 0007 e 0008. Nao ha caminho novo aqui: o console usa
 *    exatamente o mecanismo que o projeto ja tinha
 *
 * Nenhuma migration nova foi necessaria, e essa era a meta: o schema ja previa o
 * console, inclusive o indice parcial `runs_unpriced_idx`, criado no PR 5 justamente
 * para alimentar a fila de modelos sem preco.
 */

export interface ConsoleContext {
  readonly userId: string;
  /** IP do ator, exigido no `audit_log` (CLAUDE.md secao 4, regra 4). */
  readonly ip?: string | null;
}

/**
 * Confere no banco se o ator e staff da StartU.
 *
 * Le de `users` dentro da propria sessao do ator, que a policy `users_read` permite
 * porque a linha e dele. Nao existe caminho em que a aplicacao afirme o papel: quem
 * responde e o banco.
 */
export async function assertStartuStaff(tx: TransactionSql, userId: string): Promise<void> {
  const rows = await tx<{ is_startu_staff: boolean }[]>`
    SELECT is_startu_staff FROM users WHERE id = ${userId}
  `;

  if (rows[0]?.is_startu_staff !== true) {
    throw new NotStartuStaffError();
  }
}

/**
 * Abre uma sessao de console: identidade publicada na sessao do Postgres, papel
 * conferido, e so entao o trabalho roda.
 *
 * Nao ha `app.current_tenant_id` aqui, e e o ponto: a sessao do console nao escolhe
 * tenant, ela atravessa todos. Quem limita e a excecao de staff nas policies.
 */
export async function withConsoleSession<T>(
  sql: Sql,
  context: ConsoleContext,
  run: (tx: TransactionSql, context: ConsoleContext) => Promise<T>,
): Promise<T> {
  return withUserSession(sql, context.userId, async (tx) => {
    await assertStartuStaff(tx, context.userId);

    return run(tx, context);
  });
}

/**
 * Le `is_startu_staff` fora de qualquer transacao de console.
 *
 * Serve a guarda de rota, que precisa decidir entre renderizar e devolver 404 antes de
 * abrir sessao nenhuma.
 */
export async function findStartuStaffFlag(sql: Sql, userId: string): Promise<boolean> {
  return withUserSession(sql, userId, async (tx) => {
    const rows = await tx<{ is_startu_staff: boolean }[]>`
      SELECT is_startu_staff FROM users WHERE id = ${userId}
    `;

    return rows[0]?.is_startu_staff === true;
  });
}

/**
 * Contexto de auditoria de uma acao do console apontada para um tenant especifico.
 *
 * O criterio de aceite do PR e explicito: toda acao do console grava `audit_log` com o
 * tenant alvo, e nao com o tenant do ator, que nem existe nesta sessao.
 */
function auditContextFor(context: ConsoleContext, tenantId: string): TenantContext {
  return {
    tenantId,
    userId: context.userId,
    role: null,
    isStartuStaff: true,
    impersonating: false,
    ip: context.ip ?? null,
  };
}

/**
 * Marcador de acao sem tenant alvo.
 *
 * O catalogo de precos e global (migration 0008): nao existe tenant para apontar, e o
 * comentario de `audit_log` ja preve `tenant_id` nulo nesse caso. O valor vazio aqui
 * nunca chega ao banco, porque a entrada passa `tenantId: null` explicitamente e e ele
 * que vence em `writeAuditLog`.
 */
const SEM_TENANT_ALVO = '';

export interface ConsolePeriodInput {
  /** Inclusivo. */
  readonly from: Date;
  /** Exclusivo. */
  readonly to: Date;
  /**
   * Inicio do mes corrente em UTC.
   *
   * A spec pede "MRR de consumo" na lista de tenants, mas nada no schema permite
   * deriva-lo: nao existe contrato, preco de assinatura, markup nem faturamento em
   * lugar nenhum dos doze PRs. Projetar consumo de trinta dias como receita recorrente
   * seria exatamente o numero inventado que a regra 9 do CLAUDE.md proibe. O que existe
   * de verdade e o custo do mes corrente, e e ele que a lista mostra, com esse nome.
   */
  readonly monthFrom: Date;
  /**
   * Instante a partir do qual agente ativo sem execucao deixa de ser normal.
   *
   * Chega de fora para o teste nao depender do relogio.
   */
  readonly silenceBefore: Date;
}

export interface ConsoleTenantRow {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly status: string;
  readonly plan: string;
  readonly createdAt: Date;
  readonly maxAdmins: number;
  readonly retentionDays: number;
  /** Memberships com papel admin que nao foram revogadas. Zero e sinal de saude. */
  readonly admins: number;
  readonly activeMembers: number;
  readonly agents: number;
  /** Agentes ativos sem execucao desde `silenceBefore`. Incidente mais caro da spec. */
  readonly silentAgents: number;
  readonly lastSeenAt: Date | null;
  readonly runs: number;
  readonly runsError: number;
  readonly costUsd: Money | null;
  readonly costBrl: Money | null;
  readonly unpricedRuns: number;
  /** Custo do mes corrente, o numero que substitui o MRR de consumo. */
  readonly monthCostUsd: Money | null;
  readonly monthCostBrl: Money | null;
  readonly monthUnpricedRuns: number;
  readonly parsingErrors: number;
}

export interface ConsoleTenantTotals {
  readonly tenants: number;
  readonly runs: number;
  readonly runsError: number;
  readonly costUsd: Money | null;
  readonly costBrl: Money | null;
  readonly unpricedRuns: number;
  readonly monthCostUsd: Money | null;
  readonly monthCostBrl: Money | null;
}

export interface ConsoleTenantsView {
  readonly tenants: readonly ConsoleTenantRow[];
  readonly totals: ConsoleTenantTotals;
}

interface RawTenantRow {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly status: string;
  readonly plan: string;
  readonly created_at: Date;
  readonly max_admins: number;
  readonly retention_days: number;
}

interface RawMetricsRow {
  readonly tenant_id: string;
  readonly runs: string;
  readonly runs_error: string;
  readonly cost_usd: string | null;
  readonly cost_brl: string | null;
  readonly month_cost_usd: string | null;
  readonly month_cost_brl: string | null;
}

/**
 * Lista de tenants com saude, volume e custo (ARCHITECTURE.md secao 6).
 *
 * A leitura sai do rollup `agent_metrics_daily`, como o portal, e nao de `runs`: o
 * console consolida todos os clientes de uma vez, entao varrer telemetria bruta aqui
 * seria a consulta mais cara do sistema.
 *
 * O custo carrega junto a contagem de execucoes que ficaram de fora dele, pelo mesmo
 * motivo do portal: `sum` do Postgres ignora nulo, e um total parcial com cara de exato
 * e pior que nenhum total (DESIGN_BRIEF.md secao 9.1).
 */
export async function listConsoleTenants(
  tx: TransactionSql,
  _context: ConsoleContext,
  period: ConsolePeriodInput,
): Promise<ConsoleTenantsView> {
  const janelaInicio = period.monthFrom < period.from ? period.monthFrom : period.from;

  const [tenants, membros, agentes, metricas, semPreco, parsing] = await Promise.all([
    tx<RawTenantRow[]>`
      SELECT id, slug::text AS slug, name, status::text AS status, plan,
             created_at, max_admins, retention_days
      FROM tenants
      ORDER BY name
    `,
    tx<{ tenant_id: string; admins: string; active_members: string }[]>`
      SELECT
        tenant_id,
        count(*) FILTER (WHERE role = 'admin' AND status <> 'revoked')::text AS admins,
        count(*) FILTER (WHERE status = 'active')::text                      AS active_members
      FROM memberships
      GROUP BY tenant_id
    `,
    tx<{ tenant_id: string; agents: string; silent: string; last_seen_at: Date | null }[]>`
      SELECT
        tenant_id,
        count(*)::text AS agents,
        count(*) FILTER (
          WHERE status = 'active'
            AND (last_seen_at IS NULL OR last_seen_at < ${period.silenceBefore})
        )::text AS silent,
        max(last_seen_at) AS last_seen_at
      FROM agents
      WHERE status <> 'archived'
      GROUP BY tenant_id
    `,
    // Uma varredura so para as duas janelas. O FILTER separa periodo escolhido de mes
    // corrente sem repetir a leitura do rollup.
    tx<RawMetricsRow[]>`
      SELECT
        tenant_id,
        COALESCE(sum(runs)       FILTER (WHERE day >= (${period.from}::timestamptz AT TIME ZONE 'UTC')::date), 0)::text AS runs,
        COALESCE(sum(runs_error) FILTER (WHERE day >= (${period.from}::timestamptz AT TIME ZONE 'UTC')::date), 0)::text AS runs_error,
        sum(cost_usd) FILTER (WHERE day >= (${period.from}::timestamptz AT TIME ZONE 'UTC')::date)::text      AS cost_usd,
        sum(cost_brl) FILTER (WHERE day >= (${period.from}::timestamptz AT TIME ZONE 'UTC')::date)::text      AS cost_brl,
        sum(cost_usd) FILTER (WHERE day >= (${period.monthFrom}::timestamptz AT TIME ZONE 'UTC')::date)::text AS month_cost_usd,
        sum(cost_brl) FILTER (WHERE day >= (${period.monthFrom}::timestamptz AT TIME ZONE 'UTC')::date)::text AS month_cost_brl
      FROM agent_metrics_daily
      WHERE day >= (${janelaInicio}::timestamptz AT TIME ZONE 'UTC')::date
        AND day <  (${period.to}::timestamptz AT TIME ZONE 'UTC')::date
      GROUP BY tenant_id
    `,
    // Cai no indice parcial `runs_unpriced_idx`, criado no PR 5 para esta fila.
    tx<{ tenant_id: string; unpriced_runs: string; month_unpriced_runs: string }[]>`
      SELECT
        tenant_id,
        count(*) FILTER (WHERE started_at >= ${period.from})::text      AS unpriced_runs,
        count(*) FILTER (WHERE started_at >= ${period.monthFrom})::text AS month_unpriced_runs
      FROM runs
      WHERE pricing_source = 'unpriced'
        AND started_at >= ${janelaInicio}
        AND started_at <  ${period.to}
      GROUP BY tenant_id
    `,
    tx<{ tenant_id: string; total: string }[]>`
      SELECT tenant_id, count(*)::text AS total
      FROM events_raw
      WHERE error IS NOT NULL
        AND received_at >= ${janelaInicio}
        AND received_at <  ${period.to}
      GROUP BY tenant_id
    `,
  ]);

  const membrosPor = indexBy(membros, 'tenant_id');
  const agentesPor = indexBy(agentes, 'tenant_id');
  const metricasPor = indexBy(metricas, 'tenant_id');
  const semPrecoPor = indexBy(semPreco, 'tenant_id');
  const parsingPor = indexBy(parsing, 'tenant_id');

  const linhas: ConsoleTenantRow[] = tenants.map((tenant) => {
    const metrica = metricasPor.get(tenant.id);
    const agente = agentesPor.get(tenant.id);
    const membro = membrosPor.get(tenant.id);
    const naoPrecificado = semPrecoPor.get(tenant.id);

    return {
      id: tenant.id,
      slug: tenant.slug,
      name: tenant.name,
      status: tenant.status,
      plan: tenant.plan,
      createdAt: tenant.created_at,
      maxAdmins: tenant.max_admins,
      retentionDays: tenant.retention_days,
      admins: Number(membro?.admins ?? '0'),
      activeMembers: Number(membro?.active_members ?? '0'),
      agents: Number(agente?.agents ?? '0'),
      silentAgents: Number(agente?.silent ?? '0'),
      lastSeenAt: agente?.last_seen_at ?? null,
      runs: Number(metrica?.runs ?? '0'),
      runsError: Number(metrica?.runs_error ?? '0'),
      costUsd: metrica?.cost_usd ?? null,
      costBrl: metrica?.cost_brl ?? null,
      unpricedRuns: Number(naoPrecificado?.unpriced_runs ?? '0'),
      monthCostUsd: metrica?.month_cost_usd ?? null,
      monthCostBrl: metrica?.month_cost_brl ?? null,
      monthUnpricedRuns: Number(naoPrecificado?.month_unpriced_runs ?? '0'),
      parsingErrors: Number(parsingPor.get(tenant.id)?.total ?? '0'),
    };
  });

  return {
    tenants: linhas,
    totals: {
      tenants: linhas.length,
      runs: linhas.reduce((total, linha) => total + linha.runs, 0),
      runsError: linhas.reduce((total, linha) => total + linha.runsError, 0),
      costUsd: sumMoney(linhas.map((linha) => linha.costUsd)),
      costBrl: sumMoney(linhas.map((linha) => linha.costBrl)),
      unpricedRuns: linhas.reduce((total, linha) => total + linha.unpricedRuns, 0),
      monthCostUsd: sumMoney(linhas.map((linha) => linha.monthCostUsd)),
      monthCostBrl: sumMoney(linhas.map((linha) => linha.monthCostBrl)),
    },
  };
}

function indexBy<T extends { readonly tenant_id: string }>(
  rows: readonly T[],
  field: 'tenant_id',
): ReadonlyMap<string, T> {
  return new Map(rows.map((row) => [row[field], row]));
}

const MONEY_SCALE = 6;

/**
 * Soma preservando a diferenca entre nulo e zero.
 *
 * Nenhuma linha com valor devolve null, que e "nada precificado". A soma corre em
 * inteiro de micro unidades, na mesma escala de `numeric(14,6)`: somar como numero
 * perderia precisao.
 */
function sumMoney(values: readonly (Money | null)[]): Money | null {
  const presentes = values.filter((value): value is Money => value !== null);

  if (presentes.length === 0) {
    return null;
  }

  const micros = presentes.reduce((total, value) => total + toMicros(value), 0n);
  const negativo = micros < 0n;
  const abs = negativo ? -micros : micros;
  const divisor = 10n ** BigInt(MONEY_SCALE);

  return `${negativo ? '-' : ''}${(abs / divisor).toString()}.${(abs % divisor).toString().padStart(MONEY_SCALE, '0')}`;
}

function toMicros(value: string): bigint {
  const negativo = value.startsWith('-');
  const semSinal = negativo ? value.slice(1) : value;
  const [inteiro = '0', fracao = ''] = semSinal.split('.');
  const preenchida = fracao.padEnd(MONEY_SCALE, '0').slice(0, MONEY_SCALE);
  const micros =
    BigInt(inteiro) * 10n ** BigInt(MONEY_SCALE) + BigInt(preenchida === '' ? '0' : preenchida);

  return negativo ? -micros : micros;
}

export interface ProvisionTenantInput {
  readonly slug: string;
  readonly name: string;
  readonly cnpj?: string | null;
  readonly plan?: string;
  readonly maxAdmins?: number;
  readonly retentionDays?: number;
  /** E-mail do primeiro admin. Opcional: o tenant pode nascer e receber o convite depois. */
  readonly adminEmail?: string | null;
}

/**
 * Resultado do convite ao primeiro admin.
 *
 * `account_missing` nao e falha do console, e o limite honesto do modelo de identidade:
 * conta nasce no Supabase Auth, que espelha em `users` pela migration 0010. Criar aqui
 * uma linha em `users` com uuid proprio produziria, no dia em que a pessoa entrasse, um
 * conflito de e-mail com um id diferente, que e exatamente o caso que a 0010 avisa que
 * precisa de reconciliacao manual porque quebraria as chaves estrangeiras. Entao o
 * console diz o que falta em vez de fabricar o vinculo.
 */
export type FirstAdminOutcome =
  | { readonly status: 'invited'; readonly membershipId: string; readonly userId: string }
  | { readonly status: 'already_member'; readonly membershipId: string; readonly userId: string }
  | { readonly status: 'account_missing'; readonly email: string };

export interface ProvisionedTenant {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly firstAdmin: FirstAdminOutcome | null;
}

/**
 * Provisiona um tenant e, quando ha e-mail, convida o primeiro admin.
 *
 * O `audit_log` sai com o tenant recem criado como alvo, e nao com nulo: o criterio de
 * aceite do PR pede o tenant alvo em toda acao do console, e nesse instante ele ja
 * existe dentro da mesma transacao.
 */
export async function provisionTenant(
  tx: TransactionSql,
  context: ConsoleContext,
  input: ProvisionTenantInput,
): Promise<ProvisionedTenant> {
  const rows = await tx<{ id: string; slug: string; name: string }[]>`
    INSERT INTO tenants (slug, name, cnpj, plan, max_admins, retention_days)
    VALUES (
      ${input.slug},
      ${input.name},
      ${input.cnpj ?? null},
      ${input.plan ?? 'consulting'},
      ${input.maxAdmins ?? 1},
      ${input.retentionDays ?? 90}
    )
    RETURNING id, slug::text AS slug, name
  `;

  const tenant = rows[0];

  if (tenant === undefined) {
    throw new Error('Provisionamento nao criou tenant.');
  }

  await writeAuditLog(tx, auditContextFor(context, tenant.id), {
    action: 'tenant.provisioned',
    targetType: 'tenant',
    targetId: tenant.id,
    actorType: 'startu',
    after: {
      slug: tenant.slug,
      name: tenant.name,
      plan: input.plan ?? 'consulting',
      maxAdmins: input.maxAdmins ?? 1,
      retentionDays: input.retentionDays ?? 90,
    },
  });

  const email = input.adminEmail?.trim() ?? '';

  const firstAdmin =
    email === '' ? null : await inviteFirstAdmin(tx, context, { tenantId: tenant.id, email });

  return { id: tenant.id, slug: tenant.slug, name: tenant.name, firstAdmin };
}

/**
 * Convida o primeiro admin de um tenant.
 *
 * Reaproveita `inviteMember`, que ja trata o limite de `max_admins` imposto por trigger
 * e ja grava a auditoria. O que muda aqui e so a origem do contexto: o tenant alvo vem
 * do argumento, porque a sessao do console nao tem tenant nenhum.
 */
export async function inviteFirstAdmin(
  tx: TransactionSql,
  context: ConsoleContext,
  input: { readonly tenantId: string; readonly email: string },
): Promise<FirstAdminOutcome> {
  const usuarios = await tx<{ id: string }[]>`
    SELECT id FROM users WHERE email = ${input.email}
  `;

  const usuario = usuarios[0];

  if (usuario === undefined) {
    return { status: 'account_missing', email: input.email };
  }

  const existentes = await tx<{ id: string }[]>`
    SELECT id FROM memberships
    WHERE tenant_id = ${input.tenantId} AND user_id = ${usuario.id} AND status <> 'revoked'
  `;

  const existente = existentes[0];

  if (existente !== undefined) {
    return { status: 'already_member', membershipId: existente.id, userId: usuario.id };
  }

  const membership = await inviteMember(tx, auditContextFor(context, input.tenantId), {
    userId: usuario.id,
    role: 'admin',
  });

  return { status: 'invited', membershipId: membership.id, userId: usuario.id };
}

export interface ModelPriceRow {
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly inputPer1m: Money;
  readonly outputPer1m: Money;
  readonly cachedInputPer1m: Money | null;
  readonly currency: string;
}

interface RawModelPriceRow {
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  readonly effective_from: string;
  readonly effective_to: string | null;
  readonly input_per_1m: string;
  readonly output_per_1m: string;
  readonly cached_input_per_1m: string | null;
  readonly currency: string;
}

export async function listModelPricing(
  tx: TransactionSql,
  _context: ConsoleContext,
  filter: { readonly provider?: string | null; readonly model?: string | null } = {},
): Promise<readonly ModelPriceRow[]> {
  const provider = filter.provider?.trim() ?? '';
  const model = filter.model?.trim() ?? '';

  const rows = await tx<RawModelPriceRow[]>`
    SELECT
      id,
      provider::text AS provider,
      model::text    AS model,
      effective_from::text AS effective_from,
      effective_to::text   AS effective_to,
      input_per_1m::text        AS input_per_1m,
      output_per_1m::text       AS output_per_1m,
      cached_input_per_1m::text AS cached_input_per_1m,
      currency::text AS currency
    FROM model_pricing
    WHERE true
      ${provider === '' ? tx`` : tx`AND provider = ${provider}`}
      ${model === '' ? tx`` : tx`AND model = ${model}`}
    ORDER BY provider, model, effective_from DESC
  `;

  return rows.map((row) => ({
    id: row.id,
    provider: row.provider,
    model: row.model,
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to,
    inputPer1m: row.input_per_1m,
    outputPer1m: row.output_per_1m,
    cachedInputPer1m: row.cached_input_per_1m,
    currency: row.currency,
  }));
}

export interface CreateModelPriceInput {
  readonly provider: string;
  readonly model: string;
  /** Data ISO `YYYY-MM-DD` em UTC. Inclusiva. */
  readonly effectiveFrom: string;
  readonly inputPer1m: Money;
  readonly outputPer1m: Money;
  readonly cachedInputPer1m?: Money | null;
  readonly currency?: string;
}

/**
 * Cadastra uma vigencia nova no catalogo de precos.
 *
 * Duas garantias, e as duas existem para que corrigir preco hoje nao mexa no custo de
 * ontem (CLAUDE.md secao 4, regra 8):
 *
 * 1. **nenhuma tarifa existente e alterada.** O console so insere. A unica coluna que
 *    ele toca numa linha antiga e `effective_to`, para fechar a vigencia aberta na data
 *    em que a nova comeca. Sem isso ficariam duas vigencias abertas para o mesmo modelo,
 *    e o resolvedor teria de desempatar por conta propria
 * 2. **`runs` nunca e tocado.** Custo, cambio e data da cotacao ja estao congelados em
 *    cada execucao desde o PR 5. Preco novo vale para o que for precificado daqui para
 *    frente
 */
export async function createModelPrice(
  tx: TransactionSql,
  context: ConsoleContext,
  input: CreateModelPriceInput,
): Promise<ModelPriceRow> {
  const anteriores = await tx<{ id: string; effective_from: string }[]>`
    SELECT id, effective_from::text AS effective_from
    FROM model_pricing
    WHERE provider = ${input.provider}
      AND model = ${input.model}
      AND effective_to IS NULL
      AND effective_from < ${input.effectiveFrom}::date
  `;

  for (const anterior of anteriores) {
    await tx`
      UPDATE model_pricing
      SET effective_to = ${input.effectiveFrom}::date
      WHERE id = ${anterior.id}
    `;

    // Catalogo de precos e global: nao ha tenant alvo, e por isso `tenant_id` fica nulo
    // aqui, que e o unico caso previsto no comentario de `audit_log`.
    await writeAuditLog(tx, auditContextFor(context, SEM_TENANT_ALVO), {
      action: 'model_pricing.period_closed',
      targetType: 'model_pricing',
      targetId: anterior.id,
      tenantId: null,
      actorType: 'startu',
      before: { effectiveFrom: anterior.effective_from, effectiveTo: null },
      after: { effectiveFrom: anterior.effective_from, effectiveTo: input.effectiveFrom },
    });
  }

  const rows = await tx<RawModelPriceRow[]>`
    INSERT INTO model_pricing (
      provider, model, effective_from, input_per_1m, output_per_1m, cached_input_per_1m, currency
    )
    VALUES (
      ${input.provider},
      ${input.model},
      ${input.effectiveFrom}::date,
      ${input.inputPer1m},
      ${input.outputPer1m},
      ${input.cachedInputPer1m ?? null},
      ${input.currency ?? 'USD'}
    )
    RETURNING
      id,
      provider::text AS provider,
      model::text    AS model,
      effective_from::text AS effective_from,
      effective_to::text   AS effective_to,
      input_per_1m::text        AS input_per_1m,
      output_per_1m::text       AS output_per_1m,
      cached_input_per_1m::text AS cached_input_per_1m,
      currency::text AS currency
  `;

  const criado = rows[0];

  if (criado === undefined) {
    // A policy `model_pricing_staff_write` recusa a linha em silencio quando o ator nao
    // e staff: o INSERT nao lanca, so nao devolve nada.
    throw new NotStartuStaffError();
  }

  await writeAuditLog(tx, auditContextFor(context, SEM_TENANT_ALVO), {
    action: 'model_pricing.created',
    targetType: 'model_pricing',
    targetId: criado.id,
    tenantId: null,
    actorType: 'startu',
    after: {
      provider: criado.provider,
      model: criado.model,
      effectiveFrom: criado.effective_from,
      inputPer1m: criado.input_per_1m,
      outputPer1m: criado.output_per_1m,
      cachedInputPer1m: criado.cached_input_per_1m,
      currency: criado.currency,
    },
  });

  return {
    id: criado.id,
    provider: criado.provider,
    model: criado.model,
    effectiveFrom: criado.effective_from,
    effectiveTo: criado.effective_to,
    inputPer1m: criado.input_per_1m,
    outputPer1m: criado.output_per_1m,
    cachedInputPer1m: criado.cached_input_per_1m,
    currency: criado.currency,
  };
}

export interface UnpricedModelRow {
  readonly provider: string | null;
  readonly model: string | null;
  readonly spans: number;
  /** Execucoes distintas em que este modelo apareceu sem preco. */
  readonly runs: number;
  /** Quantos clientes diferentes estao sendo afetados. */
  readonly tenants: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly lastSeenAt: Date;
}

export interface UnpricedQueue {
  readonly models: readonly UnpricedModelRow[];
  /**
   * Execucoes sem preco que nao trazem nenhum passo de modelo.
   *
   * Nao cabem no agrupamento por provider e modelo, e some-las na fila esconderia
   * trabalho pendente. Vem separado para a tela dizer o numero em vez de omiti-lo.
   */
  readonly runsWithoutModel: number;
}

/**
 * Fila de modelos sem preco (ARCHITECTURE.md secao 6).
 *
 * A fila sai dos passos de LLM sem custo dentro de execucoes marcadas `unpriced`, que e
 * o par exato do que falta no catalogo: provider mais modelo. Agrupar por execucao nao
 * serviria, porque a linha que o staff precisa cadastrar e o modelo.
 */
export async function listUnpricedModels(
  tx: TransactionSql,
  _context: ConsoleContext,
  period: ConsolePeriodInput,
  options: { readonly limit?: number } = {},
): Promise<UnpricedQueue> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);

  const [models, semModelo] = await Promise.all([
    tx<
      {
        provider: string | null;
        model: string | null;
        spans: string;
        runs: string;
        tenants: string;
        tokens_in: string;
        tokens_out: string;
        last_seen_at: Date;
      }[]
    >`
      SELECT
        s.provider,
        s.model,
        count(*)::text                    AS spans,
        count(DISTINCT s.run_id)::text    AS runs,
        count(DISTINCT s.tenant_id)::text AS tenants,
        COALESCE(sum(s.tokens_in), 0)::text  AS tokens_in,
        COALESCE(sum(s.tokens_out), 0)::text AS tokens_out,
        max(s.started_at)                 AS last_seen_at
      FROM spans s
      JOIN runs r
        ON r.id = s.run_id
       AND r.tenant_id = s.tenant_id
       AND r.started_at >= ${period.from}
       AND r.started_at <  ${period.to}
      WHERE s.type = 'llm'
        AND s.cost_usd IS NULL
        AND r.pricing_source = 'unpriced'
        AND s.started_at >= ${period.from}
        AND s.started_at <  ${period.to}
      GROUP BY s.provider, s.model
      ORDER BY count(*) DESC
      LIMIT ${limit}
    `,
    tx<{ total: string }[]>`
      SELECT count(*)::text AS total
      FROM runs r
      WHERE r.pricing_source = 'unpriced'
        AND r.started_at >= ${period.from}
        AND r.started_at <  ${period.to}
        AND NOT EXISTS (
          SELECT 1 FROM spans s
          WHERE s.tenant_id = r.tenant_id
            AND s.run_id = r.id
            AND s.type = 'llm'
            AND s.started_at >= ${period.from}
            AND s.started_at <  ${period.to}
        )
    `,
  ]);

  return {
    models: models.map((row) => ({
      provider: row.provider,
      model: row.model,
      spans: Number(row.spans),
      runs: Number(row.runs),
      tenants: Number(row.tenants),
      tokensIn: Number(row.tokens_in),
      tokensOut: Number(row.tokens_out),
      lastSeenAt: row.last_seen_at,
    })),
    runsWithoutModel: Number(semModelo[0]?.total ?? '0'),
  };
}

export interface ParsingErrorRow {
  readonly id: string;
  readonly tenantId: string;
  readonly tenantName: string;
  readonly connectionId: string;
  readonly connectionName: string | null;
  readonly externalEventId: string;
  readonly eventType: string;
  readonly agentKey: string | null;
  readonly receivedAt: Date;
  /** Motivo registrado pelo worker, ja truncado na origem. */
  readonly error: string;
  /**
   * Ponteiro para o payload em object storage, nunca o payload.
   *
   * Nenhum conteudo bruto passa por aqui (CLAUDE.md secao 4, regra 3). O console mostra
   * a referencia para que o suporte saiba que existe algo a buscar, e a busca em si e
   * outro caminho, com a autorizacao que ela exige.
   */
  readonly payloadRef: string | null;
  readonly signatureOk: boolean;
}

/**
 * Fila de eventos com erro de parsing (ARCHITECTURE.md secao 6).
 *
 * `events_raw.error` recebe `nome: mensagem` truncado pelo worker
 * (apps/worker/src/pipeline/failure.ts), e nunca a stack nem o objeto cru. O `SELECT`
 * abaixo escolhe coluna a coluna de proposito: um `SELECT *` traria payload no dia em
 * que alguem adicionasse a coluna.
 */
export async function listParsingErrors(
  tx: TransactionSql,
  _context: ConsoleContext,
  period: ConsolePeriodInput,
  options: { readonly limit?: number } = {},
): Promise<readonly ParsingErrorRow[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);

  const rows = await tx<
    {
      id: string;
      tenant_id: string;
      tenant_name: string;
      connection_id: string;
      connection_name: string | null;
      external_event_id: string;
      event_type: string;
      agent_key: string | null;
      received_at: Date;
      error: string;
      payload_ref: string | null;
      signature_ok: boolean;
    }[]
  >`
    SELECT
      e.id, e.tenant_id, t.name AS tenant_name,
      e.connection_id, c.name AS connection_name,
      e.external_event_id, e.event_type, e.agent_key,
      e.received_at, e.error, e.payload_ref, e.signature_ok
    FROM events_raw e
    JOIN tenants t ON t.id = e.tenant_id
    LEFT JOIN connections c ON c.id = e.connection_id
    WHERE e.error IS NOT NULL
      AND e.received_at >= ${period.from}
      AND e.received_at <  ${period.to}
    ORDER BY e.received_at DESC
    LIMIT ${limit}
  `;

  return rows.map((row) => ({
    id: row.id,
    tenantId: row.tenant_id,
    tenantName: row.tenant_name,
    connectionId: row.connection_id,
    connectionName: row.connection_name,
    externalEventId: row.external_event_id,
    eventType: row.event_type,
    agentKey: row.agent_key,
    receivedAt: row.received_at,
    error: row.error,
    payloadRef: row.payload_ref,
    signatureOk: row.signature_ok,
  }));
}

/** Nome do tenant, para o banner de impersonation nao mostrar um uuid a um humano. */
export async function findTenantName(
  sql: Sql,
  userId: string,
  tenantId: string,
): Promise<string | null> {
  return withUserSession(sql, userId, async (tx) => {
    const rows = await tx<{ name: string }[]>`SELECT name FROM tenants WHERE id = ${tenantId}`;

    return rows[0]?.name ?? null;
  });
}
