/**
 * Deteccao de dado pessoal em texto livre (ARCHITECTURE.md secao 8).
 *
 * Cada tipo tem duas metades: o formato que aparece no texto e a validacao que decide
 * se aquilo e mesmo o documento. A validacao carrega o peso do modulo, porque aqui o
 * falso positivo custa mais caro que o vazamento na tela de depuracao: id de execucao,
 * timestamp em milissegundos e valor numerico moram no mesmo payload que CPF e cartao,
 * e mascarar um id transforma o run detail em lixo sem proteger ninguem. Por isso CPF e
 * CNPJ passam por digito verificador, cartao por Luhn mais faixa de emissor conhecida, e
 * telefone por DDD real com regra de nono digito.
 */

/** Tipos de dado pessoal que o mascaramento reconhece. */
export type PiiKind = 'email' | 'cpf' | 'cnpj' | 'card' | 'phone';

/** Remove tudo que nao e digito, para comparar documento com e sem pontuacao. */
export function onlyDigits(value: string): string {
  return value.replace(/\D/g, '');
}

function digitAt(digits: string, index: number): number {
  return digits.charCodeAt(index) - 48;
}

/** 00000000000 e 11111111111 passam no calculo de DV, mas nao sao documento emitido. */
function isRepeatedSequence(digits: string): boolean {
  return [...digits].every((digit) => digit === digits[0]);
}

/** DV de CPF: soma ponderada decrescente, modulo 11, resto 10 vira 0. */
function cpfCheckDigit(digits: string, length: number, firstWeight: number): number {
  let sum = 0;

  for (let index = 0; index < length; index += 1) {
    sum += digitAt(digits, index) * (firstWeight - index);
  }

  return ((sum * 10) % 11) % 10;
}

export function isValidCpf(value: string): boolean {
  const digits = onlyDigits(value);

  if (digits.length !== 11 || isRepeatedSequence(digits)) {
    return false;
  }

  return (
    cpfCheckDigit(digits, 9, 10) === digitAt(digits, 9) &&
    cpfCheckDigit(digits, 10, 11) === digitAt(digits, 10)
  );
}

/** Pesos do CNPJ, alinhados a direita: o DV de 12 digitos usa a cauda da tabela. */
const CNPJ_WEIGHTS: readonly number[] = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];

function cnpjCheckDigit(digits: string, length: number): number {
  const weights = CNPJ_WEIGHTS.slice(CNPJ_WEIGHTS.length - length);
  let sum = 0;

  weights.forEach((weight, index) => {
    sum += digitAt(digits, index) * weight;
  });

  const remainder = sum % 11;

  return remainder < 2 ? 0 : 11 - remainder;
}

export function isValidCnpj(value: string): boolean {
  const digits = onlyDigits(value);

  if (digits.length !== 14 || isRepeatedSequence(digits)) {
    return false;
  }

  return (
    cnpjCheckDigit(digits, 12) === digitAt(digits, 12) &&
    cnpjCheckDigit(digits, 13) === digitAt(digits, 13)
  );
}

/** Algoritmo de Luhn, o digito verificador de cartao. */
export function isValidLuhn(value: string): boolean {
  const digits = onlyDigits(value);

  if (digits.length < 2) {
    return false;
  }

  let sum = 0;
  let double = false;

  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = digitAt(digits, index);

    if (double) {
      digit *= 2;

      if (digit > 9) {
        digit -= 9;
      }
    }

    sum += digit;
    double = !double;
  }

  return sum % 10 === 0;
}

interface CardBrand {
  readonly name: string;
  readonly prefix: RegExp;
  readonly lengths: readonly number[];
}

/**
 * Faixas de emissor aceitas.
 *
 * Luhn sozinho aprova um em cada dez numeros longos, entao timestamp em milissegundos e
 * id numerico virariam cartao com frequencia alta. Exigir prefixo de bandeira conhecida
 * mais comprimento da bandeira derruba isso quase a zero. O preco e nao reconhecer
 * bandeira fora da lista, o que erra para o lado seguro: o dado segue visivel para o
 * proprio tenant, nunca o contrario.
 */
