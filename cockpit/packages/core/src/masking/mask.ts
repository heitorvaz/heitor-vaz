import {
  CNPJ_PATTERN,
  CPF_PATTERN,
  EMAIL_PATTERN,
  findCardNumbers,
  isValidCnpj,
  isValidCpf,
  onlyDigits,
  parseBrazilianPhone,
  PHONE_PATTERN,
  type PiiKind,
} from './patterns';

/**
 * Mascaramento de dado pessoal antes da persistencia (ARCHITECTURE.md secao 8).
 *
 * Decisoes que valem para todos os tipos:
 *
 * 1. O formato sobrevive. O valor mascarado continua parecendo o que era, com um sufixo
 *    curto visivel, porque o dado precisa seguir util no run detail: dois eventos do
 *    mesmo CPF continuam correlacionaveis a olho, e o suporte confere o final que o
 *    cliente final dita no telefone, sem que ninguem consiga reconstruir o documento.
 * 2. O que fica visivel e sempre uma cauda, nunca um miolo: CPF mostra os tres ultimos
 *    digitos mais o DV, CNPJ mostra a ordem e o DV (a raiz, que identifica a empresa,
 *    some), cartao mostra os quatro ultimos, telefone mostra o DDD e os quatro ultimos,
 *    e-mail mostra a primeira letra e o dominio inteiro, que e informacao da empresa e
 *    nao da pessoa.
 * 3. So string e reescrita. Numero, booleano e null atravessam intactos, e a chave do
 *    objeto tambem: ela e estrutura do payload, nao conteudo.
 * 4. Na duvida entre dois tipos para o mesmo trecho, vence quem comeca antes; empatando,
 *    o match mais longo; empatando de novo, a ordem de `RULES`. E o que faz o e-mail
 *    ganhar do CPF quando o documento aparece dentro do endereco, e o CNPJ ganhar do
 *    cartao nos 14 digitos crus que satisfazem os dois (o DV do CNPJ e mais restritivo
 *    que o Luhn, entao o palpite mais provavel e CNPJ).
 */

/**
 * Modo de payload por tenant, gravado em `tenants.settings.payload_mode`.
 *
 * O nome fala de payload, mas o modo governa dois destinos diferentes, e a semantica em
 * cada um e o que importa na hora de configurar um tenant:
 *
 * | modo     | bloco `payload` (object storage) | campos que viram coluna |
 * | -------- | -------------------------------- | ----------------------- |
 * | `none`   | nao persiste nada                | mascarados              |
 * | `masked` | persiste mascarado               | mascarados              |
 * | `full`   | persiste como veio               | crus                    |
 *
 * Os campos que viram coluna sao `error.message`, `metadata`, `business`, `tags` e o nome
 * e o `metadata` de cada passo. Eles nao tem para onde ir a nao ser a coluna: descartar
 * qualquer um deles esvazia a telemetria (sem nome de passo nao ha waterfall, sem
 * `business` nao ha ligacao entre custo e resultado). Por isso `none` os mascara em vez
 * de remove-los, e por isso `none` e `masked` se comportam igual nesse ponto. A lista
 * completa e o raciocinio de cada campo estao em `columns.ts`.
 *
 * `full` mantem tudo cru dos dois lados, e e escolha explicita do tenant: o default e
 * `masked` (ver `DEFAULT_PAYLOAD_MODE` em packages/db).
 */
export type PayloadMode = 'none' | 'masked' | 'full';

export const PAYLOAD_MODES: readonly PayloadMode[] = ['none', 'masked', 'full'];

/** Valida o modo vindo de `tenants.settings`, que e jsonb e chega sem garantia de tipo. */
export function isPayloadMode(value: unknown): value is PayloadMode {
  return typeof value === 'string' && (PAYLOAD_MODES as readonly string[]).includes(value);
}

/**
 * Resultado da aplicacao do modo.
 *
 * `persist: false` e estado explicito, nao payload vazio: quem chama precisa gravar
 * ausencia de referencia em vez de um objeto vazio que parece dado perdido.
 */
