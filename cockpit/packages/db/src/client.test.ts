import { describe, expect, it } from 'vitest';
import { __testing } from './client';

const { usaPoolerDeTransacao } = __testing;

/**
 * A regra decide se o statement preparado fica ligado.
 *
 * Errar para o lado do "ligado" num pooler de transacao produz falha intermitente em
 * producao, dependente de carga, com a mensagem "prepared statement does not exist".
 * Errar para o lado do "desligado" fora do pooler custa desempenho e mais nada. Por
 * isso o teste cobre os dois lados, e nao so o caminho feliz.
 */
describe('deteccao de pooler em modo transacao', () => {
  it('reconhece a porta 6543 do pooler do Supabase', () => {
    expect(
      usaPoolerDeTransacao(
        'postgresql://postgres.abc:senha@aws-0-sa-east-1.pooler.supabase.com:6543/postgres',
      ),
    ).toBe(true);
  });

  it('reconhece o parametro pgbouncer=true em qualquer porta', () => {
    expect(usaPoolerDeTransacao('postgresql://u:p@host:5432/db?pgbouncer=true')).toBe(true);
  });

  it('mantem statement preparado na conexao direta', () => {
    // Porta 5432 do proprio Postgres, e tambem o pooler em modo sessao, que mantem a
    // conexao pela sessao inteira e por isso nao tem o problema.
    expect(usaPoolerDeTransacao('postgresql://u:p@db.abc.supabase.co:5432/postgres')).toBe(false);
    expect(usaPoolerDeTransacao('postgresql://cockpit:cockpit@localhost:5432/cockpit')).toBe(false);
  });

  it('url malformada nao derruba a criacao da conexao', () => {
    // Se a URL for invalida, quem reclama e o driver, com mensagem propria. Esta
    // funcao nao pode lancar antes disso e trocar um erro claro por um obscuro.
    expect(usaPoolerDeTransacao('isto-nao-e-uma-url')).toBe(false);
  });

  it('pgbouncer=false nao desliga statement preparado', () => {
    expect(usaPoolerDeTransacao('postgresql://u:p@host:5432/db?pgbouncer=false')).toBe(false);
  });
});
