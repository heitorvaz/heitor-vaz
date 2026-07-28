/** Problema encontrado em um item especifico de um lote de ingestao. */
export interface NormalizationIssue {
  /** Posicao do item dentro do lote recebido. Item unico e sempre 0. */
  readonly index: number;
  /** Caminho do campo dentro do evento, ja em notacao de ponto. */
  readonly path: string;
  readonly message: string;
}

/**
 * Falha de normalizacao.
 *
 * Carrega o detalhe por item para que o ingest consiga responder 207 com o motivo
 * de cada evento rejeitado, em vez de derrubar o lote inteiro sem explicacao.
 */
export class NormalizationError extends Error {
  readonly issues: readonly NormalizationIssue[];

  constructor(message: string, issues: readonly NormalizationIssue[]) {
    super(message);
    this.name = 'NormalizationError';
    this.issues = issues;
  }
}

/** Conector pedido nao tem normalizer registrado. */
export class UnknownConnectorError extends Error {
  readonly connectorType: string;

  constructor(connectorType: string) {
    super(`Nenhum normalizer registrado para o conector "${connectorType}".`);
    this.name = 'UnknownConnectorError';
    this.connectorType = connectorType;
  }
}
