/**
 * Ponteiro de payload bruto.
 *
 * CLAUDE.md secao 4 regra 3 e ARCHITECTURE.md secao 2.3 sao explicitos: input, output e
 * prompt nunca entram em coluna do Postgres. O banco guarda apenas um `*_ref`, que e o
 * ponteiro construido aqui.
 *
 * Duas exigencias moldam o formato.
 *
 * 1. Quem le o `*_ref` trata ele como opaco. Se a UI ou um repositorio comecar a fatiar
 *    a string para descobrir tenant ou data, o layout do bucket vira contrato publico e
 *    qualquer mudanca de organizacao passa a exigir migration de dado. Por isso o ref e
 *    a chave codificada em base64url atras de um prefixo versionado, e a volta so
 *    acontece por `parsePayloadRef`.
 * 2. O job de retencao apaga por tenant e por dia. R2 e S3 so sabem varrer por prefixo
 *    de string, entao tenant e data precisam vir na frente da chave, nesta ordem:
 *
 *        <tenant_id>/<YYYY>/<MM>/<DD>/<kind>/<id>
 *
 *    `<tenant_id>/` apaga tudo do tenant, que e o pedido de titular da LGPD e o fim de
 *    contrato. `<tenant_id>/<YYYY>/<MM>/<DD>/` apaga um dia inteiro, que e o expurgo de
 *    TTL. O tipo de payload vem depois da data de proposito: a retencao nao distingue
 *    entrada de saida, o dia vence por completo.
 */

/** Tipos de payload que saem do Postgres, um por coluna `*_ref` do DDL (secao 2.3). */
export const PAYLOAD_KINDS = ['event_raw', 'run_input', 'run_output', 'span_payload'] as const;

export type PayloadKind = (typeof PAYLOAD_KINDS)[number];

export interface PayloadKeyInput {
  readonly tenantId: string;
  readonly kind: PayloadKind;
  /** Id do dono do payload dentro do tenant: o run, o span ou o evento cru. */
  readonly id: string;
  /** Instante do armazenamento. So a parte de data entra na chave, sempre em UTC. */
  readonly storedAt: Date;
}

/** Resultado do caminho de volta de um ref ou de uma chave. */
export interface PayloadLocation {
  readonly key: string;
  readonly tenantId: string;
  readonly kind: PayloadKind;
  readonly id: string;
  /** Dia do armazenamento em UTC, `YYYY-MM-DD`. E por ele que a retencao expurga. */
  readonly storedOn: string;
}

/** Default de `tenants.retention_days`, repetido aqui para o dominio nao depender do banco. */
export const DEFAULT_RETENTION_DAYS = 90;

/** Teto de retencao, dez anos. Acima disso e quase certamente erro de digitacao. */
export const MAX_RETENTION_DAYS = 3650;

/**
 * Prefixo versionado do ponteiro.
 *
 * A versao vem colada porque um dia o layout da chave muda, e ref antigo precisa ser
 * reconhecido como antigo em vez de decodificado errado em silencio.
 */
const REF_PREFIX = 'pr1_';

/**
 * Segmento aceito em chave.
 *
 * Comeca com alfanumerico, o que ja recusa `..`, e nao aceita `/`, o que impede um id
 * vindo da origem de inventar um nivel a mais e escapar do prefixo do tenant.
 */
const SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const MS_PER_DAY = 86_400_000;

/** Chave deterministica do objeto. Mesma entrada, mesma chave, sempre. */
export function buildPayloadKey(input: PayloadKeyInput): string {
  const tenantId = requireSegment(input.tenantId, 'tenantId');
  const id = requireSegment(input.id, 'id');
  const kind = requireKind(input.kind);
  const at = requireDate(input.storedAt, 'storedAt');

  return `${tenantId}/${utcDatePath(at)}/${kind}/${id}`;
}

/** Chave ja codificada como ponteiro, que e o que vai para a coluna `*_ref`. */
export function buildPayloadRef(input: PayloadKeyInput): string {
  return encodePayloadRef(buildPayloadKey(input));
}

