import { writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import MarkdownIt from 'markdown-it';
import puppeteer, { type Page } from 'puppeteer';
import { compilationStorage } from '../storage/CompilationStorage.js';
import {
  buildEmbeddedFontsCss,
  buildMathJaxSetup,
  CONSPECT_FONTS,
  CONSPECT_FONT_STACK,
  SHPORY_FONTS,
  SHPORY_FONT_STACK,
  type FontFamilyRequest,
} from './pdf/pdfAssets.js';
import { BASE_PDF_CSS, CONSPECT_PDF_CSS, SHPORY_PDF_CSS } from './pdf/pdfStyles.js';
import {
  collectMathErrors,
  fillConspectHeaders,
  fillConspectToc,
  finalizePdfPages,
  promoteInlineDisplayMath,
  runPdfLayout,
  type PdfLayoutReport,
} from './pdf/pdfLayout.js';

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
  onProgress?: (stepIndex: number, totalSteps: number, label: string) => Promise<void>;
}

export interface BuiltHtmlPair {
  conspectHtml: string;
  shporyHtml: string;
  includedCount: number;
}

export interface BuiltOutputFiles {
  conspectFullPdf: string;
  conspectCompactPdf?: string;
  shporyFullPdf: string;
  shporyShortPdf?: string;
  includedCount: number;
  includedShortCount: number;
}

interface RenderedTicket {
  ticketNumber: number;
  question: string;
  bodyHtml: string;
  authorName?: string;
  editorName?: string;
  sources?: string[];
}

/**
 * Формулы `$...$` и `$$...$$` (и только они). Куски кода и экранированный `\$`
 * пропускаем; `$$` разбираем раньше `$`, чтобы пара `$` не съедала их как пустую формулу.
 */
