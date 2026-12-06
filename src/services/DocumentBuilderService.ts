import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import { createRequire } from 'node:module';
import MarkdownIt from 'markdown-it';
import katex from 'katex';
import puppeteer from 'puppeteer';
import { compilationStorage } from '../storage/CompilationStorage.js';

const require = createRequire(import.meta.url);
const rawHtmlToDocx = require('html-to-docx');
const htmlToDocxFn: (
  html: string,
  headerHtml?: string | null,
  options?: Record<string, any>
) => Promise<Buffer> =
  typeof rawHtmlToDocx === 'function' ? rawHtmlToDocx : rawHtmlToDocx?.default;

export interface ApprovedTicketEntry {
  ticketNumber: number;
  question: string;
}

export interface BuildHtmlInput {
  subjectId: number;
  subjectName: string;
  tickets: ApprovedTicketEntry[];
}

export interface BuiltHtmlPair {
  conspectHtml: string;
  shporyHtml: string;
  includedCount: number;
}

export interface BuiltOutputFiles {
  conspectPdf: string;
  conspectDocx: string;
  shporyPdf: string;
  shporyDocx: string;
  includedCount: number;
}

/**
 * Сервис сборки итоговых документов по предмету (Конспект и Шпаргалки в PDF и DOCX)
 * из одобренных `.md` черновиков.
 */
export class DocumentBuilderService {
  private cachedKatexCss: string | null = null;

  private async getLocalKatexCss(): Promise<string> {
    if (this.cachedKatexCss !== null) return this.cachedKatexCss;

    const katexCssPath = join(process.cwd(), 'node_modules', 'katex', 'dist', 'katex.min.css');
    if (!existsSync(katexCssPath)) {
      this.cachedKatexCss = '';
      return '';
    }

    const rawCss = await readFile(katexCssPath, 'utf-8');
    const fontsDirUrl = `file://${join(process.cwd(), 'node_modules', 'katex', 'dist', 'fonts').replace(/\\/g, '/')}/`;
    this.cachedKatexCss = rawCss.replace(/url\(fonts\//g, `url(${fontsDirUrl}`);
    return this.cachedKatexCss;
  }

  private async embedLocalImagesAsDataUri(mdContent: string, draftsDir: string): Promise<string> {
    const imgRegex = /!\[([^\]]*)\]\((images\/[^)]+)\)/g;
    const matches = Array.from(mdContent.matchAll(imgRegex));
    if (matches.length === 0) return mdContent;

    let result = mdContent;
    for (const match of matches) {
      const fullTag = match[0]!;
      const altText = match[1] || 'Рисунок';
      const relPath = match[2]!;
      const absPath = join(draftsDir, relPath);

      if (!existsSync(absPath)) continue;

      try {
        const buf = await readFile(absPath);
        const ext = extname(absPath).toLowerCase();
        const mimeMap: Record<string, string> = {
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.gif': 'image/gif',
          '.webp': 'image/webp',
          '.svg': 'image/svg+xml',
        };
        const mime = mimeMap[ext] || 'image/png';
        const dataUri = `data:${mime};base64,${buf.toString('base64')}`;
        result = result.replace(fullTag, `![${altText}](${dataUri})`);
      } catch {}
    }

    return result;
  }

  private renderTicketMarkdownToHtml(mdText: string): string {
    const mathBlocks: string[] = [];

    let protectedMd = mdText.replace(/\$\$([\s\S]+?)\$\$/g, (_match, expr) => {
      let rendered = '';
      try {
        rendered = katex.renderToString(expr.trim(), {
          displayMode: true,
          throwOnError: false,
          strict: false,
        });
      } catch {
        rendered = `<pre class="math-fallback">$$${expr}$$</pre>`;
      }
      const idx = mathBlocks.push(rendered) - 1;
      return `\n\n@@MATH_BLOCK_${idx}@@\n\n`;
    });

    protectedMd = protectedMd.replace(/\$([^\n$]+?)\$/g, (_match, expr) => {
      let rendered = '';
      try {
        rendered = katex.renderToString(expr.trim(), {
          displayMode: false,
          throwOnError: false,
          strict: false,
        });
      } catch {
        rendered = `<code class="math-fallback">$${expr}$</code>`;
      }
      const idx = mathBlocks.push(rendered) - 1;
      return `@@MATH_INLINE_${idx}@@`;
    });

    const md = new MarkdownIt({
      html: true,
      linkify: true,
      typographer: true,
    });

    let html = md.render(protectedMd);

    html = html.replace(/@@MATH_(?:BLOCK|INLINE)_(\d+)@@/g, (_m, idxStr) => {
      return mathBlocks[Number(idxStr)] || '';
    });

    return html;
  }

