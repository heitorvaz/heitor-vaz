/**
 * Segredo que resiste a ser impresso por acidente.
 *
 * CLAUDE.md secao 4, regra 7: credencial de cliente nunca aparece em texto claro no
 * banco de aplicacao, e o criterio de aceite do control plane vai alem, exigindo que ela
 * tambem nao apareca em log, em erro nem em resposta de API.
 *
 * O jeito mais comum de vazar uma chave nao e alguem escrever `console.log(apiKey)`. E
 * um objeto de configuracao inteiro caindo em `JSON.stringify` dentro de uma mensagem de
 * erro, ou um `console.error(deps)` durante uma investigacao. Uma string crua nao tem
 * defesa nenhuma contra isso; este tipo tem tres:
 *
 * - `toString` devolve o rotulo, e nao o valor, entao interpolar em template literal e
 *   seguro
 * - `toJSON` devolve o rotulo, entao `JSON.stringify` de qualquer objeto que contenha o
 *   segredo e seguro
 * - a chave de inspecao do Node devolve o rotulo, entao `console.log` e `util.inspect`
 *   tambem sao. O simbolo e obtido por `Symbol.for`, sem importar `node:util`, porque
 *   este pacote precisa continuar carregavel em qualquer runtime (ver `purity.test.ts`)
 *
 * O valor so sai por `reveal()`, que e uma chamada explicita e facil de procurar na
 * revisao.
 */

const NODE_INSPECT = Symbol.for('nodejs.util.inspect.custom');

/** Texto que aparece no lugar do valor em qualquer serializacao acidental. */
export const SECRET_PLACEHOLDER = '[secreto]';

export class Secret {
  readonly #value: string;
  /** Nome do campo, para o log dizer qual segredo era sem dizer qual valor era. */
  readonly label: string;

  constructor(value: string, label = 'secret') {
    this.#value = value;
    this.label = label;
  }

  /** Unica saida do valor em claro. */
  reveal(): string {
    return this.#value;
  }

  get length(): number {
    return this.#value.length;
  }

  toString(): string {
    return SECRET_PLACEHOLDER;
  }

  toJSON(): string {
    return SECRET_PLACEHOLDER;
  }

  [NODE_INSPECT](): string {
    return SECRET_PLACEHOLDER;
  }
}

/**
 * Substitui pelo rotulo toda ocorrencia do segredo dentro de um texto.
 *
 * Rede de seguranca para a mensagem que vem de fora: uma biblioteca HTTP que ecoa a URL
 * ou o cabecalho da requisicao no erro colocaria a chave em `connections.config`, que e
 * coluna de banco. A chamada acontece na fronteira, antes de qualquer persistencia.
 */
export function redactSecrets(text: string, secrets: readonly Secret[]): string {
  return secrets.reduce((redacted, secret) => {
    const value = secret.reveal();

    // Segredo vazio casaria em toda posicao da string e devolveria o rotulo repetido.
    if (value.length === 0) {
      return redacted;
    }

    return redacted.split(value).join(SECRET_PLACEHOLDER);
  }, text);
}