const MATH_TOKEN_RE = /(```[\s\S]*?(?:```|$)|`[^`\n]+`)|\\\$|\$\$([\s\S]+?)\$\$|\$(?!\s|\$)([^$\n]+?)(?<!\s)\$(?!\d)/g;

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
};

/** Отношение размера формул к тексту (1 — высота строчных букв формул равна текстовой). */
const CONSPECT_MATH_SCALE = 1;
const SHPORY_MATH_SCALE = 0.97;

const CONSPECT_LAYOUT = {
  minGlueLines: 3,
  minTailLines: 2,
  minStartFraction: 0.08,
  continuationMarks: false,
  maxTicketShrink: 1,
};
// Шпоры режутся на полосы: разрывов и длины билетов — минимум.
// maxTicketShrink 0.85: билет, которому до целой полосы не хватило ≤15% высоты,
// дожимается на 5–15% и помещается целиком, без разрыва. Кто не влез даже так —
// рвётся, причём начинается со свежей полосы, чтобы не расплёскиваться на три куска.
const SHPORY_LAYOUT = {
  minGlueLines: 3,
  minTailLines: 2,
  minStartFraction: 0.1,
  continuationMarks: true,
  maxTicketShrink: 0.85,
};

/**
 * Сервис сборки итоговых документов по предмету (Конспект и Шпаргалки в PDF)
 * из одобренных `.md` черновиков.
 *
 * Схема: markdown → HTML (формулы спрятаны плейсхолдерами) → MathJax набирает
 * формулы в SVG с автоматическим переносом длинных → движок раскладывает блоки
 * по колонкам/страницам → Chromium печатает готовые страницы в PDF.
 */
export class DocumentBuilderService {
  private readonly md = new MarkdownIt({ html: true, linkify: true, typographer: true });

  constructor() {
    // Отключаем блок кода «по отступу» (4+ пробелов): случайные отступы у продолжений
    // пунктов списка после выносных формул не должны превращать текст в <pre><code>.
    // Настоящий код пишется в fenced-блоках ``` — они работают как раньше.
    this.md.disable('code');
  }

  // =========================================================================
  // MARKDOWN → HTML
  // =========================================================================

  /**
   * Рендерит тело билета. Формулы вырезаются до разбора markdown (иначе `\_`,
   * `\,` и `*` внутри LaTeX будут съедены как разметка) и возвращаются в HTML
   * уже с маркерами `\(...\)` / `\[...\]`, которые понимает MathJax.
   */
  private renderMarkdownToHtml(mdText: string, draftsDir: string): string {
    const math: { tex: string; display: boolean }[] = [];
    const stash = (tex: string, display: boolean): string => `@@MATH${math.push({ tex: tex.trim(), display }) - 1}@@`;

    // табы в начале строки Markdown считает блоком кода (таб = 4 пробела) —
    // из-за них строки «не форматируются» и выдают «блок шире колонки»;
    // заменяем табы на одиночный пробел до разбора разметки
    const normalized = this.normalizeListIndentation(mdText.replace(/\r\n/g, '\n').replace(/\t/g, ' '));
    const guarded = normalized.replace(MATH_TOKEN_RE, (match, code?: string, blockTex?: string, inlineTex?: string) => {
      if (code !== undefined || match === '\\$') return match;
      return blockTex !== undefined ? stash(blockTex, true) : stash(inlineTex!, false);
    });

    let html = this.md.render(guarded);

    // формула, стоящая отдельным абзацем, — блочная; всё остальное пока оставляем в строке
    html = html.replace(/<p>@@MATH(\d+)@@<\/p>/g, (match, id: string) =>
      math[Number(id)].display ? `<div class="math-display">@@MATHB${id}@@</div>` : match
    );
    html = html.replace(/@@MATHB(\d+)@@/g, (_match, id: string) => `\\[${escapeForHtml(math[Number(id)].tex)}\\]`);
    html = html.replace(/@@MATH(\d+)@@/g, (_match, id: string) => {
      const item = math[Number(id)];
      const tex = escapeForHtml(item.tex);
      return item.display ? `<span class="math-display-inline">\\[${tex}\\]</span>` : `\\(${tex}\\)`;
    });

    // картинки из drafts/images встраиваем телом — HTML получается самодостаточным
    html = html.replace(/<img src="images\/([^"]+)"([^>]*)>/g, (match, encodedFile: string, rest: string) => {
      const file = decodeURIComponent(encodedFile);
      const absPath = join(draftsDir, 'images', file);
      if (!existsSync(absPath)) return match;
      const mime = IMAGE_MIME[extname(file).toLowerCase()] || 'image/png';
      return `<img src="data:${mime};base64,${readFileSync(absPath).toString('base64')}"${rest}>`;
    });

    return html;
  }

  // =========================================================================
  // СБОРКА HTML ДВУХ ДОКУМЕНТОВ
  // =========================================================================

  /**
   * Выравнивает отступы строк по активному списку.
   *
   * В черновиках продолжение пункта списка и его выносная формула часто стоят
   * на «чужом» отступе (формула — вообще на нулевом). По CommonMark такая строка
   * закрывает список, и текст выпадает из пункта. Здесь мы отслеживаем открытые
   * пункты (стек вложенности по колонкам) и придаём строкам-продолжениям и
   * формулам отступ колонки содержимого их пункта — список остаётся открытым,
   * и markdown-it сам кладёт всё внутрь `<li>`.
   */
  private normalizeListIndentation(mdText: string): string {
    const lines = mdText.split('\n');
    const outLines: string[] = [];
    // стек открытых пунктов списка: колонка, с которой начинается содержимое пункта
    const stack: number[] = [];
    let inFence = false;
    let inDisplayMath = false;

    for (const raw of lines) {
      const trimmed = raw.trim();
      const indent = raw.length - raw.trimStart().length;

      // fenced-код переносим как есть — его отступы трогать нельзя
      if (inFence) {
        outLines.push(raw);
        if (trimmed.startsWith('```')) inFence = false;
        continue;
      }
      if (trimmed.startsWith('```')) {
        inFence = true;
        outLines.push(raw);
        continue;
      }

      // строки внутри многострочного $$ ... $$ — принадлежат активному пункту
      if (inDisplayMath) {
        const col = stack.length > 0 ? stack[stack.length - 1]! : 0;
        outLines.push(col > 0 ? `${' '.repeat(col)}${trimmed}` : raw);
        if (trimmed.includes('$$')) inDisplayMath = false;
        continue;
      }

      if (!trimmed) {
        outLines.push(raw);
        continue;
      }

      // пункт списка: отматываем стек до его уровня и открываем его пункт
      const markerMatch = trimmed.match(/^([-*+]|\d{1,2}[.)])(\s|$)/);
      if (markerMatch) {
        while (stack.length > 0 && stack[stack.length - 1]! > indent) stack.pop();
        stack.push(indent + markerMatch[0]!.length);
        outLines.push(raw);
        continue;
      }

      // выносная формула: однострочная $$...$$ или открытие многострочного блока
      if (trimmed.startsWith('$$')) {
        const col = stack.length > 0 ? stack[stack.length - 1]! : 0;
        outLines.push(col > 0 ? `${' '.repeat(col)}${trimmed}` : raw);
        // вторая пара $$ не в начале строки — формула продолжается на следующих строках
        if (trimmed.indexOf('$$', 2) === -1) inDisplayMath = true;
        continue;
      }

      // структурные корневые блоки закрывают список (заголовки, цитаты, картинки, таблицы)
      if (/^(#{1,6}\s|>|!\[|\||(-{3,}|\*{3,}|_{3,})\s*$)/.test(trimmed)) {
        stack.length = 0;
        outLines.push(raw);
        continue;
      }

      // обычный текст на нулевом отступе — корневой абзац, список закрыт
      if (indent === 0) {
        stack.length = 0;
        outLines.push(raw);
        continue;
      }

      // строка-продолжение с отступом — тянем к содержимому активного пункта
      const col = stack.length > 0 ? stack[stack.length - 1]! : 0;
      outLines.push(col > 0 ? `${' '.repeat(col)}${trimmed}` : raw);
    }

    return outLines.join('\n');
  }

  public async buildSubjectHtmlPair(input: BuildHtmlInput): Promise<BuiltHtmlPair> {
    const { draftsDir } = compilationStorage.getSubjectDirs(input.subjectId);
    const { outputDir } = compilationStorage.getSubjectDirs(input.subjectId);
    const sortedTickets = [...input.tickets].sort((a, b) => a.ticketNumber - b.ticketNumber);

    const tickets: RenderedTicket[] = [];
    for (const item of sortedTickets) {
      const rawMd = await compilationStorage.readDraftMarkdown(input.subjectId, item.ticketNumber);
      if (!rawMd) continue;

      const parsed = this.parseTicketMarkdown(rawMd, item.question, item.authorName, item.editorName);

      tickets.push({
        ticketNumber: item.ticketNumber,
        question: parsed.question,
        bodyHtml: this.renderMarkdownToHtml(parsed.bodyMd, draftsDir),
        authorName: parsed.authorName,
        editorName: parsed.editorName,
        sources: parsed.sources,
      });
    }

    if (tickets.length === 0) {
      throw new Error('Нет ни одного готового .md файла для сборки документа.');
    }

    const meta = {
      year: input.year ?? new Date().getFullYear(),
      teacherName: input.teacherName?.trim() || undefined,
      examNotes: input.examNotes?.trim() || undefined,
    };

    return {
      conspectHtml: this.buildConspectHtml(input.subjectName, tickets, meta, outputDir),
      shporyHtml: this.buildShporyHtml(input.subjectName, tickets, outputDir),
      includedCount: tickets.length,
    };
  }

  private wrapDocument(params: {
    title: string;
    docClass: string;
    fonts: FontFamilyRequest[];
    fontStack: string;
    docCss: string;
    mathScale: number;
    htmlDir: string;
    body: string;
  }): string {
    const mathjax = buildMathJaxSetup({ htmlDir: params.htmlDir, scale: params.mathScale, unknownFamily: params.fontStack });
    const css = `${buildEmbeddedFontsCss(params.fonts)}\n${BASE_PDF_CSS}\n${params.docCss.replace(/\{\{FONT\}\}/g, params.fontStack)}`;
    return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(params.title)}</title>
