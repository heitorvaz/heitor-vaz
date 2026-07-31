import { describe, expect, it } from 'vitest';
import {
  applyPayloadMode,
  isPayloadMode,
  isValidBrazilianPhone,
  isValidCardNumber,
  isValidCnpj,
  isValidCpf,
  isValidLuhn,
  maskPii,
  DEPTH_LIMIT_PLACEHOLDER,
  MAX_MASK_DEPTH,
  maskText,
  parseBrazilianPhone,
  type PayloadMode,
} from './index';

describe('isValidCpf', () => {
  it.each([
    ['111.444.777-35', true],
    ['11144477735', true],
    ['529.982.247-25', true],
    ['111.444.777-36', false],
    ['12345678901', false],
    ['111.111.111-11', false],
    ['1114447773', false],
    ['', false],
  ])('%s -> %s', (value, esperado) => {
    expect(isValidCpf(value)).toBe(esperado);
  });
});

describe('isValidCnpj', () => {
  it.each([
    ['11.222.333/0001-81', true],
    ['11222333000181', true],
    ['11.222.333/0001-99', false],
    ['11222333000199', false],
    ['00.000.000/0000-00', false],
    ['1122233300018', false],
  ])('%s -> %s', (value, esperado) => {
    expect(isValidCnpj(value)).toBe(esperado);
  });
});

describe('isValidLuhn e isValidCardNumber', () => {
  it.each([
    ['4111 1111 1111 1111', true, true],
    ['5555555555554444', true, true],
    ['378282246310005', true, true],
    ['30569309025904', true, true],
    // Luhn passa, mas nenhuma bandeira comeca em 9: nao e cartao.
    ['9876543210987658', true, false],
    ['4111111111111112', false, false],
    // Numero de 13 digitos que nao e cartao nenhum.
    ['1753970591220', false, false],
    ['4', false, false],
  ])('%s -> luhn %s, cartao %s', (value, luhn, cartao) => {
    expect(isValidLuhn(value)).toBe(luhn);
    expect(isValidCardNumber(value)).toBe(cartao);
  });
});

describe('parseBrazilianPhone', () => {
  it('reconhece celular com nono digito', () => {
    expect(parseBrazilianPhone('(11) 98765-4321')).toEqual({
      countryCode: null,
      areaCode: '11',
      subscriber: '987654321',
      kind: 'mobile',
    });
  });

  it('reconhece fixo e o codigo do pais', () => {
    expect(parseBrazilianPhone('+55 (11) 3333-4444')).toEqual({
      countryCode: '55',
      areaCode: '11',
      subscriber: '33334444',
      kind: 'landline',
    });
  });

  it.each([
    ['(20) 98765-4321', false, 'DDD que nao existe'],
    ['(11) 88765-4321', false, 'celular de 9 digitos que nao comeca com 9'],
    ['(11) 8765-4321', false, 'fixo de 8 digitos fora da faixa 2 a 5'],
    ['(11) 3333-444', false, 'digitos de menos'],
    ['11987654321', true, 'celular sem pontuacao'],
    ['1133334444', true, 'fixo sem pontuacao'],
  ])('%s -> %s (%s)', (value, esperado) => {
    expect(isValidBrazilianPhone(value)).toBe(esperado);
  });
});

