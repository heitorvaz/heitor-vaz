import { describe, expect, it } from 'vitest';
import {
  CUSTO_DESCONHECIDO,
  estaSilencioso,
  formatBrl,
  formatDuration,
  formatMonthLabel,
  formatSince,
  formatSuccessRate,
  formatTokens,
  formatUsd,
} from './format';

/**
 * O que estes testes protegem nao e a formatacao bonita, e a regra 9 do CLAUDE.md:
 * dado que nao existe nunca vira numero inventado.
 *
 * A armadilha aqui e especifica: `Number(null)` e 0 em JavaScript, e
 * `Intl.NumberFormat` formata 0 sem reclamar. Ou seja, o caminho de um custo nulo
 * virar "US$ 0,00" na tela e uma coercao silenciosa, sem erro em lugar nenhum. E por
 * isso que existe teste afirmando o contrario, e nao apenas a leitura do codigo.
 */

describe('custo', () => {
  it('custo nulo nao vira zero formatado', () => {
    expect(formatUsd(null)).toBe(CUSTO_DESCONHECIDO);
    expect(formatBrl(null)).toBe(CUSTO_DESCONHECIDO);

    // A afirmacao que realmente importa: o rotulo de desconhecido nao pode ser
    // confundido com o de zero em nenhuma das duas moedas.
    expect(formatUsd(null)).not.toBe(formatUsd('0'));
    expect(formatBrl(null)).not.toBe(formatBrl('0'));
  });

  it('custo zero de verdade continua sendo mostrado como zero', () => {
    // Zero legitimo existe: passo que nao consome token. Ele nao pode ser escondido
    // atras do rotulo de desconhecido, senao a distincao perde o sentido.
    expect(formatUsd('0')).toContain('0,00');
    expect(formatUsd('0')).not.toContain(CUSTO_DESCONHECIDO);
  });

  it('custo de execucao unitaria nao arredonda para zero', () => {
    // Custo por run mora na quarta casa. Arredondar para centavos mostraria
    // "US$ 0,00" para praticamente toda execucao, que e o mesmo dano de inventar zero.
    const formatado = formatUsd('0.001446');

    expect(formatado).toContain('0,001446');
    expect(formatado).not.toBe(formatUsd('0'));
  });

  it('custo acima de um centavo usa duas casas', () => {
    expect(formatUsd('41.203000')).toContain('41,20');
  });
});

describe('taxa de sucesso', () => {
  it('marca como nao confiavel a amostra pequena', () => {
    // 100% em tres execucoes e ruido. O numero existe, mas afirmar qualidade com ele
    // seria transformar ruido em fato (DESIGN_BRIEF.md secao 6).
    const pequena = formatSuccessRate(3, 3);

    expect(pequena.text).toBe('100%');
    expect(pequena.confiavel).toBe(false);
  });

  it('marca como confiavel a partir do piso de amostra', () => {
    expect(formatSuccessRate(20, 20).confiavel).toBe(true);
  });

  it('sem execucao nenhuma nao devolve 0% nem 100%', () => {
    const vazio = formatSuccessRate(0, 0);

    expect(vazio.text).toBe('sem execucao');
    expect(vazio.confiavel).toBe(false);
  });
});

describe('duracao', () => {
  it('mantem milissegundo abaixo de um segundo', () => {
    expect(formatDuration(412)).toBe('412 ms');
  });

  it('usa segundos e minutos conforme a ordem de grandeza', () => {
    expect(formatDuration(9_120)).toBe('9,1 s');
    expect(formatDuration(125_000)).toBe('2 min 5 s');
  });

  it('duracao ausente nao vira zero', () => {
    expect(formatDuration(null)).toBe('sem duracao');
  });
});

describe('tempo desde a ultima execucao', () => {
  const agora = new Date('2026-08-03T12:00:00.000Z');

  it('nunca executou e diferente de executou agora ha pouco', () => {
    expect(formatSince(null, agora)).toBe('nunca executou');
    expect(formatSince(new Date('2026-08-03T11:59:40.000Z'), agora)).toBe('agora ha pouco');
  });

  it('conta em minutos, horas e dias', () => {
    expect(formatSince(new Date('2026-08-03T11:30:00.000Z'), agora)).toBe('ha 30 min');
    expect(formatSince(new Date('2026-08-03T06:00:00.000Z'), agora)).toBe('ha 6 h');
    expect(formatSince(new Date('2026-08-01T12:00:00.000Z'), agora)).toBe('ha 2 dias');
  });

  it('silencio comeca depois de 48 horas', () => {
    expect(estaSilencioso(new Date('2026-08-02T12:00:00.000Z'), agora)).toBe(false);
    expect(estaSilencioso(new Date('2026-08-01T11:00:00.000Z'), agora)).toBe(true);
  });

  it('agente que nunca executou nao e classificado como silencioso', () => {
    // Ele nao parou: nunca comecou. Sao situacoes diferentes e pedem textos
    // diferentes na lista de agentes.
    expect(estaSilencioso(null, agora)).toBe(false);
  });
});

describe('tokens', () => {
  it('abrevia por ordem de grandeza sem perder a escala', () => {
    expect(formatTokens(840)).toBe('840');
    expect(formatTokens(2_140)).toBe('2,1 mil');
    expect(formatTokens(3_400_000)).toBe('3,4 mi');
  });
});

describe('mes do comparativo', () => {
  it('exibe o mes em UTC sem o fuso empurrar para o mes vizinho', () => {
    expect(formatMonthLabel('2026-01')).toBe('01/2026');
    expect(formatMonthLabel('2026-12')).toBe('12/2026');
  });

  it('devolve o valor cru quando ele nao e um mes, em vez de mostrar NaN', () => {
    expect(formatMonthLabel('mes-que-vem')).toBe('mes-que-vem');
    expect(formatMonthLabel('2026')).toBe('2026');
  });
});
