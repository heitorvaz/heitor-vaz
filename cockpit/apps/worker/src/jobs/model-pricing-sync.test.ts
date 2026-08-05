import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MODEL_PRICING_SOURCE_URL,
  parseLiteLlmCatalog,
  resolveSourceUrl,
  syncModelPricingCatalog,
  type ParsedPriceSource,
} from './model-pricing-sync';

/**
 * Leitura da fonte externa, sem rede e sem banco.
 *
 * A fixture e o formato real do catalogo publico do LiteLLM, com as entradas reais que
 * importam (chat, embedding, imagem, audio) e as entradas de borda que o job precisa
 * recusar. Nenhum teste daqui chama a internet: `fetch` e injetado.
 */

const fixturePath = fileURLToPath(new URL('./fixtures/litellm-sample.json', import.meta.url));

async function lerFixture(): Promise<ParsedPriceSource> {
  return parseLiteLlmCatalog(JSON.parse(await readFile(fixturePath, 'utf8')));
}

function precoDe(fonte: ParsedPriceSource, model: string) {
  return fonte.prices.find((preco) => preco.model === model);
}

function motivoDe(fonte: ParsedPriceSource, model: string) {
  return fonte.skipped.find((linha) => linha.model === model)?.reason;
}

describe('leitura do catalogo do LiteLLM', () => {
  it('converte tarifa por token para tarifa por milhao sem passar por ponto flutuante', async () => {
    const fonte = await lerFixture();

    // 4e-7 por token sao exatamente 0,40 por milhao. Em ponto flutuante a mesma conta
    // devolve 0.4000000000000001, e esse numero viraria preco de tabela.
    expect(precoDe(fonte, 'gpt-4.1-mini')).toEqual({
      provider: 'openai',
      model: 'gpt-4.1-mini',
      inputPer1m: '0.400000',
      outputPer1m: '1.600000',
      cachedInputPer1m: '0.100000',
    });

    expect(precoDe(fonte, 'gpt-4')?.inputPer1m).toBe('30.000000');
    expect(precoDe(fonte, 'claude-3-5-sonnet-20240620')?.outputPer1m).toBe('15.000000');
  });

  it('tarifa de cache ausente vira nulo, e nao zero', async () => {
    const fonte = await lerFixture();

    // Nulo significa que o provedor nao publica tarifa de cache, e o motor cobra o token
    // servido do cache como entrada cheia. Zero significaria cache de graca.
    expect(precoDe(fonte, 'gpt-4')?.cachedInputPer1m).toBeNull();
  });

  it('modelo gratuito entra com zero, porque o zero e afirmacao da fonte', async () => {
    const fonte = await lerFixture();

    expect(precoDe(fonte, 'modelo-gratuito')).toMatchObject({
      inputPer1m: '0.000000',
      outputPer1m: '0.000000',
    });
  });

  it('descarta entrada cuja tarifa nao e por token, e diz o motivo', async () => {
    const fonte = await lerFixture();

    expect(motivoDe(fonte, 'dall-e-3')).toBe('unsupported_mode');
    expect(motivoDe(fonte, 'whisper-1')).toBe('unsupported_mode');
    // Embedding tem tarifa por token de entrada e a fonte declara a de saida, entao entra.
    expect(precoDe(fonte, 'text-embedding-3-small')?.inputPer1m).toBe('0.020000');
  });

  it('descarta tarifa positiva que arredondaria para zero na escala do catalogo', async () => {
    const fonte = await lerFixture();

    // Gravar zero aqui transformaria custo desconhecido em afirmacao de custo nulo, e
    // ainda tiraria o modelo da fila do console sem ninguem ter decidido nada.
    expect(motivoDe(fonte, 'modelo-tarifa-microscopica')).toBe('rate_below_scale');
    expect(precoDe(fonte, 'modelo-tarifa-microscopica')).toBeUndefined();
  });

  it('descarta entrada sem tarifa de saida, sem provedor e com tarifa negativa', async () => {
    const fonte = await lerFixture();

    expect(motivoDe(fonte, 'modelo-sem-tarifa-de-saida')).toBe('missing_rate');
    expect(motivoDe(fonte, 'modelo-sem-provedor')).toBe('incomplete_identity');
    expect(motivoDe(fonte, 'modelo-com-tarifa-negativa')).toBe('invalid_rate');
  });

  it('ignora a entrada de documentacao da propria fonte', async () => {
    const fonte = await lerFixture();

    expect(fonte.prices.map((preco) => preco.model)).not.toContain('sample_spec');
    expect(fonte.skipped.map((linha) => linha.model)).not.toContain('sample_spec');
  });

  it('recusa documento que nao e objeto', () => {
    expect(() => parseLiteLlmCatalog([1, 2, 3])).toThrow(TypeError);
    expect(() => parseLiteLlmCatalog('gpt-4')).toThrow(TypeError);
    expect(() => parseLiteLlmCatalog(null)).toThrow(TypeError);
  });
});

describe('endereco da fonte', () => {
  it('prefere o argumento, depois o ambiente, e so entao o padrao publico', () => {
    const anterior = process.env['MODEL_PRICING_SOURCE_URL'];

    try {
      delete process.env['MODEL_PRICING_SOURCE_URL'];
      expect(resolveSourceUrl()).toBe(DEFAULT_MODEL_PRICING_SOURCE_URL);

      process.env['MODEL_PRICING_SOURCE_URL'] = 'https://espelho.exemplo/precos.json';
      expect(resolveSourceUrl()).toBe('https://espelho.exemplo/precos.json');
      expect(resolveSourceUrl('https://outro.exemplo/precos.json')).toBe(
        'https://outro.exemplo/precos.json',
      );

      // Valor em branco no ambiente nao pode desligar o job em silencio.
      process.env['MODEL_PRICING_SOURCE_URL'] = '   ';
      expect(resolveSourceUrl()).toBe(DEFAULT_MODEL_PRICING_SOURCE_URL);
    } finally {
      if (anterior === undefined) {
        delete process.env['MODEL_PRICING_SOURCE_URL'];
      } else {
        process.env['MODEL_PRICING_SOURCE_URL'] = anterior;
      }
    }
  });
});

describe('falha da fonte externa', () => {
  it('resposta com erro interrompe o job antes de qualquer escrita', async () => {
    const respostaRuim = (async () =>
      new Response('nao encontrado', { status: 404 })) as unknown as typeof globalThis.fetch;

    await expect(
      syncModelPricingCatalog(
        // O `sql` nunca e usado: a falha acontece antes de tocar o banco, e e isso que o
        // teste prova ao passar um objeto que quebraria se fosse consultado.
        { sql: null as never, fetch: respostaRuim },
        { sourceUrl: 'https://exemplo.invalido/precos.json' },
      ),
    ).rejects.toThrow('respondeu 404');
  });

  it('fonte sem nenhuma tarifa utilizavel nao escreve nada e avisa', async () => {
    const avisos: string[] = [];
    const resposta = (async () =>
      new Response(
        JSON.stringify({ 'so-imagem': { litellm_provider: 'x', mode: 'image_generation' } }),
        {
          status: 200,
        },
      )) as unknown as typeof globalThis.fetch;

    const resultado = await syncModelPricingCatalog(
      { sql: null as never, fetch: resposta },
      {
        sourceUrl: 'https://exemplo.invalido/precos.json',
        warn: (message) => avisos.push(message),
      },
    );

    expect(resultado.created).toHaveLength(0);
    expect(resultado.eligible).toBe(0);
    expect(resultado.skipped).toHaveLength(1);
    expect(avisos[0]).toContain('nenhuma tarifa utilizavel');
  });
});
