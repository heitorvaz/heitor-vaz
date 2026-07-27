import { describe, expect, it } from 'vitest';
import { CONNECTOR_CAPABILITIES } from './index';

describe('CONNECTOR_CAPABILITIES', () => {
  it('cobre as quatro capacidades da matriz da arquitetura', () => {
    expect([...CONNECTOR_CAPABILITIES]).toEqual(['telemetry', 'pause', 'resume', 'budget_enforce']);
  });
});