const CARD_BRANDS: readonly CardBrand[] = [
  { name: 'visa', prefix: /^4/, lengths: [13, 16, 19] },
  {
    name: 'mastercard',
    prefix: /^(5[1-5]|222[1-9]|22[3-9]\d|2[3-6]\d\d|27[01]\d|2720)/,
    lengths: [16],
  },
  { name: 'amex', prefix: /^3[47]/, lengths: [15] },
  { name: 'diners', prefix: /^3(0[0-5]|[689])/, lengths: [14, 16, 19] },
  { name: 'discover', prefix: /^(6011|64[4-9]|65)/, lengths: [16, 19] },
  { name: 'jcb', prefix: /^35(2[89]|[3-8]\d)/, lengths: [16, 19] },
  {
    name: 'elo',
    prefix: /^(4011|4389|4514|4576|5041|5067|5090|6277|636|650|651|655)/,
    lengths: [16],
  },
  { name: 'hipercard', prefix: /^(606282|3841)/, lengths: [16, 19] },
];

export function isValidCardNumber(value: string): boolean {
  const digits = onlyDigits(value);
  const knownBrand = CARD_BRANDS.some(
    (brand) => brand.lengths.includes(digits.length) && brand.prefix.test(digits),
  );

  return knownBrand && isValidLuhn(digits);
}

export type PhoneKind = 'mobile' | 'landline';

export interface BrazilianPhone {
  /** Preenchido apenas quando o texto trouxe o codigo do pais. */
  readonly countryCode: '55' | null;
  readonly areaCode: string;
  readonly subscriber: string;
  readonly kind: PhoneKind;
}

/** DDDs em uso no plano de numeracao brasileiro. Faixas vagas ficam de fora de proposito. */
const AREA_CODES: ReadonlySet<string> = new Set(
  (
    '11 12 13 14 15 16 17 18 19 21 22 24 27 28 31 32 33 34 35 37 38 ' +
    '41 42 43 44 45 46 47 48 49 51 53 54 55 61 62 63 64 65 66 67 68 69 ' +
    '71 73 74 75 77 79 81 82 83 84 85 86 87 88 89 91 92 93 94 95 96 97 98 99'
  ).split(' '),
);

/**
 * Interpreta um telefone brasileiro, devolvendo `null` quando o numero nao existe no
 * plano de numeracao. Aceita com e sem pontuacao e com ou sem o codigo do pais.
 */
export function parseBrazilianPhone(value: string): BrazilianPhone | null {
  const allDigits = onlyDigits(value);
  const hasCountryCode =
    (allDigits.length === 12 || allDigits.length === 13) && allDigits.startsWith('55');
  const countryCode = hasCountryCode ? '55' : null;
  const digits = hasCountryCode ? allDigits.slice(2) : allDigits;

  if (digits.length !== 10 && digits.length !== 11) {
    return null;
  }

  const areaCode = digits.slice(0, 2);
  const subscriber = digits.slice(2);

  if (!AREA_CODES.has(areaCode)) {
    return null;
  }

  // Celular tem 9 digitos e comeca com 9 desde a migracao para o nono digito. Fixo tem 8
  // e comeca entre 2 e 5; as faixas 6 a 9 de 8 digitos deixaram de existir na migracao.
  if (subscriber.length === 9) {
    return subscriber.startsWith('9')
      ? { countryCode, areaCode, subscriber, kind: 'mobile' }
      : null;
  }

  return /^[2-5]/.test(subscriber) ? { countryCode, areaCode, subscriber, kind: 'landline' } : null;
}

export function isValidBrazilianPhone(value: string): boolean {
  return parseBrazilianPhone(value) !== null;
}

/**
 * Formatos procurados no texto. Sao deliberadamente frouxos: quem decide se e dado
 * pessoal e a validacao acima, nao a expressao regular.
 *
 * O par de lookaround em volta dos digitos crus obriga o match a cobrir a corrida
 * inteira de digitos. Sem isso, um id de 20 digitos seria fatiado em um pedaco de 11 que
 * passaria por CPF. CPF e CNPJ tem comprimento fixo, entao a corrida inteira e o proprio
 * documento e a regra basta. Cartao nao cabe nessa forma e tem busca propria mais abaixo.
 *
 * No e-mail o lookbehind nao muda o que casa: ele so impede o motor de recomecar a
 * tentativa no meio do local. Sem ele, uma string longa sem arroba (payload de agente e
 * cheio delas) faz o motor consumir e desfazer o texto inteiro a cada posicao, o que e
 * quadratico: 100 mil caracteres levavam 12 segundos dentro do worker.
 */
export const EMAIL_PATTERN = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export const CPF_PATTERN = /(?<!\d)(?:\d{3}\.\d{3}\.\d{3}-\d{2}|\d{11})(?!\d)/g;

export const CNPJ_PATTERN = /(?<!\d)(?:\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}|\d{14})(?!\d)/g;

