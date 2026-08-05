import type { Money } from '@cockpit/core';
import type { TransactionSql } from 'postgres';
import type { TenantContext } from '../context';
import { writeAuditLog } from './audit';
import { NotStartuStaffError } from './impersonation';

/**
 * Escrita no catalogo global de precos de modelo (ARCHITECTURE.md secao 3.2).
 *
 * Este e o **unico** lugar do sistema que grava em `model_pricing`. O console do staff
 * (packages/db/src/repositories/console.ts) e o job diario de sincronismo
 * (apps/worker/src/jobs/model-pricing-sync.ts) entram os dois por aqui, em vez de cada
 * um reimplementar a semantica de vigencia. Duas mudancas de preco pelo mesmo caminho
 * significam que a regra 8 do CLAUDE.md tem um lugar so para valer ou falhar.
 *
 * A semantica e sempre a mesma, e as tres garantias abaixo sao o motivo de o modulo
 * existir:
 *
 * 1. **Nenhuma tarifa ja gravada e alterada.** A unica coluna que uma linha antiga
 *    recebe e `effective_to`, fechando a vigencia aberta na data em que a nova comeca
 * 2. **`runs` nunca e tocado.** Custo, cambio e data da cotacao ja estao congelados em
 *    cada execucao desde o PR 5. Preco novo vale para o que for precificado daqui para
 *    frente, e o custo de um run de ontem continua sendo o de ontem
 * 3. **Toda mudanca grava `audit_log`.** Catalogo de precos e global, entao a entrada
 *    nasce com `tenant_id` nulo, que e o caso previsto no comentario de `audit_log`
 */

/**
 * Quem esta mudando o preco.
 *
 * O console age em nome de uma pessoa de staff, e o job diario nao age em nome de
 * ninguem. Colapsar os dois num `userId` obrigatorio obrigaria o job a inventar um
 * usuario, e a auditoria passaria a atribuir a uma pessoa uma mudanca que ela nao fez.
 */
export type ModelPriceActor =
  | { readonly kind: 'staff'; readonly userId: string; readonly ip?: string | null }
  | { readonly kind: 'system' };

/** Origem da mudanca, gravada no diff para o log dizer de onde o preco veio. */
export type ModelPriceOrigin = 'console' | 'sync';

export interface ModelPriceVersionInput {
  readonly provider: string;
  readonly model: string;
  /** Data ISO `YYYY-MM-DD` em UTC. Inclusiva. */
  readonly effectiveFrom: string;
  readonly inputPer1m: Money;
  readonly outputPer1m: Money;
  readonly cachedInputPer1m?: Money | null;
  readonly currency?: string;
  readonly origin?: ModelPriceOrigin;
}

