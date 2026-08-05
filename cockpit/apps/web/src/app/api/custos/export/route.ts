import { redirect } from 'next/navigation';
import type { NextRequest } from 'next/server';
import { resolvePortalSession } from '@/server/portal-session';
import { buildCostReport } from '@/lib/cost-report';
import { parseCostFilters, parseExportFormat, type ExportFormat } from '@/lib/cost-filters';
import { buildCostCsv } from '@/server/costs/csv';
import { buildCostPdf } from '@/server/costs/pdf';

/**
 * Export do relatorio de custos em CSV e em PDF.
 *
 * O caminho e uma rota de servidor, e nao um botao que monta o arquivo no navegador, por
 * tres motivos: o dado nunca precisa atravessar para o cliente, o filtro fica no
 * endereco e portanto o link e compartilhavel, e a extracao passa pela mesma sessao e
 * pela mesma permissao que a tela.
 *
 * A garantia central do PR mora em duas linhas deste arquivo: os filtros saem de
 * `parseCostFilters`, o mesmo parser da tela, e o dado sai de `portal.costsExport`, que
 * chama `getCostBreakdown` com o mesmo recorte de `portal.costs`. Nao existe consulta
 * propria do export.
 */

/**
 * Node, e nao Edge.
 *
 * `pdf-lib` monta o documento em `Uint8Array` e usa APIs que o runtime Edge nao oferece
 * por completo. A montagem tambem e trabalho de CPU, que nao pertence a borda.
 */
export const runtime = 'nodejs';

/** Nenhum export e cacheavel: o conteudo depende da sessao e do tenant do ator. */
export const dynamic = 'force-dynamic';

const TIPOS: Readonly<Record<ExportFormat, string>> = {
  csv: 'text/csv; charset=utf-8',
  pdf: 'application/pdf',
};

export async function GET(request: NextRequest): Promise<Response> {
  const formato = parseExportFormat(request.nextUrl.searchParams.get('formato') ?? undefined);

  if (formato === null) {
    return new Response('Formato de export invalido. Use csv ou pdf.', {
      status: 400,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }

  const session = await resolvePortalSession();

  if (session === 'sem-login') {
    // Redireciona em vez de responder 401 porque este endereco chega por clique num
    // link: quem perdeu a sessao precisa da tela de login, e nao de um texto de erro.
    redirect('/login');
  }

  if (session === 'sem-membership') {
    return new Response(
      'Sua conta ainda nao esta vinculada a nenhuma empresa, entao nao ha custo a exportar.',
      { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } },
    );
  }

  const filtros = parseCostFilters(Object.fromEntries(request.nextUrl.searchParams.entries()));

  const [breakdown, agentes] = await Promise.all([
    session.caller.portal.costsExport({
      days: filtros.days,
      agentId: filtros.agentId,
      months: filtros.months,
      format: formato,
    }),
    session.caller.portal.agents({ days: filtros.days }),
  ]);

  const agente =
    filtros.agentId === null ? null : agentes.find((linha) => linha.id === filtros.agentId);

  const report = buildCostReport({
    breakdown,
    days: filtros.days,
    agentLabel: agente === null || agente === undefined ? null : (agente.name ?? agente.key),
    generatedAt: new Date(),
  });

  const nome = nomeDoArquivo(breakdown.filters.from, breakdown.filters.to, formato);

  if (formato === 'csv') {
    return new Response(buildCostCsv(report), {
      headers: {
        'content-type': TIPOS.csv,
        'content-disposition': `attachment; filename="${nome}"`,
        'cache-control': 'no-store',
      },
    });
  }

  const pdf = await buildCostPdf(report);

  // O corpo vai como `ArrayBuffer` proprio, e nao como a view do `Uint8Array`, porque uma
  // view sobre buffer compartilhado poderia carregar bytes vizinhos.
  return new Response(pdf.slice().buffer as ArrayBuffer, {
    headers: {
      'content-type': TIPOS.pdf,
      'content-disposition': `attachment; filename="${nome}"`,
      'cache-control': 'no-store',
    },
  });
}

/**
 * Nome do arquivo com o recorte embutido.
 *
 * Quem baixa o relatorio de tres periodos diferentes na mesma pasta precisa distinguir os
 * arquivos sem abrir. As datas saem em UTC, iguais as do cabecalho do relatorio, para o
 * nome nao contar uma janela diferente da que esta dentro.
 */
function nomeDoArquivo(from: Date, to: Date, formato: ExportFormat): string {
  const inicio = from.toISOString().slice(0, 10);
  const fim = new Date(to.getTime() - 1).toISOString().slice(0, 10);

  return `custos-${inicio}-a-${fim}.${formato}`;
}