/** Codifica uma chave existente. Recusa chave que nao respeita o formato. */
export function encodePayloadRef(key: string): string {
  if (parsePayloadKey(key) === null) {
    throw new Error(`Chave de payload invalida: "${key}".`);
  }

  return `${REF_PREFIX}${encodeBase64Url(key)}`;
}

/**
 * Caminho de volta do ponteiro.
 *
 * Nunca lanca: ref chega de coluna de banco e de parametro de rota, e nesses dois casos
 * o valor pode ser lixo sem que isso seja falha do sistema. Devolve `null` e quem chamou
 * decide (404, log, expurgo).
 */
export function parsePayloadRef(ref: string): PayloadLocation | null {
  if (!ref.startsWith(REF_PREFIX)) {
    return null;
  }

  const body = ref.slice(REF_PREFIX.length);
  const key = decodeBase64Url(body);

  if (key === null) {
    return null;
  }

  // Base64 sem padding deixa bits de sobra quando o tamanho da chave nao e multiplo de
  // tres, e o decodificador os ignora. Sem esta volta, dezesseis refs diferentes apontam
  // para a mesma chave, e ai o valor da coluna `*_ref` deixa de ser identidade: comparar
  // dois refs ou usar um deles como chave de deduplicacao passa a dar falso negativo.
  if (encodeBase64Url(key) !== body) {
    return null;
  }

  return parsePayloadKey(key);
}

/** Caminho de volta da chave crua, sem passar pelo ponteiro. */
export function parsePayloadKey(key: string): PayloadLocation | null {
  const parts = key.split('/');

  if (parts.length !== 6) {
    return null;
  }

  const [tenantId, year, month, day, kind, id] = parts;

  if (tenantId === undefined || year === undefined || month === undefined) {
    return null;
  }

  if (day === undefined || kind === undefined || id === undefined) {
    return null;
  }

  if (!SEGMENT_PATTERN.test(tenantId) || !SEGMENT_PATTERN.test(id) || !isPayloadKind(kind)) {
    return null;
  }

  if (!/^\d{4}$/.test(year) || !/^\d{2}$/.test(month) || !/^\d{2}$/.test(day)) {
    return null;
  }

  if (!isRealDate(Number(year), Number(month), Number(day))) {
    return null;
  }

  return { key, tenantId, kind, id, storedOn: `${year}-${month}-${day}` };
}

/** Prefixo de tudo que pertence ao tenant. Usado no expurgo total por pedido de titular. */
export function payloadTenantPrefix(tenantId: string): string {
  return `${requireSegment(tenantId, 'tenantId')}/`;
}

/** Prefixo de um dia do tenant. E a unidade de expurgo do job de retencao. */
export function payloadDayPrefix(tenantId: string, storedAt: Date): string {
  const tenant = requireSegment(tenantId, 'tenantId');

  return `${tenant}/${utcDatePath(requireDate(storedAt, 'storedAt'))}/`;
}

/**
 * Instante em que o payload deixa de ser retido.
 *
 * A aritmetica e em milissegundos de UTC porque o dominio so trabalha em UTC
 * (CLAUDE.md secao 7) e ali o dia tem 24 horas sempre, sem horario de verao para
 * deslocar a fronteira do expurgo.
 *
 * `retentionDays` zero e valido e significa nao reter: expira no proprio instante do
 * armazenamento. E o que sustenta o `payload_mode: none` da secao 8 da spec.
 */
export function retentionExpiresAt(storedAt: Date, retentionDays: number): Date {
  const at = requireDate(storedAt, 'storedAt');

  if (!Number.isInteger(retentionDays) || retentionDays < 0 || retentionDays > MAX_RETENTION_DAYS) {
    throw new Error(
      `retentionDays deve ser inteiro entre 0 e ${MAX_RETENTION_DAYS}, recebido: ${retentionDays}.`,
    );
  }

  return new Date(at.getTime() + retentionDays * MS_PER_DAY);
}