  public async buildSubjectHtmlPair(input: BuildHtmlInput): Promise<BuiltHtmlPair> {
    const { draftsDir } = compilationStorage.getSubjectDirs(input.subjectId);
    const katexCss = await this.getLocalKatexCss();

    const sortedTickets = [...input.tickets].sort((a, b) => a.ticketNumber - b.ticketNumber);

    const renderedSections: {
      ticketNumber: number;
      question: string;
      bodyHtml: string;
    }[] = [];

    for (const item of sortedTickets) {
      const rawMd = await compilationStorage.readDraftMarkdown(input.subjectId, item.ticketNumber);
      if (!rawMd) continue;

      const lines = rawMd.replace(/\r\n/g, '\n').split('\n');
      const firstLine = lines[0]?.trim() || '';

      let resolvedQuestion = item.question.trim();
      let bodyOnlyMd = rawMd.trim();

      if (firstLine.startsWith('# ')) {
        const headingText = firstLine
          .replace(/^#\s+/, '')
          .replace(/^Билет\s*№?\s*\d+[.:)\s-]*/i, '')
          .trim();
        if (headingText) {
          resolvedQuestion = headingText;
        }
        bodyOnlyMd = lines.slice(1).join('\n').trim();
      }

      const mdWithImages = await this.embedLocalImagesAsDataUri(bodyOnlyMd, draftsDir);
      const bodyHtml = this.renderTicketMarkdownToHtml(mdWithImages);

      renderedSections.push({
        ticketNumber: item.ticketNumber,
        question: resolvedQuestion,
        bodyHtml,
      });
    }

    if (renderedSections.length === 0) {
      throw new Error('Нет ни одного готового .md файла для сборки документа.');
    }

    const conspectHtml = this.wrapConspectTemplate(input.subjectName, renderedSections, katexCss);
    const shporyHtml = this.wrapShporyTemplate(input.subjectName, renderedSections, katexCss);

    return {
      conspectHtml,
      shporyHtml,
      includedCount: renderedSections.length,
    };
  }

  /**
   * Собирает полный комплект итоговых файлов предмета (`conspect.pdf`, `conspect.docx`,
   * `shpory.pdf`, `shpory.docx`) в папку `data/compiled/<subjectId>/output/`.
   */
  public async buildAllSubjectOutputs(input: BuildHtmlInput): Promise<BuiltOutputFiles> {
    await compilationStorage.ensureSubjectDirs(input.subjectId);
    const paths = compilationStorage.getOutputPaths(input.subjectId);

    const { conspectHtml, shporyHtml, includedCount } = await this.buildSubjectHtmlPair(input);

    const browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
      const page = await browser.newPage();

      await page.setContent(conspectHtml, { waitUntil: 'load' });
      await page.pdf({
        path: paths.conspectPdf,
        format: 'A4',
        printBackground: true,
        displayHeaderFooter: true,
        headerTemplate: '<div></div>',
        footerTemplate:
          '<div style="font-size: 9pt; color: #555; width: 100%; text-align: center; font-family: Times New Roman, serif;">' +
          '<span class="pageNumber"></span> / <span class="totalPages"></span>' +
          '</div>',
      });

      await page.setContent(shporyHtml, { waitUntil: 'load' });
      await page.pdf({
        path: paths.shporyPdf,
        format: 'A4',
        printBackground: true,
      });
    } finally {
      await browser.close();
    }

    const conspectCleanHtml = this.prepareHtmlForDocx(conspectHtml, false);
    const conspectDocxBuf = await htmlToDocxFn(conspectCleanHtml, null, {
      table: { row: { cantSplit: true } },
      footer: true,
      pageNumber: true,
      font: 'Times New Roman',
      fontSize: 24,
      margins: { top: 850, right: 794, bottom: 850, left: 1020 },
    });
    await writeFile(paths.conspectDocx, conspectDocxBuf);

    const shporyCleanHtml = this.prepareHtmlForDocx(shporyHtml, true);
    const shporyDocxBuf = await htmlToDocxFn(shporyCleanHtml, null, {
      table: { row: { cantSplit: true } },
      font: 'Arial',
      fontSize: 16,
      margins: { top: 340, right: 340, bottom: 340, left: 340 },
    });
    await writeFile(paths.shporyDocx, shporyDocxBuf);

