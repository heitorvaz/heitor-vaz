import { maskEventColumns } from './columns';
import { applyPayloadMode, type PayloadMode } from './mask';

/**
 * Aplica o modo de payload do tenant ao evento canonico inteiro, antes da fila.
 *
 * Sao dois tratamentos diferentes, porque os campos tem destinos diferentes:
 *
 * 1. o bloco `payload` vai para object storage, e o modo decide entre nao persistir
 *    (`none`), persistir mascarado (`masked`) ou persistir como veio (`full`)
 * 2. `error.message`, `metadata`, `business`, `tags` e o nome e o `metadata` de cada
 *    passo viram coluna do Postgres no worker. Eles nao tem como deixar de existir sem
 *    esvaziar a telemetria, entao `none` e `masked` os mascaram e `full` os mantem crus
 *    (ver `maskEventColumns`)
 *
 * O que continua intocado em qualquer modo: `event_id`, `type`, `ts`, `agent`, `run` e
 * `usage`. E telemetria estrutural que o worker precisa exata para precificar e
 * persistir, e nenhum desses campos carrega texto de conversa.
 *
 * **Por que isto mora no dominio e nao no ingest.** A regra vale para toda porta de
 * entrada, e nao so para a porta 1. O connector de pull do n8n monta o evento dentro do
 * worker e publica na mesma fila (ARCHITECTURE.md secao 3, porta 2), entao ele precisa
 * exatamente da mesma decisao: se o mascaramento morasse so no ingest, o dado pessoal
 * cru de uma execucao puxada da instancia do cliente ficaria em transito no Redis.
 */
export function applyModeToEvent(event: unknown, mode: PayloadMode): unknown {
  // `full` e passagem direta, sem nem copiar: o tenant pediu o evento como veio.
  if (mode === 'full') {
    return event;
  }

  if (typeof event !== 'object' || event === null || Array.isArray(event)) {
    return event;
  }

  const record = maskEventColumns(event as Record<string, unknown>, mode);

  // Evento sem payload atravessa como esta. Sem esta guarda, o modo `masked` criaria a
  // chave `payload` com undefined em um evento que nunca a teve.
  if (!('payload' in record)) {
    return record;
  }

  const decision = applyPayloadMode(record['payload'], mode);

  if (!decision.persist) {
    // O bloco sai do job por completo: ausencia de chave e o unico jeito de o worker
    // nao ter o que subir para o storage. Payload vazio pareceria dado perdido.
    return Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'payload'));
  }

  // A chave ja existe, entao o espalhamento preserva a posicao dela no objeto.
  return { ...record, payload: decision.payload };
}
