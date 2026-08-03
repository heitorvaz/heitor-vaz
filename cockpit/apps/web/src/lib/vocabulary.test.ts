import { describe, expect, it } from 'vitest';
import {
  agentStatusLabel,
  channelLabel,
  platformLabel,
  pricingSourceLabel,
  runStatusLabel,
  spanTypeLabel,
} from './vocabulary';

/**
 * O vocabulario precisa aguentar valor que ele nunca viu.
 *
 * Canal e texto livre no evento canonico, e o enum de plataforma cresce a cada
 * conector novo. Uma tabela de rotulos que devolve `undefined` para valor desconhecido
 * quebra a tela em producao no dia em que um cliente manda um canal novo, e esse dia
 * chega. Por isso o fallback e testado, e nao apenas escrito.
 */

describe('valores desconhecidos', () => {
  it('canal novo aparece cru em vez de quebrar', () => {
    expect(channelLabel('telegram')).toBe('telegram');
    expect(channelLabel('whatsapp')).toBe('WhatsApp');
  });

  it('canal ausente ou vazio tem rotulo proprio', () => {
    expect(channelLabel(null)).toBe('sem canal');
    expect(channelLabel('   ')).toBe('sem canal');
  });

  it('plataforma, status e tipo de passo desconhecidos caem no valor cru', () => {
    expect(platformLabel('plataforma-nova')).toBe('plataforma-nova');
    expect(spanTypeLabel('embedding')).toBe('embedding');
    expect(runStatusLabel('desconhecido').label).toBe('desconhecido');
    expect(agentStatusLabel('desconhecido').label).toBe('desconhecido');
  });
});

describe('tons de estado', () => {
  it('os cinco estados de execucao cabem em quatro tons, sem cor por estado', () => {
    const tons = new Set(
      ['running', 'success', 'error', 'timeout', 'cancelled'].map(
        (status) => runStatusLabel(status).tone,
      ),
    );

    // Cinco estados de execucao mais quatro de agente e onde nasce proliferacao de cor
    // sem sistema (DESIGN_BRIEF.md secao 11). O teto de quatro tons e a regra.
    expect(tons.size).toBeLessThanOrEqual(4);
  });

  it('erro e tempo esgotado compartilham o tom critico', () => {
    expect(runStatusLabel('error').tone).toBe('critico');
    expect(runStatusLabel('timeout').tone).toBe('critico');
  });

  it('agente descoberto pede acao e por isso nao e neutro', () => {
    // `discovered` e o unico status de agente que exige alguem fazer alguma coisa.
    // Tratar como neutro esconderia trabalho pendente no meio da lista.
    expect(agentStatusLabel('discovered').tone).toBe('atencao');
    expect(agentStatusLabel('active').tone).toBe('positivo');
  });
});

describe('origem do preco', () => {
  it('modelo sem preco e sinalizado como algo a resolver, nao como falha', () => {
    const unpriced = pricingSourceLabel('unpriced');

    expect(unpriced.tone).toBe('atencao');
    expect(unpriced.label).toContain('sem preco');
  });

  it('custo calculado e custo informado sao neutros', () => {
    expect(pricingSourceLabel('catalog').tone).toBe('neutro');
    expect(pricingSourceLabel('event').tone).toBe('neutro');
  });
});