    return {
      ...paths,
      includedCount,
    };
  }

  private prepareHtmlForDocx(fullHtml: string, isCompact: boolean): string {
    const withoutBigStyle = fullHtml.replace(/<style>[\s\S]*?<\/style>/i, '');
    const withoutMathmlDup = withoutBigStyle.replace(/<span class="katex-mathml">[\s\S]*?<\/span>/g, '');

    const compactStyle = isCompact
      ? '<style>body { font-family: Arial, sans-serif; font-size: 8pt; } p { margin: 2px 0; text-align: justify; } table { border-collapse: collapse; width: 100%; } td, th { border: 1px solid #444; padding: 2px; }</style>'
      : '<style>body { font-family: "Times New Roman", serif; font-size: 12pt; } h1 { font-size: 15pt; } p { margin: 6px 0; text-align: justify; } table { border-collapse: collapse; width: 100%; } td, th { border: 1px solid #444; padding: 4px; }</style>';

    return withoutMathmlDup.replace('</head>', `${compactStyle}</head>`);
  }

  // =========================================================================
  // ШАБЛОН 1: КОНСПЕКТ (ЧИСТАЯ КНИЖНАЯ ТИПОГРАФИКА БЕЗ РАМОК И БЕЗ ЗАПРЕТА РАЗРЫВА)
  // =========================================================================

  private wrapConspectTemplate(
    subjectName: string,
    sections: { ticketNumber: number; question: string; bodyHtml: string }[],
    katexCss: string
  ): string {
    const tocItems = sections
      .map(
        (s) =>
          `<li class="toc-item">` +
          `<a href="#ticket-${s.ticketNumber}">` +
          `<span class="toc-num">Билет №${s.ticketNumber}.</span> ` +
          `<span class="toc-text">${this.escapeHtml(s.question)}</span>` +
          `</a>` +
          `</li>`
      )
      .join('\n');

    const articles = sections
      .map(
        (s) =>
          `<article class="ticket-block" id="ticket-${s.ticketNumber}">` +
          `<h2 class="ticket-heading">Билет №${s.ticketNumber}. ${this.escapeHtml(s.question)}</h2>` +
          `<div class="ticket-body">` +
          `${s.bodyHtml}` +
          `</div>` +
          `</article>`
      )
      .join('\n');

    return `
<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<title>Конспект — ${this.escapeHtml(subjectName)}</title>
<style>
${katexCss}
@page {
  size: A4 portrait;
  margin: 15mm 15mm 16mm 18mm;
}
* {
  box-sizing: border-box;
}
body {
  font-family: "Times New Roman", "Liberation Serif", Georgia, serif;
  font-size: 12.5pt;
  line-height: 1.46;
  color: #111;
  margin: 0;
  padding: 0;
}
.doc-header {
  text-align: center;
  padding-bottom: 12px;
  margin-bottom: 20px;
  border-bottom: 1.5pt solid #111;
}
.doc-subtitle {
  font-size: 10pt;
  text-transform: uppercase;
  letter-spacing: 1.5px;
  color: #444;
  margin-bottom: 5px;
}
.doc-title {
  font-size: 20pt;
  font-weight: bold;
  color: #000;
  margin: 0 0 6px 0;
}
.doc-meta {
  font-size: 10.5pt;
  color: #444;
}
.toc-section {
  margin-bottom: 24px;
  page-break-after: always;
}
.toc-title {
  font-size: 15pt;
  font-weight: bold;
  text-align: center;
  margin: 0 0 14px 0;
  color: #000;
}
.toc-list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.toc-item {
  margin-bottom: 6px;
  font-size: 11pt;
  line-height: 1.35;
  padding-bottom: 4px;
  border-bottom: 0.5pt solid #d4d4d4;
  break-inside: avoid;
  page-break-inside: avoid;
}
.toc-item a {
  color: #111;
  text-decoration: none;
  display: block;
}
.toc-num {
  font-weight: bold;
  color: #000;
}
.ticket-block {
  margin-bottom: 22px;
  padding-bottom: 12px;
  border-bottom: 0.75pt solid #bbb;
}
.ticket-block:last-child {
  border-bottom: none;
}
.ticket-heading {
  font-size: 13.5pt;
  font-weight: bold;
  color: #000;
  margin: 0 0 9px 0;
  padding-bottom: 4px;
  border-bottom: 1pt solid #333;
  line-height: 1.3;
  break-after: avoid;
  page-break-after: avoid;
}
h2, h3 {
  font-size: 12pt;
  font-weight: bold;
  margin: 10px 0 4px 0;
  break-after: avoid;
}
p {
  margin: 0 0 7px 0;
  text-align: justify;
}
ul, ol {
  margin: 0 0 8px 0;
  padding-left: 22px;
}
li {
  margin-bottom: 3px;
}
blockquote {
  margin: 8px 0;
  padding: 4px 12px;
  border-left: 2pt solid #333;
  color: #222;
}
table {
  width: 100%;
  border-collapse: collapse;
  margin: 10px 0;
  font-size: 10.5pt;
  break-inside: avoid;
}
th, td {
  border: 0.75pt solid #333;
  padding: 5px 8px;
  text-align: left;
}
th {
  background: #f0f0f0;
  font-weight: bold;
}
img {
  display: block;
  max-width: 82%;
  max-height: 310px;
  height: auto;
  margin: 9px auto;
  object-fit: contain;
  break-inside: avoid;
}
p > em:only-child {
  display: block;
  text-align: center;
  font-size: 10pt;
  color: #333;
  margin-top: -4px;
  margin-bottom: 8px;
}
.katex {
  font-size: 1.18em;
}
.katex-display {
  font-size: 1.08em;
  margin: 10px 0;
  overflow-x: auto;
  break-inside: avoid;
}
.math-fallback {
  color: #b00020;
}
</style>
</head>
<body>

<div class="doc-header">
  <div class="doc-subtitle">Экзаменационный конспект</div>
  <div class="doc-title">${this.escapeHtml(subjectName)}</div>
  <div class="doc-meta">Всего билетов: ${sections.length}</div>
</div>

<div class="toc-section">
  <div class="toc-title">Оглавление</div>
  <ul class="toc-list">
    ${tocItems}
  </ul>
</div>

${articles}

</body>
</html>
`;
  }

  // =========================================================================
  // ШАБЛОН 2: ШПАРГАЛКИ (3 КОЛОНКИ, ТОНКАЯ СПЛОШНАЯ ЧЁРНАЯ ЛИНИЯ, ТЕКСТ ПО ШИРИНЕ)
  // =========================================================================

  private wrapShporyTemplate(
    subjectName: string,
    sections: { ticketNumber: number; question: string; bodyHtml: string }[],
    katexCss: string
  ): string {
    const articles = sections
      .map(
        (s) =>
          `<article class="shpora-ticket">` +
          `<div class="shpora-header">` +
          `<span class="shpora-num">№${s.ticketNumber}.</span> ${this.escapeHtml(s.question)}` +
          `</div>` +
          `<div class="shpora-body">` +
          `${s.bodyHtml}` +
          `</div>` +
          `</article>`
      )
      .join('\n');

    return `
<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<title>Шпаргалки — ${this.escapeHtml(subjectName)}</title>
<style>
${katexCss}
@page {
  size: A4 portrait;
  margin: 4mm 4mm 4mm 4mm;
}
* {
  box-sizing: border-box;
}
body {
  font-family: "Arial", "Liberation Sans", sans-serif;
  font-size: 6.8pt;
  line-height: 1.16;
  color: #000;
  margin: 0;
  padding: 0;
}
.shpory-banner {
  font-size: 7.5pt;
  font-weight: bold;
  text-align: center;
  border-bottom: 0.75pt solid #000;
  padding-bottom: 2px;
  margin-bottom: 3px;
}
.shpory-columns {
  column-count: 3;
  column-gap: 6mm;
  column-rule: 0.5pt solid #000;
}
.shpora-ticket {
  padding: 2px 1.5mm 3px 1.5mm;
  margin-bottom: 3px;
  border-bottom: 0.4pt solid #777;
  break-inside: avoid;
  page-break-inside: avoid;
}
.shpora-header {
  font-weight: bold;
  font-size: 6.6pt;
  line-height: 1.12;
  margin-bottom: 2px;
  color: #000;
  text-align: justify;
  break-after: avoid;
  page-break-after: avoid;
}
.shpora-num {
  font-weight: 900;
}
h2, h3 {
  font-size: 6.4pt;
  font-weight: bold;
  margin: 2px 0 1px 0;
  break-after: avoid;
}
p {
  margin: 0 0 1.8px 0;
  text-align: justify;
  hyphens: auto;
}
ul, ol {
  margin: 0 0 2px 0;
  padding-left: 11px;
}
li {
  margin-bottom: 0.8px;
  text-align: justify;
  hyphens: auto;
}
blockquote {
  margin: 1.5px 0;
  padding: 1px 4px;
  border-left: 1pt solid #000;
  text-align: justify;
}
table {
  width: 100%;
  border-collapse: collapse;
  margin: 2px 0;
  font-size: 5.7pt;
}
th, td {
  border: 0.4pt solid #000;
  padding: 1px 2px;
}
th {
  font-weight: bold;
}
img {
  display: block;
  max-width: 94%;
  max-height: 75px;
  height: auto;
  margin: 1.5px auto;
  object-fit: contain;
}
p > em:only-child {
  display: block;
  text-align: center;
  font-size: 5.5pt;
  color: #222;
  margin-top: -1px;
  margin-bottom: 1.5px;
}
.katex {
  font-size: 1.15em;
}
.katex-display {
  font-size: 1.06em;
  margin: 2px 0;
  overflow-x: hidden;
}
</style>
</head>
<body>

<div class="shpory-banner">
  ${this.escapeHtml(subjectName)} — Шпаргалки (${sections.length} бил.)
</div>

<div class="shpory-columns">
  ${articles}
</div>

</body>
</html>
`;
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}

export const documentBuilderService = new DocumentBuilderService();
