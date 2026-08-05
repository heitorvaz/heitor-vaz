import { createHash } from 'node:crypto';

/**
 * Chave estavel do agente a partir do workflow do n8n.
 *
 * `agent.key` e a identidade do agente dentro do tenant (`unique(tenant_id, key)`) e
 * precisa sobreviver a renomear o workflow, entao ela sai do **id**, nunca do nome.
 *
 * Tres restricoes se cruzam aqui:
 *
 * - o schema canonico so aceita minuscula, digito, ponto, hifen e sublinhado
 * - `agents.key` e `citext`, ou seja, a unicidade no banco ja ignora maiuscula. Guardar
 *   o id do n8n como veio nao distinguiria nada e ainda seria recusado pelo schema
 * - o id do n8n 1.x e um nanoid de 16 caracteres do alfabeto `[A-Za-z0-9]`, entao ele
 *   quase sempre tem maiuscula
 *
 * A saida e minuscular e, quando algum caractere precisou ser **substituido** (id de
 * formato inesperado), acrescentar um sufixo derivado do id original. Assim dois ids
 * diferentes nunca colapsam na mesma chave por causa da normalizacao. Minuscular
 * sozinho nao ganha sufixo de proposito: a chave continua legivel, e dois nanoids que
 * so diferem no caixa e sao iguais letra a letra e um evento sem precedente pratico.
 *
 * O prefixo `n8n.` isola o espaco de nomes: um agente que o cliente ja reporta pela
 * porta 1 com a chave `sdr-inbound` nao colide com o mesmo workflow visto pelo pull.
 * Os dois continuam sendo agentes distintos, o que e informacao honesta: sao duas
 * origens de telemetria diferentes, com cobertura diferente.
 */

/** Prefixo do espaco de nomes do connector de pull. */
export const N8N_AGENT_KEY_PREFIX = 'n8n.';

/** Tamanho maximo de `agent.key` no schema canonico. */
const MAX_KEY_LENGTH = 120;

const SAFE_CHARACTER = /[a-z0-9._-]/;

export function n8nAgentKey(workflowId: string): string {
  const lowered = workflowId.trim().toLowerCase();
  const sanitized = [...lowered].map((char) => (SAFE_CHARACTER.test(char) ? char : '-')).join('');

  // Id vazio nao identifica agente nenhum. Cair em uma chave generica juntaria execucoes
  // de workflows diferentes debaixo do mesmo agente, que e pior do que falhar aqui.
  if (sanitized.length === 0) {
    throw new RangeError('workflowId vazio nao produz chave de agente.');
  }

  const needsSuffix = sanitized !== lowered;
  const suffix = needsSuffix ? `.${digest(workflowId)}` : '';
  const room = MAX_KEY_LENGTH - N8N_AGENT_KEY_PREFIX.length - suffix.length;
  const body = sanitized.slice(0, room);

  // O primeiro caractere da chave inteira e o `n` do prefixo, entao o corpo nao precisa
  // comecar com letra. O que ele nao pode e ficar vazio depois do corte.
  return `${N8N_AGENT_KEY_PREFIX}${body.length === 0 ? digest(workflowId) : body}${suffix}`;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}