export type PayloadDecision =
  | { readonly mode: 'none'; readonly persist: false }
  | { readonly mode: 'masked' | 'full'; readonly persist: true; readonly payload: unknown };

/** Trecho ja resolvido: onde reescrever e o que colocar no lugar. */
interface RuleMatch {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

interface MaskRule {
  readonly kind: PiiKind;
  readonly find: (text: string) => readonly RuleMatch[];
}

/** Quebra em grupos de `size` a partir da direita, para o ultimo grupo ficar cheio. */
function groupFromRight(value: string, size: number): string[] {
  const groups: string[] = [];

  for (let end = value.length; end > 0; end -= size) {
    groups.unshift(value.slice(Math.max(0, end - size), end));
  }

  return groups;
}

function maskEmail(raw: string): string {
  const separator = raw.indexOf('@');
  const local = raw.slice(0, separator);
  const domain = raw.slice(separator + 1);
  // Local de um caractere seria revelado por inteiro, entao nesse caso nada aparece.
  const visible = local.length > 1 ? local.slice(0, 1) : '';

  return `${visible}***@${domain}`;
}

function maskCpf(raw: string): string | null {
  if (!isValidCpf(raw)) {
    return null;
  }

  const digits = onlyDigits(raw);

  return `***.***.${digits.slice(6, 9)}-${digits.slice(9)}`;
}

function maskCnpj(raw: string): string | null {
  if (!isValidCnpj(raw)) {
    return null;
  }

  const digits = onlyDigits(raw);

  return `**.***.***/${digits.slice(8, 12)}-${digits.slice(12)}`;
}

/** Recebe so digitos: quem chama ja validou bandeira e Luhn em `findCardNumbers`. */
function maskCardDigits(digits: string): string {
  const hidden = '*'.repeat(digits.length - 4) + digits.slice(-4);

  return groupFromRight(hidden, 4).join(' ');
}

function maskPhone(raw: string): string | null {
  const phone = parseBrazilianPhone(raw);

  if (phone === null) {
    return null;
  }

  // Fixo cru de 10 digitos e indistinguivel de timestamp unix em segundos e de id
  // numerico, e ambos sao comuns em payload de agente. Sem pontuacao, sem parenteses e
  // sem codigo de pais, o risco de destruir dado tecnico supera o ganho, entao esse caso
  // fica de fora. Celular cru de 11 digitos continua sendo mascarado: a faixa colide com
  // CPF, nao com timestamp.
  if (phone.countryCode === null && phone.kind === 'landline' && onlyDigits(raw) === raw) {
    return null;
  }

  const hidden = '*'.repeat(phone.subscriber.length - 4);
  const country = phone.countryCode === null ? '' : `+${phone.countryCode} `;

  return `${country}(${phone.areaCode}) ${hidden}-${phone.subscriber.slice(-4)}`;
}

/** Adapta um formato mais uma validacao para a busca que `RULES` espera. */
function byPattern(
  pattern: RegExp,
  mask: (raw: string) => string | null,
): (text: string) => readonly RuleMatch[] {
  return (text) => {
    // Expressao com flag `g` guarda `lastIndex`. Clonar evita que uma chamada contamine
    // a proxima com estado de modulo.
    const scanner = new RegExp(pattern.source, pattern.flags);
    const matches: RuleMatch[] = [];
    let match = scanner.exec(text);

    while (match !== null) {
      const raw = match[0];
      const replacement = mask(raw);

      if (replacement !== null) {
        matches.push({ start: match.index, end: match.index + raw.length, replacement });
      }

      match = scanner.exec(text);
    }

    return matches;
  };
}

function findCards(text: string): readonly RuleMatch[] {
  return findCardNumbers(text).map((span) => ({
    start: span.start,
    end: span.end,
    replacement: maskCardDigits(span.digits),
  }));
}

/** A ordem e a prioridade usada para desempatar trechos sobrepostos. */
const RULES: readonly MaskRule[] = [
  { kind: 'email', find: byPattern(EMAIL_PATTERN, maskEmail) },
  { kind: 'cpf', find: byPattern(CPF_PATTERN, maskCpf) },
  { kind: 'cnpj', find: byPattern(CNPJ_PATTERN, maskCnpj) },
  { kind: 'card', find: findCards },
  { kind: 'phone', find: byPattern(PHONE_PATTERN, maskPhone) },
];

interface Candidate {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
  readonly priority: number;
}

function collectCandidates(text: string): Candidate[] {
  return RULES.flatMap((rule, priority) =>
    rule.find(text).map((match) => ({
      start: match.start,
      end: match.end,
      replacement: match.replacement,
      priority,
    })),
  );
}

/** Mascara os dados pessoais de uma string, preservando todo o resto do texto. */
export function maskText(text: string): string {
  const candidates = collectCandidates(text);

  if (candidates.length === 0) {
    return text;
  }

  candidates.sort((a, b) => a.start - b.start || b.end - a.end || a.priority - b.priority);

  let masked = '';
  let cursor = 0;

  for (const candidate of candidates) {
    // Trecho ja coberto por um match anterior, de prioridade maior ou mais longo.
    if (candidate.start < cursor) {
      continue;
    }

    masked += text.slice(cursor, candidate.start) + candidate.replacement;
    cursor = candidate.end;
  }

  return masked + text.slice(cursor);
}

/**
 * Percorre um JSON aninhado mascarando apenas o conteudo de string.
 *
 * A estrutura sai igual a que entrou: mesmos objetos, mesmos arrays, mesmas chaves e na
 * mesma ordem. Isso importa porque o payload mascarado ainda precisa ser lido pelo
 * mesmo codigo que leria o original.
 */
/**
 * Profundidade maxima do percurso.
 *
 * Sem teto, um payload muito aninhado derruba o processo com RangeError: a recursao
 * estoura entre dois e cinco mil niveis, e um array aninhado cinco mil vezes cabe em
 * cerca de dez kilobytes, bem dentro do limite de corpo do ingest. Como
 * `payloadSchema` usa `z.unknown()`, nada antes daqui limita a profundidade, entao
 * seria negacao de servico por um evento pequeno.
 *
 * O valor e folgado em relacao a payload real: nenhum agente produz JSON com mais de
 * algumas dezenas de niveis.
 */
export const MAX_MASK_DEPTH = 200;

/** Substitui o que passa do teto, para o corte ficar visivel em vez de silencioso. */
export const DEPTH_LIMIT_PLACEHOLDER = '[profundidade maxima atingida]';

export function maskPii(value: unknown): unknown {
  return maskAtDepth(value, 0);
}

function maskAtDepth(value: unknown, depth: number): unknown {
  if (typeof value === 'string') {
    return maskText(value);
  }

  // Cortar e melhor do que estourar a pilha, e melhor do que descartar o payload
  // inteiro: o que estava acima do corte continua mascarado e legivel.
  if (depth >= MAX_MASK_DEPTH) {
    return Array.isArray(value) || (typeof value === 'object' && value !== null)
      ? DEPTH_LIMIT_PLACEHOLDER
      : value;
  }

  if (Array.isArray(value)) {
    return value.map((item: unknown) => maskAtDepth(item, depth + 1));
  }

  if (typeof value === 'object' && value !== null) {
    // O payload chega de `JSON.parse`, entao objeto aqui e sempre dicionario simples.
    const entries = Object.entries(value as Record<string, unknown>);

    return Object.fromEntries(entries.map(([key, item]) => [key, maskAtDepth(item, depth + 1)]));
  }

  return value;
}

/** Aplica o modo do tenant e diz, sem ambiguidade, se o payload deve ser persistido. */
export function applyPayloadMode(value: unknown, mode: PayloadMode): PayloadDecision {
  switch (mode) {
    case 'none':
      return { mode, persist: false };
    case 'masked':
      return { mode, persist: true, payload: maskPii(value) };
    case 'full':
      return { mode, persist: true, payload: value };
  }
}