<style>${css}</style>
<script>window.MathJax = ${mathjax.configJson};</script>
</head>
<body class="${params.docClass}">
<div id="pages"></div>
${params.body}
<script src="${mathjax.scriptSrc}" id="MathJax-script"></script>
</body>
</html>
`;
  }

  // =========================================================================
  // ДОКУМЕНТ 1: КОНСПЕКТ
  // =========================================================================

  private buildConspectHtml(
    subjectName: string,
    tickets: RenderedTicket[],
    meta: { year: number; teacherName?: string; examNotes?: string },
    htmlDir: string
  ): string {
    const authors = Array.from(new Set(tickets.map((t) => t.authorName).filter((v): v is string => Boolean(v)))).sort(
      (a, b) => a.localeCompare(b, 'ru')
    );
    const editors = Array.from(new Set(tickets.map((t) => t.editorName).filter((v): v is string => Boolean(v)))).sort(
      (a, b) => a.localeCompare(b, 'ru')
    );

    const details: string[] = [];
    if (meta.teacherName) details.push(`<div><strong>Преподаватель:</strong> ${escapeHtml(meta.teacherName)}</div>`);
    if (editors.length > 0) details.push(`<div><strong>Редакторы:</strong> ${escapeHtml(editors.join(', '))}</div>`);
    if (authors.length > 0) details.push(`<div><strong>Авторы:</strong> ${escapeHtml(authors.join(', '))}</div>`);
    if (meta.examNotes) details.push(`<div><strong>Особенности экзамена:</strong> ${escapeHtml(meta.examNotes)}</div>`);

    const tocItems = tickets
      .map(
        (t) =>
          `<li class="toc-item" data-mark="t${t.ticketNumber}">` +
          `<a href="#ticket-${t.ticketNumber}"><span class="toc-num">${t.ticketNumber}</span>` +
          `<span class="toc-text">${escapeHtml(t.question)}</span></a>` +
          `<span class="toc-page">888</span></li>`
      )
      .join('\n');

    const articles = tickets
      .map((t) => {
        const attribution: string[] = [];
        if (t.authorName) attribution.push(`Автор: ${escapeHtml(t.authorName)}`);
        if (t.editorName) attribution.push(`Редактор: ${escapeHtml(t.editorName)}`);
        if (t.sources && t.sources.length > 0) {
          attribution.push(`Источники: ${escapeHtml(t.sources.join(', '))}`);
        }
        return (
          `<article class="ticket" data-ticket="${t.ticketNumber}" data-flow-expand>` +
          `<h2 class="ticket-heading" id="ticket-${t.ticketNumber}" data-flow-start data-keep-next data-mark="t${t.ticketNumber}">` +
          `Билет №${t.ticketNumber}. ${escapeHtml(t.question)}</h2>` +
          (attribution.length > 0 ? `<div class="ticket-attribution" data-keep-next>${attribution.join(' · ')}</div>` : '') +
          `<div class="ticket-body" data-flow-expand>${t.bodyHtml}</div>` +
          `</article>`
        );
      })
      .join('\n');

    const pageFoot = '<div class="page-foot"><span class="page-num"></span> / <span class="page-total"></span></div>';

    const body = `
