import type { Sql, TransactionSql } from 'postgres';
import type { TenantContext } from '../context';

/**
 * Escrita no `audit_log`.
 *
 * Toda acao mutante grava, sem excecao (CLAUDE.md secao 4, regra 4). A tabela e
 * imutavel por trigger, entao nao ha update nem delete aqui de proposito.
 *
 * Nota sobre `before` e `after`: o objeto vai **cru** para a interpolacao, e nunca
 * `JSON.stringify` dele. O driver ja serializa o valor de acordo com o tipo da coluna,
 * entao serializar antes produzia dupla codificacao: a coluna e `jsonb`, mas o conteudo
 * virava uma **string** JSON dentro dela. `jsonb_typeof(after)` respondia `string` e
 * `after->>'slug'` respondia nulo, ou seja, o diff existia e nao era consultavel.
 */

export type AuditActorType = 'user' | 'startu' | 'system' | 'api_key';

/** Valor que cabe em `jsonb` sem perder informacao no caminho. */
export type AuditValue =
  string | number | boolean | null | AuditValue[] | { [key: string]: AuditValue };

/**
 * Diff gravado no log.
 *
 * O tipo e um objeto JSON, e nao `unknown`, por duas razoes praticas. A primeira e que
 * `before` e `after` sao colunas `jsonb` e precisam continuar consultaveis: uma
 * auditoria em que `after->>'slug'` devolve nulo nao serve para investigar nada. A
 * segunda e que `unknown` deixava passar valor que nao sobrevive a serializacao, como
 * `undefined` no meio do objeto, que sumiria em silencio.
 */
export type AuditDiff = { [key: string]: AuditValue };

export interface AuditEntry {
  readonly action: string;
  readonly targetType?: string | null;
  readonly targetId?: string | null;
  readonly before?: AuditDiff | null;
  readonly after?: AuditDiff | null;
  /** Sobrescreve o tenant alvo. Usado em acao cross-tenant da StartU. */
  readonly tenantId?: string | null;
  /**
   * Sobrescreve o ator. Null e o caso de acao automatica, sem pessoa por tras.
   *
   * Existe para o job diario do catalogo de precos, que muda dado global sem agir em
   * nome de ninguem. Sem isto ele teria de emprestar o id de alguem da StartU, e a
   * auditoria passaria a atribuir a uma pessoa uma mudanca que ela nao fez.
   */
  readonly actorId?: string | null;
  readonly actorType?: AuditActorType;
}

/**
 * Grava a entrada.
 *
 * **Sem `RETURNING`, e isso e a correcao de um defeito real.** Um INSERT com RETURNING
 * passa tambem pela policy de SELECT da tabela, e `audit_log_read` so libera leitura para
 * admin do tenant e para a StartU (migration 0002). Com o RETURNING, portanto, escrever
 * auditoria exigia poder **ler** auditoria, e qualquer acao registravel por um member ou
 * por um viewer falhava com "new row violates row-level security policy" no momento de
 * auditar, e nao no momento de agir.
 *
 * Ate aqui nada tinha disparado o defeito porque toda acao mutante existente era de
 * admin, de staff ou do papel de servico. O export de custos e a primeira acao registrada
 * que um member pode executar, e foi ela que revelou o problema.
 *
 * Acoplar o direito de escrever ao de ler e o erro de fundo: sao permissoes opostas. Sem
 * o RETURNING a confirmacao vem da contagem de linhas afetadas, que nao passa por policy
 * de leitura nenhuma, e nenhum chamador precisava do id.
 */
export async function writeAuditLog(
  tx: TransactionSql,
  context: TenantContext,
  entry: AuditEntry,
): Promise<void> {
  const actorType: AuditActorType = entry.actorType ?? (context.isStartuStaff ? 'startu' : 'user');
  const tenantId = entry.tenantId === undefined ? context.tenantId : entry.tenantId;
  const actorId = entry.actorId === undefined ? context.userId : entry.actorId;

  const result = await tx`
    INSERT INTO audit_log (tenant_id, actor_type, actor_id, action, target_type, target_id, before, after, ip)
    VALUES (
      ${tenantId},
      ${actorType},
      ${actorId},
      ${entry.action},
      ${entry.targetType ?? null},
      ${entry.targetId ?? null},
      ${entry.before === undefined || entry.before === null ? null : tx.json(entry.before)},
      ${entry.after === undefined || entry.after === null ? null : tx.json(entry.after)},
      ${context.ip ?? null}
    )
  `;

  // A policy de INSERT pode recusar a linha em silencio, sem lancar. Acao mutante que nao
  // deixa rastro e pior do que acao que falha, entao aqui ela falha (CLAUDE.md secao 4,
  // regra 4).
  if (result.count !== 1) {
    throw new Error('audit_log nao registrou a acao.');
  }
}

export interface SystemAuditEntry {
  readonly tenantId: string;
  readonly action: string;
  readonly targetType?: string | null;
  readonly targetId?: string | null;
  readonly before?: AuditDiff | null;
  readonly after?: AuditDiff | null;
}

/**
 * Escrita no `audit_log` por um ator que nao e usuario.
 *
 * A regra 4 do CLAUDE.md nao abre excecao para acao de maquina, e o worker faz acao
 * mutante de verdade: ele marca uma conexao como `error` e a tira do ar. `writeAuditLog`
 * nao serve para isso porque ele exige um `TenantContext`, e um job agendado nao tem
 * usuario nem IP. Fabricar um usuario falso seria pior do que assumir a ausencia: o
 * `actor_type` `system` ja existe no enum justamente para este caso, e `actor_id` e
 * `ip` nulos dizem a verdade sobre quem agiu.
 *
 * O `tenant_id` continua obrigatorio: a acao sempre tem dono, mesmo sem ator humano.
 *
 * O parametro e `Sql` e nao `TransactionSql` porque o chamador de sistema entra por
 * `withServiceRole`, que entrega a transacao ja aberta com o tipo mais largo. Quem chama
 * continua responsavel por estar dentro de uma transacao: a auditoria e o efeito que ela
 * descreve precisam subir ou cair juntos.
 */
export async function writeSystemAuditLog(
  tx: Sql,
  entry: SystemAuditEntry,
): Promise<{ id: string }> {
  const rows = await tx<{ id: string }[]>`
    INSERT INTO audit_log (tenant_id, actor_type, actor_id, action, target_type, target_id, before, after, ip)
    VALUES (
      ${entry.tenantId},
      'system',
      NULL,
      ${entry.action},
      ${entry.targetType ?? null},
      ${entry.targetId ?? null},
      ${entry.before === undefined || entry.before === null ? null : tx.json(entry.before)},
      ${entry.after === undefined || entry.after === null ? null : tx.json(entry.after)},
      NULL
    )
    RETURNING id
  `;

  const row = rows[0];

  if (row === undefined) {
    throw new Error('audit_log nao registrou a acao do sistema.');
  }

  return row;
}

export async function listAuditLog(
  tx: TransactionSql,
  context: TenantContext,
  options: { readonly limit?: number } = {},
): Promise<
  ReadonlyArray<{
    id: string;
    action: string;
    actor_type: AuditActorType;
    actor_id: string | null;
    target_type: string | null;
    target_id: string | null;
  }>
> {
  return tx`
    SELECT id, action, actor_type, actor_id, target_type, target_id
    FROM audit_log
    WHERE tenant_id = ${context.tenantId}
    ORDER BY at DESC
    LIMIT ${options.limit ?? 100}
  `;
}