export const PHONE_PATTERN =
  /(?<![\d+])(?:\+?55[\s.-]?)?(?:\(\d{2}\)|\d{2})[\s.-]?\d{4,5}[\s.-]?\d{4}(?!\d)/g;

/** Trecho de texto que contem um cartao valido, com a posicao exata que deve ser reescrita. */
export interface CardSpan {
  readonly start: number;
  readonly end: number;
  readonly digits: string;
}

/**
 * Corrida de numeros unidos por um unico espaco ou hifen. Nao e o cartao: e o campo de
 * busca dentro do qual ele pode estar.
 */
const DIGIT_RUN_PATTERN = /\d+(?:[ -]\d+)*/g;

/** Nenhuma bandeira emite acima disso, entao a janela de busca para de crescer aqui. */
const MAX_CARD_DIGITS = 19;

/**
 * Cartao escrito em partes usa grupos de 3 a 6 digitos. CVV e validade tambem cabem
 * nessa faixa, entao a forma sozinha nunca decide: ela so limita onde procurar.
 */
const MIN_GROUP_DIGITS = 3;
const MAX_GROUP_DIGITS = 6;

/**
 * Teto de grupos por janela. Com o minimo de 3 digitos por grupo, nenhuma janela valida
 * passa disso, entao cortar aqui nao muda resultado nenhum: serve para a busca custar o
 * mesmo em uma corrida de 5 grupos e em uma de 30 mil.
 */
const MAX_CARD_GROUPS = Math.floor(MAX_CARD_DIGITS / MIN_GROUP_DIGITS);

interface DigitGroup {
  readonly start: number;
  readonly end: number;
  readonly digits: string;
}

function digitGroups(run: string, offset: number): DigitGroup[] {
  const groups: DigitGroup[] = [];
  const scanner = /\d+/g;
  let match = scanner.exec(run);

  while (match !== null) {
    groups.push({
      start: offset + match.index,
      end: offset + match.index + match[0].length,
      digits: match[0],
    });

    match = scanner.exec(run);
  }

  return groups;
}

/** Um grupo so entra em cartao escrito por partes se tiver tamanho de grupo de cartao. */
function fitsGroup(group: DigitGroup): boolean {
  return group.digits.length >= MIN_GROUP_DIGITS && group.digits.length <= MAX_GROUP_DIGITS;
}

/**
 * Acha os cartoes de uma string.
 *
 * Cartao nao pode ser procurado com uma expressao regular sozinha como CPF e CNPJ. Ele
 * aceita espaco e hifen no meio, e esses mesmos separadores tambem o colam no que vem
 * antes e depois: `4111111111111111 123` e cartao mais CVV, `1234 4111 1111 1111 1111`
 * e um id colado no cartao. Uma expressao gulosa casa a corrida inteira, o numero
 * reprova no Luhn porque o CVV entrou na conta, e o cartao inteiro vaza sem mascara.
 *
 * Por isso a corrida e so o campo de busca. Dentro dela cada grupo vira um inicio
 * possivel, a janela cresce enquanto a forma continua de cartao, e fica valendo a maior
 * janela que passa na validacao de bandeira e de Luhn.
 */
export function findCardNumbers(text: string): readonly CardSpan[] {
  const spans: CardSpan[] = [];
  const runs = new RegExp(DIGIT_RUN_PATTERN.source, DIGIT_RUN_PATTERN.flags);
  let run = runs.exec(text);

  while (run !== null) {
    const groups = digitGroups(run[0], run.index);

    groups.forEach((head, index) => {
      let digits = head.digits;
      let end = head.end;
      let best: CardSpan | null = null;

      if (isValidCardNumber(digits)) {
        best = { start: head.start, end, digits };
      }

      // Se o proprio inicio nao tem tamanho de grupo, nenhuma janela maior tera forma de
      // cartao: ele so poderia ser cartao sozinho, em corrida solida, e isso ja foi visto.
      if (fitsGroup(head)) {
        for (const group of groups.slice(index + 1, index + 1 + MAX_CARD_GROUPS)) {
          if (!fitsGroup(group) || digits.length + group.digits.length > MAX_CARD_DIGITS) {
            break;
          }

          digits += group.digits;
          end = group.end;

          if (isValidCardNumber(digits)) {
            best = { start: head.start, end, digits };
          }
        }
      }

      if (best !== null) {
        spans.push(best);
      }
    });

    run = runs.exec(text);
  }

  return spans;
}
