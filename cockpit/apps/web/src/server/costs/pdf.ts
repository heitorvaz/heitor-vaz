import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type { CostReport, CostReportSection } from '@/lib/cost-report';

/**
 * PDF do relatorio de custos.
 *
 * A biblioteca e `pdf-lib`: JavaScript puro, sem binario nativo e sem navegador sem
 * cabeca. Isso importa porque a rota roda em funcao serverless na Vercel, onde subir um
 * Chromium por download custa segundos de arranque e dezenas de megabytes de pacote.
 *
 * A consequencia esta assumida: **este PDF nao e uma foto da tela.** Ele nao tem o
 * grafico e nao tem a tipografia do portal. Ele e um relatorio tabular com exatamente os
 * mesmos numeros, gerados pela mesma leitura e pelo mesmo `CostReport` que o CSV usa. Um
 * PDF que tentasse imitar a tela e chegasse perto ficaria pior nas duas pontas: nem
 * fiel, nem legivel impresso.
 *
 * As fontes sao as padrao do PDF (Helvetica), que nao carregam arquivo nenhum e por isso
 * so escrevem o repertorio WinAnsi. Nome de agente vem do cliente e pode ter qualquer
 * caractere, entao todo texto passa por `paraWinAnsi` antes de ser desenhado: sem isso a
 * biblioteca lanca no meio da geracao e o cliente recebe erro em vez de relatorio.
 */

/** A4 deitado, em pontos. Tabela de nove colunas nao cabe em pagina em pe. */
const PAGE_WIDTH = 842;
const PAGE_HEIGHT = 595;
const MARGIN = 36;
const TITLE_SIZE = 15;
const CONTEXT_SIZE = 8;
const SECTION_SIZE = 11;
const BODY_SIZE = 7.5;
const ROW_HEIGHT = 13;
const HEADER_HEIGHT = 15;

const INK = rgb(0.09, 0.09, 0.11);
const MUTED = rgb(0.42, 0.42, 0.47);
const RULE = rgb(0.82, 0.82, 0.85);

/**
 * Reduz um texto ao repertorio que a fonte padrao sabe escrever.
 *
 * A ordem importa. Primeiro tenta-se preservar o caractere quando ele ja cabe em WinAnsi,
 * que e o caso de todo acento do portugues. So o que sobra e decomposto para tirar o
 * diacritico, e o que ainda assim nao couber vira `?`, porque perder um caractere e
 * melhor do que perder o relatorio inteiro.
 */
export function paraWinAnsi(texto: string): string {
  let resultado = '';

  for (const char of texto.normalize('NFC')) {
    const code = char.codePointAt(0) ?? 0;

    if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff)) {
      resultado += char;
      continue;
    }

    const semAcento = char.normalize('NFD').replace(/[̀-ͯ]/g, '');
    const codeSemAcento = semAcento.codePointAt(0) ?? 0;

    resultado +=
      semAcento.length > 0 && codeSemAcento >= 0x20 && codeSemAcento <= 0x7e ? semAcento : '?';
  }

  return resultado;
}

interface Cursor {
  page: PDFPage;
  y: number;
}

interface Fontes {
  readonly regular: PDFFont;
  readonly bold: PDFFont;
}

/**
 * Trunca preservando o comeco do texto.
 *
 * Coluna estourada empurraria a vizinha e a tabela inteira sairia desalinhada. O corte
 * fica visivel com reticencias em vez de silencioso, para ninguem confundir nome cortado
 * com nome curto.
 */
function truncar(font: PDFFont, texto: string, size: number, maxWidth: number): string {
  if (font.widthOfTextAtSize(texto, size) <= maxWidth) {
    return texto;
  }

  let corte = texto;

  while (corte.length > 1 && font.widthOfTextAtSize(`${corte}...`, size) > maxWidth) {
    corte = corte.slice(0, -1);
  }

  return `${corte}...`;
}

/**
 * Larguras de coluna proporcionais ao conteudo mais largo de cada uma.
 *
 * Coluna de largura igual desperdicaria metade da pagina numa coluna de contagem e
 * espremeria a de nome de agente, que e a unica que o leitor precisa ler por inteiro.
 */
function larguras(fontes: Fontes, secao: CostReportSection, disponivel: number): number[] {
  const naturais = secao.columns.map((coluna, indice) => {
    const cabecalho = fontes.bold.widthOfTextAtSize(paraWinAnsi(coluna), BODY_SIZE);
    const corpo = secao.rows.reduce((maior, row) => {
      const celula = paraWinAnsi(row[indice] ?? '');

      return Math.max(maior, fontes.regular.widthOfTextAtSize(celula, BODY_SIZE));
    }, 0);

    return Math.max(cabecalho, corpo) + 10;
  });

  const total = naturais.reduce((soma, largura) => soma + largura, 0);

  if (total <= disponivel) {
    return naturais;
  }

  const fator = disponivel / total;

  return naturais.map((largura) => largura * fator);
}

