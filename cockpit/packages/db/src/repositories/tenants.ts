import type { Sql } from 'postgres';
import { isPayloadMode, type PayloadMode } from '@cockpit/core';

/**
 * Leitura de configuracao do tenant.
 *
 * `tenants.settings` e jsonb: o banco garante que e JSON, nunca que a chave existe nem
 * que o valor tem o tipo esperado. Quem le valida (ARCHITECTURE.md secao 8).
 *
 * O que cada modo de `payload_mode` significa:
 *
 * | modo     | bloco `payload` (object storage) | campos que viram coluna |
 * | -------- | -------------------------------- | ----------------------- |
 * | `none`   | nao persiste nada                | mascarados              |
 * | `masked` | persiste mascarado               | mascarados              |
 * | `full`   | persiste como veio               | crus                    |
 *
 * Os campos que viram coluna sao `error.message` (`runs.error_message`), `metadata` e
 * `business` (`runs.metadata`), `tags` (`runs.tags`) e o nome e o `metadata` de cada
 * passo (`spans.name` e `spans.metadata`). Nenhum deles vai para object storage, entao
 * `none` nao tem como deixar de persisti-los sem esvaziar a telemetria: ele os mascara,
 * igual ao `masked`. A semantica de campo a campo esta em
 * packages/core/src/masking/columns.ts.
 */

/**
 * Modo aplicado quando o tenant nao configurou nada ou configurou algo invalido.
 *
 * `masked` e o unico default defensavel dos tres. `full` faria dado pessoal cru
 * atravessar o sistema por omissao, que e o oposto do que a secao 8 pede. `none`
 * protegeria igual, mas esvaziaria o run detail de todo tenant que nunca abriu a tela
 * de configuracao, e perda silenciosa de dado e pior que dado mascarado. Mascarar e o
 * comportamento base descrito na spec; `none` e `full` sao as escolhas explicitas.
 */
export const DEFAULT_PAYLOAD_MODE: PayloadMode = 'masked';

/** Chave dentro de `tenants.settings`, com o nome que a spec usa. */
export const PAYLOAD_MODE_SETTING = 'payload_mode';

/**
 * Resolve o modo de payload do tenant.
 *
 * Tenant inexistente cai no default junto com o lixo: o ingest so chega aqui com um
 * tenant vindo da chave, entao ausencia significa corrida com exclusao, e nesse caso
 * mascarar e a resposta segura.
 */
export async function findTenantPayloadMode(sql: Sql, tenantId: string): Promise<PayloadMode> {
  const rows = await sql<{ payload_mode: string | null }[]>`
    SELECT settings->>${PAYLOAD_MODE_SETTING} AS payload_mode
    FROM tenants
    WHERE id = ${tenantId}
    LIMIT 1
  `;

  const raw = rows[0]?.payload_mode;

  return isPayloadMode(raw) ? raw : DEFAULT_PAYLOAD_MODE;
}
