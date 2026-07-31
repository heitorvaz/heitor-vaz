/**
 * Falhas do pipeline.
 *
 * A unica distincao que importa aqui e entre falha que melhora com retentativa e falha
 * que nao melhora. Banco fora do ar, Redis instavel e timeout de storage sao a primeira
 * familia: o job volta para a fila com backoff. Job com formato inesperado, relogio da
 * origem adiantado e evento que nao existe em `events_raw` sao a segunda: tentar cinco
 * vezes so atrasa o registro do erro, porque nada no ambiente vai mudar.
 *
 * Nos dois casos o evento termina com `events_raw.error` preenchido. Nenhuma falha vira
 * descarte silencioso (PARTITIONING.md secao 8, item 3).
 */

/** Base de tudo que nao adianta reprocessar. */
export class PipelineFatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PipelineFatalError';
  }
}

/** Job que nao tem a forma que o ingest publica. */
export class InvalidJobError extends PipelineFatalError {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidJobError';
  }
}

/**
 * `started_at` longe demais no futuro.
 *
 * Recusar e a regra 4 da secao 8 do PARTITIONING.md. Ajustar a data para caber na
 * particao seria inventar dado, que e o que a regra 9 do CLAUDE.md proibe.
 */
export class ClockSkewError extends PipelineFatalError {
  readonly startedAt: Date;

  constructor(message: string, startedAt: Date) {
    super(message);
    this.name = 'ClockSkewError';
    this.startedAt = startedAt;
  }
}

/** `events_raw` nao tem a linha do job, ou ela e de outro tenant. */
export class UnknownEventError extends PipelineFatalError {
  constructor(message: string) {
    super(message);
    this.name = 'UnknownEventError';
  }
}

/** O agente do evento nao pode ser resolvido nem criado. */
export class UnknownAgentError extends PipelineFatalError {
  constructor(message: string) {
    super(message);
    this.name = 'UnknownAgentError';
  }
}