<div class="flow flow-src" id="src-front">
  <div class="toc-title" data-keep-next>Содержание</div>
  <ol class="toc-list">
    ${tocItems}
  </ol>
</div>
<div class="flow flow-src" id="src-body">
${articles}
</div>
<template id="tpl-front-first">
  <div class="page page-title">
    <div class="title-block">
      <div class="title-kicker">Экзаменационный конспект</div>
      <div class="title-subject">${escapeHtml(subjectName)}</div>
      <div class="title-meta">Билетов: ${tickets.length} · ${meta.year}</div>
      ${details.length > 0 ? `<div class="title-details">${details.join('')}</div>` : ''}
    </div>
    <div class="flow" data-flow></div>
    ${pageFoot}
  </div>
</template>
<template id="tpl-front-next">
  <div class="page">
    <div class="page-head"><span>${escapeHtml(subjectName)}</span><span>Содержание</span></div>
    <div class="flow" data-flow></div>
    ${pageFoot}
  </div>
</template>
<template id="tpl-page">
  <div class="page">
    <div class="page-head"><span>${escapeHtml(subjectName)}</span><span class="head-tickets"></span></div>
    <div class="flow" data-flow></div>
    ${pageFoot}
  </div>
</template>`;

    return this.wrapDocument({
      title: `Конспект — ${subjectName}`,
      docClass: 'doc-conspect',
      fonts: CONSPECT_FONTS,
      fontStack: CONSPECT_FONT_STACK,
      docCss: CONSPECT_PDF_CSS,
      mathScale: CONSPECT_MATH_SCALE,
      htmlDir,
      body,
    });
  }

  // =========================================================================
  // ДОКУМЕНТ 2: ШПАРГАЛКИ
  // =========================================================================

  private buildShporyHtml(subjectName: string, tickets: RenderedTicket[], htmlDir: string): string {
    const tocItems = tickets
      .map(
        (t) =>
          `<li class="toc-item"><span class="toc-num">${t.ticketNumber}</span>${escapeHtml(t.question)}</li>`
      )
      .join('\n');

    const articles = tickets
      .map(
        (t) =>
          `<article class="ticket" data-ticket="${t.ticketNumber}" data-flow-expand>` +
          `<div class="ticket-heading" id="ticket-${t.ticketNumber}" data-flow-start data-keep-next data-mark="t${t.ticketNumber}">` +
          `<span class="ticket-no">${t.ticketNumber}</span>${escapeHtml(t.question)}</div>` +
          `<div class="ticket-body" data-flow-expand>${t.bodyHtml}</div>` +
          `</article>`
      )
      .join('\n');

    const column = '<div class="col"><div class="flow" data-flow></div></div>';

    const body = `