describe('maskText', () => {
  const casos: ReadonlyArray<{
    readonly nome: string;
    readonly entrada: string;
    readonly esperado: string;
  }> = [
    {
      nome: 'CPF com pontuacao',
      entrada: 'CPF 111.444.777-35',
      esperado: 'CPF ***.***.777-35',
    },
    {
      nome: 'CPF sem pontuacao',
      entrada: 'CPF 11144477735',
      esperado: 'CPF ***.***.777-35',
    },
    {
      nome: 'CPF no fim da frase',
      entrada: 'documento: 529.982.247-25.',
      esperado: 'documento: ***.***.247-25.',
    },
    {
      nome: 'CPF invalido nao e mascarado',
      entrada: 'CPF 111.444.777-36',
      esperado: 'CPF 111.444.777-36',
    },
    {
      nome: 'onze digitos que nao passam no DV ficam intactos',
      entrada: 'protocolo 12345678901 aberto',
      esperado: 'protocolo 12345678901 aberto',
    },
    {
      nome: 'sequencia repetida nao e CPF',
      entrada: 'valor 11111111111',
      esperado: 'valor 11111111111',
    },
    {
      nome: 'CNPJ com pontuacao',
      entrada: 'CNPJ 11.222.333/0001-81',
      esperado: 'CNPJ **.***.***/0001-81',
    },
    {
      nome: 'CNPJ sem pontuacao',
      entrada: 'CNPJ 11222333000181',
      esperado: 'CNPJ **.***.***/0001-81',
    },
    {
      nome: 'CNPJ invalido nao e mascarado',
      entrada: 'CNPJ 11.222.333/0001-99',
      esperado: 'CNPJ 11.222.333/0001-99',
    },
    {
      nome: 'CNPJ invalido sem pontuacao tambem fica intacto',
      entrada: 'CNPJ 11222333000199',
      esperado: 'CNPJ 11222333000199',
    },
    {
      nome: 'cartao com espacos',
      entrada: 'cartao 4111 1111 1111 1111',
      esperado: 'cartao **** **** **** 1111',
    },
    {
      nome: 'cartao sem pontuacao',
      entrada: 'cartao 4111111111111111',
      esperado: 'cartao **** **** **** 1111',
    },
    {
      nome: 'cartao com hifen',
      entrada: '5555-5555-5555-4444',
      esperado: '**** **** **** 4444',
    },
    {
      nome: 'cartao de 15 digitos mantem o proprio comprimento',
      entrada: '378282246310005',
      esperado: '*** **** **** 0005',
    },
    {
      nome: 'cartao de 14 digitos nao e confundido com CNPJ',
      entrada: '30569309025904',
      esperado: '** **** **** 5904',
    },
    {
      // 36028237977920 e CNPJ valido e tambem Diners valido. O empate resolve por
      // prioridade, sempre do mesmo jeito.
      nome: 'quatorze digitos validos nos dois tipos saem como CNPJ',
      entrada: '36028237977920',
      esperado: '**.***.***/9779-20',
    },
    {
      nome: 'cartao que falha no Luhn fica intacto',
      entrada: 'cartao 4111 1111 1111 1112',
      esperado: 'cartao 4111 1111 1111 1112',
    },
    {
      // O espaco separa grupo de cartao e tambem separa cartao de CVV. Se a busca casar
      // a corrida inteira, o Luhn reprova por causa do CVV e o cartao vaza sem mascara.
      nome: 'cartao agrupado seguido de CVV mascara so o cartao',
      entrada: 'cartao 4111 1111 1111 1111 123',
      esperado: 'cartao **** **** **** 1111 123',
    },
    {
      nome: 'cartao sem pontuacao seguido de CVV mascara so o cartao',
      entrada: 'card 4111111111111111 123',
      esperado: 'card **** **** **** 1111 123',
    },
    {
      nome: 'cartao com hifen seguido de CVV mascara so o cartao',
      entrada: 'cartao 4111-1111-1111-1111 123',
      esperado: 'cartao **** **** **** 1111 123',
    },
    {
      nome: 'cartao seguido de validade em dois grupos curtos',
      entrada: 'cartao 4111 1111 1111 1111 12 26',
      esperado: 'cartao **** **** **** 1111 12 26',
    },
    {
      nome: 'cartao de 15 digitos seguido de outro numero',
      entrada: '378282246310005 1234',
      esperado: '*** **** **** 0005 1234',
    },
    {
      nome: 'id colado antes do cartao nao esconde o cartao',
      entrada: '1234 4111 1111 1111 1111',
      esperado: '1234 **** **** **** 1111',
    },
    {
      nome: 'id de tamanho fora de grupo antes do cartao nao esconde o cartao',
      entrada: 'id 1234567 4111111111111111',
      esperado: 'id 1234567 **** **** **** 1111',
    },
    {
      // Sem achar o cartao, o telefone lia '5555 5555 5555' como +55 (55) 5555-5555 e
      // deixava o resto do cartao na tela.
      nome: 'cartao que comeca em 55 nao vira telefone',
      entrada: '5555 5555 5555 4444 737',
      esperado: '**** **** **** 4444 737',
    },
    {
      nome: 'grupo fora do tamanho de cartao nao forma cartao',
      entrada: 'cartao 4111 11111111 1111',
      esperado: 'cartao 4111 11111111 1111',
    },
    {
      // Passa no Luhn, mas nenhuma bandeira emite nessa faixa: id numerico, nao cartao.
      nome: 'numero longo que nao e cartao fica intacto',
      entrada: 'id 9876543210987658',
      esperado: 'id 9876543210987658',
    },
    {
      nome: 'timestamp em milissegundos fica intacto',
      entrada: 'ts 1753970591220',
      esperado: 'ts 1753970591220',
    },
    {
      nome: 'timestamp em segundos fica intacto',
      entrada: 'ts 1753970591',
      esperado: 'ts 1753970591',
    },
    {
      nome: 'celular com pontuacao',
      entrada: 'tel (11) 98765-4321',
      esperado: 'tel (11) *****-4321',
    },
    {
      nome: 'celular sem pontuacao',
      entrada: 'tel 11987654321',
      esperado: 'tel (11) *****-4321',
    },
    {
      nome: 'celular com codigo do pais',
      entrada: 'tel +55 11 98765-4321',
      esperado: 'tel +55 (11) *****-4321',
    },
    {
      nome: 'celular com codigo do pais sem pontuacao',
      entrada: '+5511987654321',
      esperado: '+55 (11) *****-4321',
    },
    {
      nome: 'fixo com pontuacao',
      entrada: 'tel (11) 3333-4444',
      esperado: 'tel (11) ****-4444',
    },
    {
      nome: 'fixo sem pontuacao fica intacto de proposito',
      entrada: 'tel 1133334444',
      esperado: 'tel 1133334444',
    },
    {
      nome: 'DDD inexistente nao e telefone',
      entrada: 'tel (20) 98765-4321',
      esperado: 'tel (20) 98765-4321',
    },
    {
      nome: 'e-mail preserva o dominio',
      entrada: 'joao.silva@empresa.com.br',
      esperado: 'j***@empresa.com.br',
    },
    {
      nome: 'e-mail de uma letra nao mostra a letra',
      entrada: 'a@dominio.com.br',
      esperado: '***@dominio.com.br',
    },
    {
      nome: 'e-mail em maiuscula',
      entrada: 'Contato: JOAO@EMPRESA.COM',
      esperado: 'Contato: J***@EMPRESA.COM',
    },
    {
      nome: 'e-mail ganha do CPF quando o documento esta no endereco',
      entrada: '11144477735@empresa.com.br',
      esperado: '1***@empresa.com.br',
    },
    {
      nome: 'varios PII na mesma string',
      entrada:
        'Cliente joao.silva@empresa.com.br, CPF 111.444.777-35, ' +
        'tel (11) 98765-4321, cartao 4111 1111 1111 1111',
      esperado:
        'Cliente j***@empresa.com.br, CPF ***.***.777-35, ' +
        'tel (11) *****-4321, cartao **** **** **** 1111',
    },
    {
      nome: 'string sem PII sai identica',
      entrada: 'Pedido aprovado sem pendencia, run exec_88213 em 2026-07-27T14:03:11.220Z',
      esperado: 'Pedido aprovado sem pendencia, run exec_88213 em 2026-07-27T14:03:11.220Z',
    },
    {
      nome: 'string vazia',
      entrada: '',
      esperado: '',
    },
  ];

  for (const { nome, entrada, esperado } of casos) {
    it(nome, () => {
      expect(maskText(entrada)).toBe(esperado);
    });
  }

  // Payload de agente traz string longa sem dado pessoal nenhum (log, base64, corrida de
  // digitos). O custo tem que crescer junto com o tamanho, nunca com o quadrado dele. O
  // limite de tempo e a assercao: a versao quadratica levava mais de dez segundos aqui.
  it.each([
    ['texto longo sem arroba', 'a'.repeat(100_000)],
    ['corrida solida de digitos', '1'.repeat(100_000)],
    ['muitos grupos curtos de digitos', '1234 '.repeat(20_000)],
  ])(
    '%s nao trava o mascaramento',
    (_nome, entrada) => {
      expect(maskText(entrada)).toBe(entrada);
    },
    2_000,
  );
});

