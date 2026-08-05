import { maskPii, maskText, type PayloadMode } from './mask';

/**
 * Mascaramento dos campos do evento que terminam em coluna do Postgres
 * (ARCHITECTURE.md secao 8).
 *
 * O bloco `payload` tem tratamento proprio em `applyPayloadMode`: ele vai para object
 * storage e pode simplesmente nao ser persistido. Os campos daqui sao outra coisa. Eles
 * viram coluna:
 *
 * | campo do evento           | coluna                    |
 * | ------------------------- | ------------------------- |
 * | `error.message`           | `runs.error_message`      |
 * | `metadata`                | `runs.metadata`           |
 * | `business`                | `runs.metadata.business`  |
 * | `tags`                    | `runs.tags`               |
 * | `steps[].name`, `step`    | `spans.name`              |
 * | `steps[].metadata`        | `spans.metadata`          |
 *
 * Nenhum deles pode ser descartado sem esvaziar a telemetria (sem `steps[].name` nao ha
 * waterfall, sem `business` nao ha ligacao entre custo e resultado), entao o modo `none`
 * nao os remove: ele os mascara, igual ao `masked`. A diferenca entre os dois modos
 * continua sendo o payload, que no `none` nao e persistido em lugar nenhum.
 *
 * `full` e passagem direta, porque e a escolha explicita do tenant de guardar o dado como
 * veio.
 *
 * O que **nao** e mascarado, e por que:
 *
 * - `run.end_user_ref`: a spec o define como identificador ja pseudonimizado na origem, e
 *   ele e a chave do pedido de exclusao por titular (ARCHITECTURE.md secao 8). Mascarar
 *   quebraria justamente o atendimento ao titular
 * - `error.code`, `channel`, `provider`, `model`, `status` e o tipo do passo: vocabulario
 *   tecnico curto e fechado, sem texto de conversa
 * - chave de objeto em `metadata` e `business`: e estrutura do dado, nao conteudo, pela
 *   mesma razao ja documentada em `maskPii`
 */

/**
 * Aplica o modo do tenant aos campos que viram coluna.
 *
 * O tipo entra e sai igual de proposito: mascarar reescreve conteudo de string e nunca
 * muda a forma do evento (mesmas chaves, mesma ordem, mesmos tipos). E o que permite
 * chamar isto depois da validacao, que e onde ele precisa estar: o texto mascarado pode
 * ficar mais longo que o original (um telefone ganha parenteses e espacos) e revalidar
 * poderia recusar por tamanho um evento que ja tinha sido aceito.
 */
export function maskEventColumns<T>(event: T, mode: PayloadMode): T {
  if (mode === 'full') {
    return event;
  }

  const record = asRecord(event);

  if (record === null) {
    return event;
  }

  const masked: Record<string, unknown> = { ...record };

  if ('error' in record) {
    masked['error'] = maskErrorRef(record['error']);
  }

  for (const field of ['metadata', 'business', 'tags'] as const) {
    if (field in record) {
      masked[field] = maskPii(record[field]);
    }
  }

  if ('steps' in record) {
    const steps = record['steps'];

    masked['steps'] = Array.isArray(steps)
      ? (steps as readonly unknown[]).map((step) => maskStep(step))
      : steps;
  }

  if ('step' in record) {
    masked['step'] = maskStep(record['step']);
  }

  // A conversao e segura pelo invariante do modulo: nenhuma chave e criada ou removida e
  // nenhum tipo muda, so o conteudo de string. Sem ela, quem chama com um evento canonico
  // ja validado receberia `unknown` de volta e teria de validar outra vez.
  return masked as unknown as T;
}

/** Objeto simples, que e a unica forma em que ha campo para mascarar. */
function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
}

/** So a mensagem. O codigo do erro e identificador tecnico e serve para agrupar falha. */
function maskErrorRef(value: unknown): unknown {
  const record = asRecord(value);

  if (record === null) {
    return value;
  }

  const message = record['message'];

  if (typeof message !== 'string') {
    return value;
  }

  return { ...record, message: maskText(message) };
}

function maskStep(value: unknown): unknown {
  const record = asRecord(value);

  if (record === null) {
    return value;
  }

  const masked: Record<string, unknown> = { ...record };
  const name = record['name'];

  if (typeof name === 'string') {
    masked['name'] = maskText(name);
  }

  if ('metadata' in record) {
    masked['metadata'] = maskPii(record['metadata']);
  }

  return masked;
}
