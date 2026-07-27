/**
 * Fonte unica de todo nome visivel ao usuario.
 *
 * A marca comercial ainda nao esta definida (CLAUDE.md secao 3). Enquanto isso,
 * `cockpit` e apenas o identificador tecnico interno e nao deve vazar para a tela.
 * Nenhuma string de marca pode ser escrita direto em componente, tabela, prefixo
 * de chave de ingestao ou header HTTP: tudo passa por aqui.
 */

/** Identificador tecnico interno. Permanece o mesmo depois que a marca for definida. */
export const INTERNAL_ID = 'cockpit' as const;

/** Prefixo dos headers HTTP proprios. Derivado do identificador tecnico, sem marca. */
export const HTTP_HEADER_PREFIX = 'X-Cockpit-' as const;

/** Prefixos de chave de ingestao. Sem marca, por decisao de CLAUDE.md secao 3. */
export const INGEST_KEY_PREFIXES = {
  live: 'sk_live_',
  test: 'sk_test_',
} as const;

export interface Brand {
  /** Nome exibido na interface. */
  readonly appName: string;
  /** Dominio base da aplicacao, sem esquema. */
  readonly appDomain: string;
  /** URL publica do portal. */
  readonly appUrl: string;
}

const DEFAULT_APP_NAME = 'Cockpit';
const DEFAULT_APP_DOMAIN = 'localhost';
const DEFAULT_APP_URL = 'http://localhost:3000';

type BrandEnv = Readonly<Record<string, string | undefined>>;

/**
 * Resolve a marca a partir do ambiente. Recebe o env por parametro para manter o
 * pacote puro e testavel, sem depender de `process.env` no momento do import.
 */
export function resolveBrand(env: BrandEnv = process.env): Brand {
  return {
    appName: nonEmpty(env['NEXT_PUBLIC_APP_NAME']) ?? DEFAULT_APP_NAME,
    appDomain: nonEmpty(env['APP_DOMAIN']) ?? DEFAULT_APP_DOMAIN,
    appUrl: nonEmpty(env['NEXT_PUBLIC_APP_URL']) ?? DEFAULT_APP_URL,
  };
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}