describe('maskPii', () => {
  it('percorre JSON aninhado preservando a estrutura', () => {
    const payload = {
      input: 'Meu CPF e 111.444.777-35',
      contato: {
        email: 'joao.silva@empresa.com.br',
        telefone: '(11) 98765-4321',
      },
      metadata: { runId: 'exec_88213', tentativas: 2 },
    };

    expect(maskPii(payload)).toEqual({
      input: 'Meu CPF e ***.***.777-35',
      contato: {
        email: 'j***@empresa.com.br',
        telefone: '(11) *****-4321',
      },
      metadata: { runId: 'exec_88213', tentativas: 2 },
    });
  });

  it('mascara dentro de array, inclusive aninhado', () => {
    expect(maskPii(['CPF 11144477735', ['cartao 4111111111111111'], 42])).toEqual([
      'CPF ***.***.777-35',
      ['cartao **** **** **** 1111'],
      42,
    ]);
  });

  it.each([
    ['numero', 11144477735],
    ['booleano', true],
    ['nulo', null],
    ['indefinido', undefined],
  ])('%s passa intacto', (_nome, valor) => {
    expect(maskPii(valor)).toBe(valor);
  });

  it('nao mexe na chave do objeto, so no conteudo', () => {
    expect(maskPii({ 'joao@empresa.com.br': 'CPF 11144477735' })).toEqual({
      'joao@empresa.com.br': 'CPF ***.***.777-35',
    });
  });

  it('nao muda o payload original', () => {
    const payload = { input: 'CPF 11144477735' };

    maskPii(payload);

    expect(payload.input).toBe('CPF 11144477735');
  });
});