<div class="flow flow-src" id="src">
  <section class="toc-block" data-flow-expand>
    <div class="toc-title" data-keep-next>Вопросы</div>
    <ol class="toc-list">
      ${tocItems}
    </ol>
  </section>
${articles}
</div>
<template id="tpl-page">
  <div class="page">
    <div class="sheet-head"><span>${escapeHtml(subjectName)}</span><span class="sheet-sub">Шпаргалки · ${tickets.length} бил.</span></div>
    <div class="sheet-cols">
      ${column}
      ${column}
      ${column}
    </div>
    <div class="cut cut-1"></div>
    <div class="cut cut-2"></div>
    <div class="sheet-foot"><span class="page-num"></span> / <span class="page-total"></span></div>
  </div>
</template>`;

    return this.wrapDocument({
      title: `Шпаргалки — ${subjectName}`,
      docClass: 'doc-shpory',
      fonts: SHPORY_FONTS,
      fontStack: SHPORY_FONT_STACK,
      docCss: SHPORY_PDF_CSS,
      mathScale: SHPORY_MATH_SCALE,
      htmlDir,
      body,
    });
  }

  // =========================================================================
  // HTML → PDF
  // =========================================================================

  /** Открывает HTML, ждёт загрузки шрифтов и набора формул MathJax. */
  private async openDocument(page: Page, htmlPath: string): Promise<void> {
    await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });
    await page.evaluate(async () => {
      const mathjax = (window as unknown as { MathJax: { startup: { promise: Promise<unknown> } } }).MathJax;
      await mathjax.startup.promise;
      await document.fonts.ready;
    });
    await page.evaluate(promoteInlineDisplayMath);
  }

  /** Печатает страницу в PDF и сохраняет её итоговый HTML (удобно смотреть, что куда уложилось). */
  private async printDocument(page: Page, htmlPath: string, pdfPath: string): Promise<string[]> {
    await page.evaluate(finalizePdfPages);
    const mathErrors = await page.evaluate(collectMathErrors);
    await writeFile(htmlPath, await page.content(), 'utf-8');
    await page.pdf({ path: pdfPath, format: 'A4', printBackground: true, preferCSSPageSize: true });
    return mathErrors;
  }

  /**
   * Вырезает YAML frontmatter (`--- ... ---`) и заголовок `# Билет №N...`,
   * возвращая чистое тело Markdown и актуальные метаданные билета.
   */
  private parseTicketMarkdown(
    rawMd: string,
    fallbackQuestion: string,
    fallbackAuthor?: string,
    fallbackEditor?: string
  ): {
    question: string;
    authorName?: string;
    editorName?: string;
    sources?: string[];
    bodyMd: string;
  } {
    let text = rawMd.replace(/\r\n/g, '\n');
    let question = fallbackQuestion.trim();
    let authorName = fallbackAuthor?.trim() || undefined;
    let editorName = fallbackEditor?.trim() || undefined;
    let sources: string[] = [];

    const fmMatch = text.match(/^---\n([\s\S]*?)\n---\n?/);
    if (fmMatch) {
      const yamlBody = fmMatch[1];
      text = text.slice(fmMatch[0].length);

      const getScalar = (key: string): string | undefined => {
        const m = yamlBody.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'));
        if (!m) return undefined;
        return m[1].trim().replace(/^["']|["']$/g, '').replace(/\\"/g, '"').replace(/\\\\/g, '\\') || undefined;
      };

      question = getScalar('question') || question;
      authorName = getScalar('author') || authorName;
      editorName = getScalar('editor') || editorName;

      const inlineSrc = yamlBody.match(/^sources:\s*\[([^\]]*)\]/m);
      if (inlineSrc) {
        sources = inlineSrc[1]
          .split(',')
          .map((s) => s.trim().replace(/^["']|["']$/g, ''))
          .filter(Boolean);
      } else {
        let inSources = false;
        for (const line of yamlBody.split('\n')) {
          if (/^sources:\s*$/.test(line.trim())) {
            inSources = true;
            continue;
          }
          if (inSources) {
            const itemMatch = line.match(/^\s*-\s*(.+)$/);
            if (itemMatch) {
              sources.push(itemMatch[1].trim().replace(/^["']|["']$/g, ''));
            } else if (/^\S/.test(line)) {
              break;
            }
          }
        }
      }
    }

    const lines = text.split('\n');
    const firstLine = lines[0]?.trim() || '';
    let bodyMd = text.trim();

    if (firstLine.startsWith('# ')) {
      const headingText = firstLine.replace(/^#\s+/, '').replace(/^Билет\s*№?\s*\d+[.:)\s-]*/i, '').trim();
      if (headingText) question = headingText;
      bodyMd = lines.slice(1).join('\n').trim();
    }

    return {
      question,
      authorName,
      editorName,
      sources: sources.length > 0 ? sources : undefined,
      bodyMd,
    };
  }

  /**
   * Рендерит пару документов (Конспект + Шпаргалки) в одном открытом окне браузера Puppeteer.
   */
  private async renderDocumentPair(params: {
    page: Page;
    subjectName: string;
    tickets: RenderedTicket[];
    meta: { year: number; teacherName?: string; examNotes?: string };
    outDir: string;
    conspectBaseName: string;
    shporyBaseName: string;
    conspectPdfPath: string;
    shporyPdfPath: string;
    stepOffset: number;
    totalSteps: number;
    labelPrefix: string;
    onProgress?: (stepIndex: number, totalSteps: number, label: string) => Promise<void>;
  }): Promise<string[]> {
    const warnings: string[] = [];
    const conspectHtmlPath = join(params.outDir, `${params.conspectBaseName}.html`);
    const shporyHtmlPath = join(params.outDir, `${params.shporyBaseName}.html`);

    await writeFile(
      conspectHtmlPath,
      this.buildConspectHtml(params.subjectName, params.tickets, params.meta, params.outDir),
      'utf-8'
    );
    await writeFile(
      shporyHtmlPath,
      this.buildShporyHtml(params.subjectName, params.tickets, params.outDir),
      'utf-8'
    );

    if (params.onProgress) {
      await params.onProgress(params.stepOffset + 1, params.totalSteps, `${params.labelPrefix}: Конспект`);
    }

    await this.openDocument(params.page, conspectHtmlPath);
    const front = await params.page.evaluate(runPdfLayout, {
      flows: [{ source: '#src-front', startPage: 1, firstTemplate: '#tpl-front-first', nextTemplate: '#tpl-front-next' }],
      options: CONSPECT_LAYOUT,
    });
    const body = await params.page.evaluate(runPdfLayout, {
      flows: [{ source: '#src-body', startPage: front.pages + 1, firstTemplate: '#tpl-page', nextTemplate: '#tpl-page' }],
      options: CONSPECT_LAYOUT,
    });
    const conspectReport: PdfLayoutReport = {
      pages: body.pages,
      marks: body.marks,
      warnings: [...front.warnings, ...body.warnings],
    };
    await params.page.evaluate(fillConspectToc, conspectReport.marks);
    await params.page.evaluate(fillConspectHeaders);
    warnings.push(...conspectReport.warnings);
    warnings.push(...(await this.printDocument(params.page, conspectHtmlPath, params.conspectPdfPath)));

    if (params.onProgress) {
      await params.onProgress(params.stepOffset + 2, params.totalSteps, `${params.labelPrefix}: Шпаргалки`);
    }

    await this.openDocument(params.page, shporyHtmlPath);
    const shporyReport = await params.page.evaluate(runPdfLayout, {
      flows: [{ source: '#src', startPage: 1, firstTemplate: '#tpl-page', nextTemplate: '#tpl-page' }],
      options: SHPORY_LAYOUT,
    });
    warnings.push(...shporyReport.warnings);
    warnings.push(...(await this.printDocument(params.page, shporyHtmlPath, params.shporyPdfPath)));

    return warnings;
  }

  /**
   * Собирает итоговые PDF-файлы предмета (`conspect_full.pdf`, `shpory_full.pdf`,
   * а при наличии `ticket_<N>_short.md` — также `conspect_compact.pdf` и `shpory_short.pdf`)
   * в папку `data/compiled/<subjectId>/output/`.
   */
  public async buildAllSubjectOutputs(input: BuildHtmlInput): Promise<BuiltOutputFiles> {
    await compilationStorage.ensureSubjectDirs(input.subjectId);
    const { draftsDir } = compilationStorage.getSubjectDirs(input.subjectId);
    const paths = compilationStorage.getOutputPaths(input.subjectId);
    const outDir = dirname(paths.conspectFullPdf);

    const sortedTickets = [...input.tickets].sort((a, b) => a.ticketNumber - b.ticketNumber);
    const fullRendered: RenderedTicket[] = [];
    const shortRendered: RenderedTicket[] = [];

    for (const item of sortedTickets) {
      const rawFullMd = await compilationStorage.readDraftMarkdown(input.subjectId, item.ticketNumber);
      if (!rawFullMd) continue;

      const parsedFull = this.parseTicketMarkdown(rawFullMd, item.question, item.authorName, item.editorName);
      fullRendered.push({
        ticketNumber: item.ticketNumber,
        question: parsedFull.question,
        bodyHtml: this.renderMarkdownToHtml(parsedFull.bodyMd, draftsDir),
        authorName: parsedFull.authorName,
        editorName: parsedFull.editorName,
        sources: parsedFull.sources,
      });

      const rawShortMd = await compilationStorage.readShortMarkdown(input.subjectId, item.ticketNumber);
      if (rawShortMd && rawShortMd.trim().length > 0) {
        const parsedShort = this.parseTicketMarkdown(rawShortMd, parsedFull.question, parsedFull.authorName, parsedFull.editorName);
        shortRendered.push({
          ticketNumber: item.ticketNumber,
          question: parsedShort.question,
          bodyHtml: this.renderMarkdownToHtml(parsedShort.bodyMd, draftsDir),
          authorName: parsedShort.authorName,
          editorName: parsedShort.editorName,
          sources: parsedShort.sources ?? parsedFull.sources,
        });
      }
    }

    if (fullRendered.length === 0) {
      throw new Error('Нет ни одного готового .md файла для сборки документа.');
    }

    const meta = {
      year: input.year ?? new Date().getFullYear(),
      teacherName: input.teacherName?.trim() || undefined,
      examNotes: input.examNotes?.trim() || undefined,
    };

    const hasShort = shortRendered.length > 0;
    const totalSteps = hasShort ? 4 : 2;

    const browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
      protocolTimeout: 240000,
    });

    const warnings: string[] = [];
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1000, height: 1400, deviceScaleFactor: 1 });
      await page.evaluateOnNewDocument('window.__name = (fn) => fn;');

      warnings.push(
        ...(await this.renderDocumentPair({
          page,
          subjectName: input.subjectName,
          tickets: fullRendered,
          meta,
          outDir,
          conspectBaseName: 'conspect_full',
          shporyBaseName: 'shpory_full',
          conspectPdfPath: paths.conspectFullPdf,
          shporyPdfPath: paths.shporyFullPdf,
          stepOffset: 0,
          totalSteps,
          labelPrefix: 'Полная версия',
          onProgress: input.onProgress,
        }))
      );

      if (hasShort) {
        warnings.push(
          ...(await this.renderDocumentPair({
            page,
            subjectName: input.subjectName,
            tickets: shortRendered,
            meta,
            outDir,
            conspectBaseName: 'conspect_compact',
            shporyBaseName: 'shpory_short',
            conspectPdfPath: paths.conspectCompactPdf,
            shporyPdfPath: paths.shporyShortPdf,
            stepOffset: 2,
            totalSteps,
            labelPrefix: 'Сокращённая версия',
            onProgress: input.onProgress,
          }))
        );
      }

      for (const warning of warnings) {
        console.warn(`[DocumentBuilder] ${warning}`);
      }
    } finally {
      await browser.close();
    }

    return {
      conspectFullPdf: paths.conspectFullPdf,
      conspectCompactPdf: hasShort ? paths.conspectCompactPdf : undefined,
      shporyFullPdf: paths.shporyFullPdf,
      shporyShortPdf: hasShort ? paths.shporyShortPdf : undefined,
      includedCount: fullRendered.length,
      includedShortCount: shortRendered.length,
    };
  }
}

/** Экранирование текста для HTML-узлов и атрибутов. */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Экранирование TeX: он попадёт в текстовый узел, где браузер развернёт сущности обратно. */
function escapeForHtml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export const documentBuilderService = new DocumentBuilderService();
