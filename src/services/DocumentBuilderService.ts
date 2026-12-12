import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import MarkdownIt from 'markdown-it';
import katex from 'katex';
import puppeteer from 'puppeteer';
import { compilationStorage } from '../storage/CompilationStorage.js';

export interface ApprovedTicketEntry {
  ticketNumber: number;
  question: string;
  authorName?: string;
  editorName?: string;
}

export interface BuildHtmlInput {
  subjectId: number;
  subjectName: string;
  tickets: ApprovedTicketEntry[];
  year?: number;
  teacherName?: string;
  examNotes?: string;
}

export interface BuiltHtmlPair {
  conspectHtml: string;
  shporyHtml: string;
  includedCount: number;
}

export interface BuiltOutputFiles {
  conspectPdf: string;
  shporyPdf: string;
  includedCount: number;
}

/**
 * Сервис сборки итоговых документов по предмету (Конспект и Шпаргалки в PDF)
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

    const renderMath = (expr: string, displayMode: boolean): string => {
      try {
        return katex.renderToString(expr.trim(), {
          displayMode,
          throwOnError: false,
          strict: false,
        });
      } catch {
        return displayMode
          ? `<pre class="math-fallback">$$${expr}$$</pre>`
          : `<code class="math-fallback">$${expr}$</code>`;
      }
    };

    let protectedMd = mdText.replace(/\$\$([\s\S]+?)\$\$/g, (_m, expr: string) => {
      const idx = mathBlocks.push(renderMath(expr, true)) - 1;
      return `\n\n@@MATH_${idx}@@\n\n`;
    });

    protectedMd = protectedMd.replace(/\$([^\n$]+?)\$/g, (_m, expr: string) => {
      const idx = mathBlocks.push(renderMath(expr, false)) - 1;
      return `@@MATH_${idx}@@`;
    });

    const md = new MarkdownIt({ html: true, linkify: true, typographer: true });
    return md
      .render(protectedMd)
      .replace(/@@MATH_(\d+)@@/g, (_m, idxStr) => mathBlocks[Number(idxStr)] || '');
  }

  public async buildSubjectHtmlPair(input: BuildHtmlInput): Promise<BuiltHtmlPair> {
    const { draftsDir } = compilationStorage.getSubjectDirs(input.subjectId);
    const katexCss = await this.getLocalKatexCss();

    const sortedTickets = [...input.tickets].sort((a, b) => a.ticketNumber - b.ticketNumber);

    const renderedSections: {
      ticketNumber: number;
      question: string;
      bodyHtml: string;
      authorName?: string;
      editorName?: string;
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
        authorName: item.authorName?.trim() || undefined,
        editorName: item.editorName?.trim() || undefined,
      });
    }

    if (renderedSections.length === 0) {
      throw new Error('Нет ни одного готового .md файла для сборки документа.');
    }

    const extraMeta = {
      year: input.year ?? new Date().getFullYear(),
      teacherName: input.teacherName?.trim() || undefined,
      examNotes: input.examNotes?.trim() || undefined,
    };

        const conspectHtml = this.wrapConspectTemplate(input.subjectName, renderedSections, katexCss, extraMeta);
    const shporyHtml = this.wrapShporyTemplate(input.subjectName, renderedSections, katexCss);

    return {
      conspectHtml,
      shporyHtml,
      includedCount: renderedSections.length,
    };
  }

  /**
   * Собирает итоговые PDF-файлы предмета (`conspect.pdf`, `shpory.pdf`)
   * в папку `data/compiled/<subjectId>/output/`.
   */
  public async buildAllSubjectOutputs(input: BuildHtmlInput): Promise<BuiltOutputFiles> {
    await compilationStorage.ensureSubjectDirs(input.subjectId);
    const paths = compilationStorage.getOutputPaths(input.subjectId);

    const { conspectHtml, shporyHtml, includedCount } = await this.buildSubjectHtmlPair(input);
    const outDir = dirname(paths.conspectPdf);
    await writeFile(join(outDir, 'conspect.html'), conspectHtml, 'utf-8');
    await writeFile(join(outDir, 'shpory.html'), shporyHtml, 'utf-8');

    const browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
      const page = await browser.newPage();

      const fitOverflowingFormulas = async () => {
        await page.evaluate(async () => {
          await document.fonts.ready;
          const displayBlocks = document.querySelectorAll<HTMLElement>('.katex-display');
          for (const block of displayBlocks) {
            const katexEl = block.querySelector<HTMLElement>('.katex');
            if (!katexEl) continue;

            const availableWidth = block.clientWidth;
            const actualWidth = katexEl.scrollWidth;
            if (availableWidth > 0 && actualWidth > availableWidth) {
              const currentPx = parseFloat(getComputedStyle(katexEl).fontSize);
              const ratio = (availableWidth / actualWidth) * 0.98;
              katexEl.style.fontSize = `${(currentPx * ratio).toFixed(2)}px`;
            }
          }
        });
      };

      await page.setContent(conspectHtml, { waitUntil: 'load' });
      await fitOverflowingFormulas();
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
      await fitOverflowingFormulas();
      await page.evaluate(() => {
        const pxPerMm = 96 / 25.4;
        const maxColHeightPx = (297 - 8 - 8) * pxPerMm;
        const tickets = document.querySelectorAll<HTMLElement>('.shpora-ticket');

        for (const el of tickets) {
          const h = el.scrollHeight;
          const fitsInSingleColumn = h <= maxColHeightPx;
          const fitsInTwoColumns = !fitsInSingleColumn && h <= maxColHeightPx * 1.92;

          el.style.breakInside = fitsInSingleColumn ? 'avoid' : 'auto';
          el.style.setProperty('page-break-inside', fitsInSingleColumn ? 'avoid' : 'auto');

          if (fitsInTwoColumns) {
            el.style.breakBefore = 'column';
            el.style.setProperty('page-break-before', 'column');
          }
        }
      });
      await page.pdf({
        path: paths.shporyPdf,
        format: 'A4',
        printBackground: true,
      });
    } finally {
      await browser.close();
    }

    return {
      ...paths,
      includedCount,
    };
  }

  // =========================================================================
  // ШАБЛОН 1: КОНСПЕКТ (ЧИСТАЯ КНИЖНАЯ ТИПОГРАФИКА БЕЗ РАМОК И БЕЗ ЗАПРЕТА РАЗРЫВА)
  // =========================================================================

  private wrapConspectTemplate(
    subjectName: string,
    sections: {
      ticketNumber: number;
      question: string;
      bodyHtml: string;
      authorName?: string;
      editorName?: string;
    }[],
    katexCss: string,
    extraMeta: { year: number; teacherName?: string; examNotes?: string }
  ): string {
    const uniqueAuthors = Array.from(
      new Set(sections.map((s) => s.authorName).filter((v): v is string => Boolean(v)))
    ).sort((a, b) => a.localeCompare(b, 'ru'));

    const uniqueEditors = Array.from(
      new Set(sections.map((s) => s.editorName).filter((v): v is string => Boolean(v)))
    ).sort((a, b) => a.localeCompare(b, 'ru'));

    const titleDetails: string[] = [];
    if (extraMeta.teacherName) {
      titleDetails.push(`<div><strong>Преподаватель:</strong> ${this.escapeHtml(extraMeta.teacherName)}</div>`);
    }
    if (uniqueEditors.length > 0) {
      titleDetails.push(`<div><strong>Редакторы:</strong> ${this.escapeHtml(uniqueEditors.join(', '))}</div>`);
    }
    if (uniqueAuthors.length > 0) {
      titleDetails.push(`<div><strong>Авторы:</strong> ${this.escapeHtml(uniqueAuthors.join(', '))}</div>`);
    }
    if (extraMeta.examNotes) {
      titleDetails.push(`<div><strong>Особенности экзамена:</strong> ${this.escapeHtml(extraMeta.examNotes)}</div>`);
    }

    const tocItems = sections
      .map(
        (s) =>
          `<li class="toc-item">` +
          `<a href="#ticket-${s.ticketNumber}" class="toc-link">` +
          `<span class="toc-num">Билет №${s.ticketNumber}.</span> ` +
          `<span class="toc-text">${this.escapeHtml(s.question)}</span>` +
          `<span class="toc-leader"></span>` +
          `</a>` +
          `</li>`
      )
      .join('\n');

    const articles = sections
      .map((s) => {
        const attributionParts: string[] = [];
        if (s.authorName) attributionParts.push(`Автор: ${this.escapeHtml(s.authorName)}`);
        if (s.editorName) attributionParts.push(`Редактор: ${this.escapeHtml(s.editorName)}`);
        const attributionHtml =
          attributionParts.length > 0
            ? `<div class="ticket-attribution">${attributionParts.join(' · ')}</div>`
            : '';

        return (
          `<article class="ticket-block" id="ticket-${s.ticketNumber}">` +
          `<h2 class="ticket-heading">Билет №${s.ticketNumber}. ${this.escapeHtml(s.question)}</h2>` +
          `${attributionHtml}` +
          `<div class="ticket-body">` +
          `${s.bodyHtml}` +
          `</div>` +
          `</article>`
        );
      })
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
.toc-link {
  display: flex;
  align-items: flex-end;
  gap: 4px;
  overflow-wrap: anywhere;
}
.toc-text {
  min-width: 0;
}
.toc-leader {
  flex: 1 0 18px;
  border-bottom: 1pt dotted #666;
  margin-bottom: 3px;
}
.toc-num {
  font-weight: bold;
  color: #000;
}
.doc-extra-meta {
  margin-top: 8px;
  font-size: 10pt;
  line-height: 1.4;
  color: #333;
}
.ticket-attribution {
  font-size: 9.5pt;
  color: #555;
  margin: -5px 0 8px 0;
  break-after: avoid;
  page-break-after: avoid;
}
.ticket-block {
  margin-bottom: 22px;
  padding-bottom: 12px;
  border-bottom: 0.75pt solid #bbb;
}
.ticket-block:last-child {
  border-bottom: none;
  margin-bottom: 0;
  padding-bottom: 0;
}
.ticket-heading {
  font-size: 13.5pt;
  font-weight: bold;
  color: #000;
  margin: 0 0 9px 0;
  padding-bottom: 4px;
  border-bottom: 1pt solid #333;
  line-height: 1.3;
  break-inside: avoid;
  page-break-inside: avoid;
  break-after: avoid;
  page-break-after: avoid;
}
h2, h3 {
  font-size: 12pt;
  font-weight: bold;
  margin: 10px 0 4px 0;
  break-inside: avoid;
  page-break-inside: avoid;
  break-after: avoid;
  page-break-after: avoid;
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
  font-size: 1.34em;
}
table .katex {
  font-size: 13pt;
}
.katex-display {
  font-size: 1.16em;
  margin: 10px 0;
  overflow-x: auto;
  break-inside: avoid;
}
.katex .minner > .mopen .delimsizing,
.katex .minner > .mclose .delimsizing,
.katex .minner > .mopen .delimcenter,
.katex .minner > .mclose .delimcenter {
  display: inline-block;
  transform: scaleY(1.3);
  transform-origin: center;
}
.norm-bar {
  box-sizing: content-box;
  display: inline-block;
  width: 0.14em;
  height: 0.92em;
  border-left: 0.055em solid currentColor;
  border-right: 0.055em solid currentColor;
  vertical-align: -0.12em;
  margin: 0 0.1em;
}
.abs-bar {
  box-sizing: content-box;
  display: inline-block;
  width: 0;
  height: 0.92em;
  border-left: 0.055em solid currentColor;
  vertical-align: -0.12em;
  margin: 0 0.08em;
}
.neq-sign {
  position: relative;
  display: inline-block;
  padding: 0 0.14em;
  font-style: normal;
}
.neq-sign::after {
  content: '';
  position: absolute;
  left: 50%;
  top: 0.1em;
  width: 0.06em;
  height: 0.82em;
  background: currentColor;
  transform: translateX(-50%) rotate(26deg);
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
  <div class="doc-meta">Всего билетов: ${sections.length} · ${extraMeta.year}</div>
  ${titleDetails.length > 0 ? `<div class="doc-extra-meta">${titleDetails.join('\n  ')}</div>` : ''}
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
    const compactTocItems = sections
      .map(
        (s) => `<li class="shpora-toc-item">${s.ticketNumber}. ${this.escapeHtml(s.question)}</li>`
      )
      .join('\n');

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
html,
body {
  min-height: 100%;
}
body {
  font-family: "Arial", "Liberation Sans", sans-serif;
  font-size: 6.8pt;
  line-height: 1.16;
  color: #000;
  margin: 0;
  padding: 0;
  background-image:
    linear-gradient(to right, #000, #000),
    linear-gradient(to right, #000, #000);
  background-size: 0.5pt 100%, 0.5pt 100%;
  background-position: calc(33.3333%) 0, calc(66.6667%) 0;
  background-repeat: no-repeat;
}
.shpory-banner {
  font-size: 7.5pt;
  font-weight: bold;
  text-align: center;
  border-bottom: 0.75pt solid #000;
  padding-bottom: 2px;
  margin-bottom: 3px;
  background: #fff;
}
.shpory-columns {
  column-count: 3;
  column-gap: 6mm;
}
.shpora-toc {
  padding: 2px 1.5mm 3px 1.5mm;
  margin-bottom: 3px;
  border-bottom: 0.5pt solid #000;
}
.shpora-toc-title {
  font-weight: bold;
  font-size: 6.5pt;
  margin-bottom: 1.5px;
}
.shpora-toc-list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.shpora-toc-item {
  font-size: 5.9pt;
  line-height: 1.12;
  margin-bottom: 0.8px;
  overflow-wrap: anywhere;
  hyphens: auto;
}
.shpora-ticket {
  padding: 2px 1.5mm 3px 1.5mm;
  margin-bottom: 3px;
  border-bottom: 0.4pt solid #777;
}
.shpora-body {
  orphans: 4;
  widows: 4;
}
.shpora-header {
  font-weight: bold;
  font-size: 6.6pt;
  line-height: 1.12;
  margin-bottom: 2px;
  color: #000;
  text-align: justify;
  break-inside: avoid;
  page-break-inside: avoid;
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
  width: 100%;
  max-width: 100%;
  height: auto;
  margin: 2px auto;
  position: relative;
  z-index: 1;
  background: #fff;
  break-inside: avoid;
  page-break-inside: avoid;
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
  font-size: 1.32em;
}
table .katex {
  font-size: 9pt;
}
.katex-display {
  font-size: 1.14em;
  margin: 2px 0;
  max-width: 100%;
  overflow: visible;
}
.katex .minner > .mopen .delimsizing,
.katex .minner > .mclose .delimsizing,
.katex .minner > .mopen .delimcenter,
.katex .minner > .mclose .delimcenter {
  display: inline-block;
  transform: scaleY(1.3);
  transform-origin: center;
}
.norm-bar {
  box-sizing: content-box;
  display: inline-block;
  width: 0.14em;
  height: 0.92em;
  border-left: 0.055em solid currentColor;
  border-right: 0.055em solid currentColor;
  vertical-align: -0.12em;
  margin: 0 0.1em;
}
.abs-bar {
  box-sizing: content-box;
  display: inline-block;
  width: 0;
  height: 0.92em;
  border-left: 0.055em solid currentColor;
  vertical-align: -0.12em;
  margin: 0 0.08em;
}
.neq-sign {
  position: relative;
  display: inline-block;
  padding: 0 0.14em;
  font-style: normal;
}
.neq-sign::after {
  content: '';
  position: absolute;
  left: 50%;
  top: 0.1em;
  width: 0.06em;
  height: 0.82em;
  background: currentColor;
  transform: translateX(-50%) rotate(26deg);
}
.math-fallback {
  color: #b00020;
}
</style>
</head>
<body>

<div class="shpory-banner">
  ${this.escapeHtml(subjectName)} — Шпаргалки (${sections.length} бил.)
</div>

<div class="shpory-columns">
  <div class="shpora-toc">
    <div class="shpora-toc-title">Список вопросов</div>
    <ul class="shpora-toc-list">
      ${compactTocItems}
    </ul>
  </div>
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