export interface ModelPriceVersionRow {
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

/**
 * Marcador de acao sem tenant alvo.
 *
 * O valor nunca chega ao banco: `writeAuditLog` recebe `tenantId: null` explicito, e e
 * ele que vence sobre o campo do contexto.
 */
const SEM_TENANT_ALVO = '';

function auditContextFor(actor: ModelPriceActor): TenantContext {
  return {
    tenantId: SEM_TENANT_ALVO,
    // `actorId` da entrada de auditoria cuida do caso do sistema, entao este campo so e
    // lido quando o ator e uma pessoa.
    userId: actor.kind === 'staff' ? actor.userId : SEM_TENANT_ALVO,
    role: null,
    isStartuStaff: actor.kind === 'staff',
    impersonating: false,
    ip: actor.kind === 'staff' ? (actor.ip ?? null) : null,
  };
}

function mapRow(row: RawModelPriceRow): ModelPriceVersionRow {
  return {
    id: row.id,
    provider: row.provider,
    model: row.model,
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to,
    inputPer1m: row.input_per_1m,
    outputPer1m: row.output_per_1m,
    cachedInputPer1m: row.cached_input_per_1m,
    currency: row.currency,
  };
}

/**
 * Vigencia aberta de um modelo, se houver.
 *
 * Vigencia aberta e a que tem `effective_to` nulo. Mais de uma aberta para o mesmo par
 * nao deveria existir; se existir, a mais recente vence, que e a mesma regra de
 * desempate de `resolveModelPricing` em packages/core.
 */
export async function findOpenModelPrice(
  tx: TransactionSql,
  provider: string,
  model: string,
): Promise<ModelPriceVersionRow | null> {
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
    WHERE provider = ${provider}
      AND model = ${model}
      AND effective_to IS NULL
    ORDER BY effective_from DESC
    LIMIT 1
  `;

  const row = rows[0];

  return row === undefined ? null : mapRow(row);
}

/**
 * Grava uma vigencia nova, fechando a que estiver aberta antes dela.
 *
 * Operacao de baixo nivel: quem chama ja decidiu que o preco mudou. Ela nao compara
 * tarifa nenhuma de proposito, porque o console precisa poder recadastrar um preco igual
 * numa data futura, e um curto-circuito por igualdade tiraria essa possibilidade.
 *
 * Violacao de unicidade sobe crua. O indice
 * `model_pricing_provider_model_from_key` e a defesa real contra duas vigencias no mesmo
 * dia, e conferir antes com um SELECT deixaria janela de corrida.
 */
export async function writeModelPriceVersion(
  tx: TransactionSql,
  actor: ModelPriceActor,
  input: ModelPriceVersionInput,
): Promise<{ readonly price: ModelPriceVersionRow; readonly closed: readonly string[] }> {
  const context = auditContextFor(actor);
  const actorId = actor.kind === 'staff' ? actor.userId : null;
  const actorType = actor.kind === 'staff' ? 'startu' : 'system';
  const origin: ModelPriceOrigin = input.origin ?? 'console';

  const anteriores = await tx<{ id: string; effective_from: string }[]>`
    SELECT id, effective_from::text AS effective_from
    FROM model_pricing
    WHERE provider = ${input.provider}
      AND model = ${input.model}
      AND effective_to IS NULL
      AND effective_from < ${input.effectiveFrom}::date
  `;

  const closed: string[] = [];

  for (const anterior of anteriores) {
    await tx`
      UPDATE model_pricing
      SET effective_to = ${input.effectiveFrom}::date
      WHERE id = ${anterior.id}
    `;

    closed.push(anterior.id);

    await writeAuditLog(tx, context, {
      action: 'model_pricing.period_closed',
      targetType: 'model_pricing',
      targetId: anterior.id,
      tenantId: null,
      actorId,
      actorType,
      before: { effectiveFrom: anterior.effective_from, effectiveTo: null },
      after: { effectiveFrom: anterior.effective_from, effectiveTo: input.effectiveFrom, origin },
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
    // tem direito de escrever: o INSERT nao lanca, so nao devolve nada.
    throw new NotStartuStaffError();
  }

  await writeAuditLog(tx, context, {
    action: 'model_pricing.created',
    targetType: 'model_pricing',
    targetId: criado.id,
    tenantId: null,
    actorId,
    actorType,
    after: {
      provider: criado.provider,
      model: criado.model,
      effectiveFrom: criado.effective_from,
      inputPer1m: criado.input_per_1m,
      outputPer1m: criado.output_per_1m,
      cachedInputPer1m: criado.cached_input_per_1m,
      currency: criado.currency,
      origin,
    },
  });

  return { price: mapRow(criado), closed };
}

/**
 * Desfecho de uma tentativa de sincronizar um preco vindo de fonte externa.
 *
 * Os quatro casos existem separados porque o job precisa contar cada um. Um resumo que
 * dissesse apenas "sincronizado" esconderia justamente o caso que pede intervencao
 * humana, que e o conflito.
 */
export type ModelPriceSyncOutcome =
  /** Vigencia nova gravada, com a anterior fechada quando havia. */
  | {
      readonly status: 'created';
      readonly price: ModelPriceVersionRow;
      readonly closed: readonly string[];
    }
  /** A vigencia aberta ja tem exatamente estas tarifas. Nada foi escrito. */
  | { readonly status: 'unchanged'; readonly price: ModelPriceVersionRow }
  /**
   * Ja existe vigencia aberta comecando na mesma data, com tarifa diferente.
   *
   * Sobrescrever seria alterar uma vigencia ja publicada, que e exatamente o que este
   * modulo nao faz. O job devolve o conflito para um humano decidir no console.
   */
  | { readonly status: 'conflict'; readonly price: ModelPriceVersionRow };

/**
 * Aplica um preco vindo da fonte externa, gravando so quando ele realmente mudou.
 *
 * A comparacao e por string decimal exata, e nao por numero: as tarifas chegam
 * normalizadas na escala de `numeric(14,6)` dos dois lados, entao igualdade textual e
 * igualdade de valor, sem ponto flutuante no meio (CLAUDE.md secao 7).
 */
export async function syncModelPrice(
  tx: TransactionSql,
  actor: ModelPriceActor,
  input: ModelPriceVersionInput,
): Promise<ModelPriceSyncOutcome> {
  const atual = await findOpenModelPrice(tx, input.provider, input.model);

  if (atual !== null) {
    if (mesmasTarifas(atual, input)) {
      return { status: 'unchanged', price: atual };
    }

    if (atual.effectiveFrom >= input.effectiveFrom) {
      return { status: 'conflict', price: atual };
    }
  }

  const { price, closed } = await writeModelPriceVersion(tx, actor, {
    ...input,
    origin: input.origin ?? 'sync',
  });

  return { status: 'created', price, closed };
}

function mesmasTarifas(atual: ModelPriceVersionRow, input: ModelPriceVersionInput): boolean {
  return (
    atual.inputPer1m === input.inputPer1m &&
    atual.outputPer1m === input.outputPer1m &&
    atual.cachedInputPer1m === (input.cachedInputPer1m ?? null) &&
    atual.currency.toUpperCase() === (input.currency ?? 'USD').toUpperCase()
  );
}