describe('applyPayloadMode', () => {
  const payload = { input: 'CPF 111.444.777-35, tel (11) 98765-4321' };

  it('none nao persiste payload nenhum', () => {
    expect(applyPayloadMode(payload, 'none')).toEqual({ mode: 'none', persist: false });
  });

  it('masked persiste o payload mascarado', () => {
    expect(applyPayloadMode(payload, 'masked')).toEqual({
      mode: 'masked',
      persist: true,
      payload: { input: 'CPF ***.***.777-35, tel (11) *****-4321' },
    });
  });

  it('full persiste o payload como veio', () => {
    const decision = applyPayloadMode(payload, 'full');

    expect(decision.persist).toBe(true);
    expect(decision).toEqual({ mode: 'full', persist: true, payload });
  });
});

describe('isPayloadMode', () => {
  it.each([
    ['none', true],
    ['masked', true],
    ['full', true],
    ['None', false],
    ['', false],
    [42, false],
    [null, false],
  ])('%s -> %s', (value, esperado) => {
    expect(isPayloadMode(value)).toBe(esperado);
  });

  it('estreita o tipo para PayloadMode', () => {
    const bruto: unknown = 'masked';

    if (!isPayloadMode(bruto)) {
      throw new Error('modo deveria ser valido');
    }

    const modo: PayloadMode = bruto;

    expect(modo).toBe('masked');
  });
});

describe('maskPii, teto de profundidade', () => {
  function aninhar(niveis: number): unknown {
    let atual: unknown = 'cpf 111.444.777-35';

    for (let i = 0; i < niveis; i += 1) {
      atual = [atual];
    }

    return atual;
  }

  it('nao estoura a pilha com aninhamento que derrubaria a recursao sem teto', () => {
    // Sem o teto isto lancava RangeError. Dez mil niveis cabem em poucos kilobytes de
    // corpo, entao seria negacao de servico por um evento pequeno.
    expect(() => maskPii(aninhar(10_000))).not.toThrow();
  });

  it('mascara normalmente abaixo do teto', () => {
    let atual = maskPii(aninhar(10));

    for (let i = 0; i < 10; i += 1) {
      atual = (atual as unknown[])[0];
    }

    expect(atual).toBe('cpf ***.***.777-35');
  });

  it('corta de forma visivel em vez de silenciosa', () => {
    let atual = maskPii(aninhar(MAX_MASK_DEPTH + 50));

    for (let i = 0; i < MAX_MASK_DEPTH; i += 1) {
      atual = (atual as unknown[])[0];
    }

    expect(atual).toBe(DEPTH_LIMIT_PLACEHOLDER);
  });

  it('objeto profundo tambem e cortado, nao so array', () => {
    let alvo: Record<string, unknown> = { fim: 'cpf 111.444.777-35' };

    for (let i = 0; i < MAX_MASK_DEPTH + 10; i += 1) {
      alvo = { dentro: alvo };
    }

    expect(() => maskPii(alvo)).not.toThrow();
  });
});