function novaPagina(doc: PDFDocument): Cursor {
  return { page: doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]), y: PAGE_HEIGHT - MARGIN };
}

function garantirEspaco(doc: PDFDocument, cursor: Cursor, altura: number): void {
  if (cursor.y - altura < MARGIN) {
    const proxima = novaPagina(doc);
    cursor.page = proxima.page;
    cursor.y = proxima.y;
  }
}

export async function buildCostPdf(report: CostReport): Promise<Uint8Array> {
  const doc = await PDFDocument.create();

  doc.setTitle(paraWinAnsi(report.title));
  doc.setProducer('cockpit');

  const fontes: Fontes = {
    regular: await doc.embedFont(StandardFonts.Helvetica),
    bold: await doc.embedFont(StandardFonts.HelveticaBold),
  };

  const cursor = novaPagina(doc);
  const disponivel = PAGE_WIDTH - MARGIN * 2;

  cursor.y -= TITLE_SIZE;
  cursor.page.drawText(paraWinAnsi(report.title), {
    x: MARGIN,
    y: cursor.y,
    size: TITLE_SIZE,
    font: fontes.bold,
    color: INK,
  });
  cursor.y -= 8;

  for (const contexto of report.context) {
    cursor.y -= CONTEXT_SIZE + 3;
    cursor.page.drawText(truncar(fontes.regular, paraWinAnsi(contexto), CONTEXT_SIZE, disponivel), {
      x: MARGIN,
      y: cursor.y,
      size: CONTEXT_SIZE,
      font: fontes.regular,
      color: MUTED,
    });
  }

  for (const secao of report.sections) {
    desenharSecao(doc, cursor, fontes, secao, disponivel);
  }

  return doc.save();
}

function desenharSecao(
  doc: PDFDocument,
  cursor: Cursor,
  fontes: Fontes,
  secao: CostReportSection,
  disponivel: number,
): void {
  // Titulo de secao sozinho no pe da pagina e orfao: ele so entra quando cabe junto do
  // cabecalho e de pelo menos uma linha.
  garantirEspaco(doc, cursor, SECTION_SIZE + HEADER_HEIGHT + ROW_HEIGHT + 24);

  cursor.y -= 22;
  cursor.page.drawText(paraWinAnsi(secao.title), {
    x: MARGIN,
    y: cursor.y,
    size: SECTION_SIZE,
    font: fontes.bold,
    color: INK,
  });
  cursor.y -= 10;

  if (secao.rows.length === 0) {
    cursor.y -= BODY_SIZE + 4;
    cursor.page.drawText(
      truncar(fontes.regular, paraWinAnsi(secao.emptyText), BODY_SIZE, disponivel),
      {
        x: MARGIN,
        y: cursor.y,
        size: BODY_SIZE,
        font: fontes.regular,
        color: MUTED,
      },
    );
    return;
  }

  const colunas = larguras(fontes, secao, disponivel);

  desenharCabecalho(cursor, fontes, secao.columns, colunas);

  for (const row of secao.rows) {
    if (cursor.y - ROW_HEIGHT < MARGIN) {
      const proxima = novaPagina(doc);
      cursor.page = proxima.page;
      cursor.y = proxima.y;
      // Cabecalho repetido em toda pagina: tabela longa sem cabecalho na virada obriga o
      // leitor a voltar para saber o que a coluna significa.
      desenharCabecalho(cursor, fontes, secao.columns, colunas);
    }

    cursor.y -= ROW_HEIGHT;

    let x = MARGIN;

    for (const [indice, largura] of colunas.entries()) {
      const celula = paraWinAnsi(row[indice] ?? '');

      cursor.page.drawText(truncar(fontes.regular, celula, BODY_SIZE, largura - 6), {
        x,
        y: cursor.y,
        size: BODY_SIZE,
        font: fontes.regular,
        color: INK,
      });

      x += largura;
    }
  }
}

function desenharCabecalho(
  cursor: Cursor,
  fontes: Fontes,
  columns: readonly string[],
  colunas: readonly number[],
): void {
  cursor.y -= HEADER_HEIGHT;

  let x = MARGIN;

  for (const [indice, largura] of colunas.entries()) {
    const titulo = paraWinAnsi(columns[indice] ?? '');

    cursor.page.drawText(truncar(fontes.bold, titulo, BODY_SIZE, largura - 6), {
      x,
      y: cursor.y,
      size: BODY_SIZE,
      font: fontes.bold,
      color: MUTED,
    });

    x += largura;
  }

  cursor.y -= 4;
  cursor.page.drawLine({
    start: { x: MARGIN, y: cursor.y },
    end: { x: MARGIN + colunas.reduce((soma, largura) => soma + largura, 0), y: cursor.y },
    thickness: 0.5,
    color: RULE,
  });
}