/**
 * Se o payload ja pode ser apagado.
 *
 * O instante exato da expiracao ja conta como expirado: o payload cumpriu a janela
 * inteira, e a alternativa deixaria o objeto vivo ate a proxima passada do job.
 */
export function isRetentionExpired(storedAt: Date, retentionDays: number, now: Date): boolean {
  const expiresAt = retentionExpiresAt(storedAt, retentionDays);

  return requireDate(now, 'now').getTime() >= expiresAt.getTime();
}

export function isPayloadKind(value: unknown): value is PayloadKind {
  return typeof value === 'string' && (PAYLOAD_KINDS as readonly string[]).includes(value);
}

function utcDatePath(at: Date): string {
  const year = String(at.getUTCFullYear()).padStart(4, '0');
  const month = String(at.getUTCMonth() + 1).padStart(2, '0');
  const day = String(at.getUTCDate()).padStart(2, '0');

  return `${year}/${month}/${day}`;
}

function requireSegment(value: string, field: string): string {
  if (!SEGMENT_PATTERN.test(value)) {
    return failSegment(field, value);
  }

  return value;
}

function failSegment(field: string, value: string): never {
  throw new Error(
    `${field} invalido para chave de payload: "${value}". Aceita apenas alfanumerico, ponto, hifen e _.`,
  );
}

function requireKind(kind: PayloadKind): PayloadKind {
  if (!isPayloadKind(kind)) {
    throw new Error(`Tipo de payload desconhecido: "${String(kind)}".`);
  }

  return kind;
}

function requireDate(value: Date, field: string): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new Error(`${field} deve ser uma data valida.`);
  }

  return value;
}

function isRealDate(year: number, month: number, day: number): boolean {
  const at = new Date(Date.UTC(year, month - 1, day));

  return at.getUTCFullYear() === year && at.getUTCMonth() === month - 1 && at.getUTCDate() === day;
}

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/**
 * Base64url a mao.
 *
 * `btoa` e `Buffer` sao ambiente, nao dominio: um e global de navegador, o outro e do
 * Node. Este pacote e puro e roda nos dois, entao a conversao fica aqui. A chave e ASCII
 * por construcao (`SEGMENT_PATTERN`), o que dispensa tratar UTF-8 multibyte.
 */
function encodeBase64Url(ascii: string): string {
  let out = '';

  for (let i = 0; i < ascii.length; i += 3) {
    const b0 = ascii.charCodeAt(i);
    const b1 = i + 1 < ascii.length ? ascii.charCodeAt(i + 1) : null;
    const b2 = i + 2 < ascii.length ? ascii.charCodeAt(i + 2) : null;

    out += sextet(b0 >> 2);
    out += sextet(((b0 & 0b11) << 4) | ((b1 ?? 0) >> 4));

    if (b1 === null) {
      break;
    }

    out += sextet(((b1 & 0b1111) << 2) | ((b2 ?? 0) >> 6));

    if (b2 === null) {
      break;
    }

    out += sextet(b2);
  }

  return out;
}

function decodeBase64Url(value: string): string | null {
  // Resto 1 nao existe em base64: sobrariam 6 bits, que nao formam byte nenhum.
  if (value.length === 0 || value.length % 4 === 1) {
    return null;
  }

  let out = '';
  let buffer = 0;
  let bits = 0;

  for (const symbol of value) {
    const index = BASE64URL_ALPHABET.indexOf(symbol);

    if (index < 0) {
      return null;
    }

    buffer = (buffer << 6) | index;
    bits += 6;

    if (bits >= 8) {
      bits -= 8;
      out += String.fromCharCode((buffer >> bits) & 0xff);
    }
  }

  return out;
}

function sextet(value: number): string {
  // A mascara garante 0 a 63; o fallback existe so porque `noUncheckedIndexedAccess`
  // nao consegue provar isso sozinho.
  return BASE64URL_ALPHABET[value & 0b111111] ?? '';
}
