import { writeFile, copyFile, rename, mkdir, rm, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname, basename } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import mammoth from 'mammoth';
import TurndownService from 'turndown';
import AdmZip from 'adm-zip';
import { XMLParser, XMLBuilder } from 'fast-xml-parser';
import { PNG } from 'pngjs';
import { Jimp } from 'jimp';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { compilationStorage } from '../storage/CompilationStorage.js';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const BS = String.fromCharCode(92); // '\'

const rawOmml2Mathml = require('omml2mathml');
const omml2mathmlFn: (xml: string) => string =
  typeof rawOmml2Mathml === 'function'
    ? rawOmml2Mathml
    : rawOmml2Mathml?.default || rawOmml2Mathml?.omml2mathml;

const rawMathmlToLatex = require('mathml-to-latex');
const mathmlToLatexFn: (mml: string) => string =
  rawMathmlToLatex?.MathMLToLaTeX?.convert ||
  rawMathmlToLatex?.default?.MathMLToLaTeX?.convert ||
  rawMathmlToLatex?.convert ||
  rawMathmlToLatex?.default;

export interface ConvertTicketInput {
  subjectId: number;
  ticketNumber: number;
  question: string;
  sourceFilePath: string;
  sourceExtension: string;
  authorName?: string;
  editorName?: string;
  sources?: string[];
}

interface CropRect {
  l: number;
  t: number;
  r: number;
  b: number;
}

interface PdfPositionedBlock {
  yTop: number;
  kind: 'text' | 'heading' | 'formula' | 'image';
  content: string;
}

const GREEK_TO_LATEX: Record<string, string> = {
  'α': `${BS}alpha`, 'β': `${BS}beta`, 'γ': `${BS}gamma`, 'δ': `${BS}delta`,
  'ε': `${BS}varepsilon`, 'ζ': `${BS}zeta`, 'η': `${BS}eta`, 'θ': `${BS}theta`,
  'ι': `${BS}iota`, 'κ': `${BS}kappa`, 'λ': `${BS}lambda`, 'μ': `${BS}mu`,
  'ν': `${BS}nu`, 'ξ': `${BS}xi`, 'π': `${BS}pi`, 'ρ': `${BS}rho`,
  'σ': `${BS}sigma`, 'τ': `${BS}tau`, 'υ': `${BS}upsilon`, 'φ': `${BS}varphi`,
  'ϕ': `${BS}phi`, 'χ': `${BS}chi`, 'ψ': `${BS}psi`, 'ω': `${BS}omega`,
  'Γ': `${BS}Gamma`, 'Δ': `${BS}Delta`, 'Θ': `${BS}Theta`, 'Λ': `${BS}Lambda`,
  'Ξ': `${BS}Xi`, 'Π': `${BS}Pi`, 'Σ': `${BS}Sigma`, 'Φ': `${BS}Phi`,
  'Ψ': `${BS}Psi`, 'Ω': `${BS}Omega`,
};

/**
 * Сервис конвертации и автоматического чистового оформления билетов
 * (`.docx`, `.odt`, `.pdf`, `.doc`) в структурированный Markdown + LaTeX.
 */
export class DocumentConverterService {
  private readonly turndown: TurndownService;

  constructor() {
    this.turndown = new TurndownService({
      headingStyle: 'atx',
      bulletListMarker: '-',
      codeBlockStyle: 'fenced',
      emDelimiter: '*',
      strongDelimiter: '**',
    });

    // Сдвигаем заголовки внутри ответа на уровень вниз (H1 -> ##, H2 -> ###)
    this.turndown.addRule('shiftHeadings', {
      filter: ['h1', 'h2', 'h3', 'h4'],
      replacement: (content, node) => {
        const level = Math.min(4, Math.max(2, Number(node.nodeName.charAt(1)) + 1));
        const hashes = '#'.repeat(level);
        const clean = content.replace(/\*\*/g, '').trim();
        return clean ? `\n\n${hashes} ${clean}\n\n` : '';
      },
    });

    // Подстрочные индексы из Word (<sub>2</sub> -> $_{2}$)
    this.turndown.addRule('subscriptToLatex', {
      filter: 'sub',
      replacement: (content) => {
        const clean = content.trim();
        if (!clean) return '';
        const formatted = /[а-яА-ЯёЁ]{2,}/.test(clean) ? `${BS}text{${clean}}` : clean;
        return `$_{${formatted}}$`;
      },
    });

    // Надстрочные степени из Word (<sup>2</sup> -> $^{2}$)
    this.turndown.addRule('superscriptToLatex', {
      filter: 'sup',
      replacement: (content) => {
        const clean = content.trim();
        if (!clean) return '';
        const formatted = /[а-яА-ЯёЁ]{2,}/.test(clean) ? `${BS}text{${clean}}` : clean;
        return `$^{${formatted}}$`;
      },
    });

    // Таблицы HTML -> аккуратные Markdown-таблицы
    this.turndown.addRule('cleanTables', {
      filter: 'table',
      replacement: (_content, node) => {
        const el = node as HTMLElement;
        const trs = Array.from(el.querySelectorAll('tr'));
        if (trs.length === 0) return '';

        const matrix: string[][] = trs.map((tr) =>
          Array.from(tr.querySelectorAll('th, td')).map((cell) =>
            (cell.textContent || '')
              .replace(/\s+/g, ' ')
              .replace(/\|/g, '\\|')
              .trim()
          )
        );

        const colCount = Math.max(...matrix.map((r) => r.length));
        if (colCount === 0) return '';

        const lines = matrix.map((row) => {
          const padded = [...row];
          while (padded.length < colCount) padded.push('');
          return `| ${padded.join(' | ')} |`;
        });

        const sep = `| ${Array(colCount).fill('---').join(' | ')} |`;
        return `\n\n${[lines.at(0)!, sep, ...lines.slice(1)].join('\n')}\n\n`;
      },
    });

    // Не экранируем спецсимволы внутри LaTeX-формул ($...$ и $$...$$)
    this.turndown.escape = (str: string) => {
      return str.replace(/([\\`*_{}[\]()#+\-.!])/g, (match, _p1, offset, fullStr) => {
        const before = fullStr.slice(0, offset);
        const dollarCount = (before.match(/\$/g) || []).length;
        if (dollarCount % 2 === 1) return match;
        if (match === '_' || match === '*' || match === '`' || match === '[' || match === ']') {
          return BS + match;
        }
        return match;
      });
    };
  }

  /**
   * Переводит символы Unicode Mathematical Alphanumeric Symbols (U+1D400..U+1D7FF:
   * 𝑥, 𝑡, 𝑅, 𝑀, 𝑄, 𝑓, 𝑇, 𝟎..𝟗 и др.) в обычные ASCII-символы,
   * чтобы корректно работали индексы, формулы и LaTeX.
   */
  private normalizeMathAlphanumerics(str: string): string {
    let out = '';
    for (const ch of str) {
      const cp = ch.codePointAt(0)!;
      // Mathematical Bold / Italic / Bold Italic / Script / Fraktur / Sans / Monospace
      if (cp >= 0x1d400 && cp <= 0x1d433) {
        // Bold A-Z (1D400..1D419), a-z (1D41A..1D433)
        const offset = cp - 0x1d400;
        out += String.fromCharCode(offset < 26 ? 65 + offset : 97 + (offset - 26));
      } else if (cp >= 0x1d434 && cp <= 0x1d467) {
        // Italic A-Z (1D434..1D44D), a-z (1D44E..1D467)
        const offset = cp - 0x1d434;
        out += String.fromCharCode(offset < 26 ? 65 + offset : 97 + (offset - 26));
      } else if (cp === 0x210e) {
        // Planck constant ℎ -> h
        out += 'h';
      } else if (cp >= 0x1d468 && cp <= 0x1d49b) {
        // Bold Italic A-Z, a-z
        const offset = cp - 0x1d468;
        out += String.fromCharCode(offset < 26 ? 65 + offset : 97 + (offset - 26));
      } else if (cp >= 0x1d5a0 && cp <= 0x1d5d3) {
        // Sans-serif A-Z, a-z
        const offset = cp - 0x1d5a0;
        out += String.fromCharCode(offset < 26 ? 65 + offset : 97 + (offset - 26));
      } else if (cp >= 0x1d5d4 && cp <= 0x1d607) {
        // Sans-serif Bold A-Z, a-z
        const offset = cp - 0x1d5d4;
        out += String.fromCharCode(offset < 26 ? 65 + offset : 97 + (offset - 26));
      } else if (cp >= 0x1d608 && cp <= 0x1d63b) {
        // Sans-serif Italic A-Z, a-z
        const offset = cp - 0x1d608;
        out += String.fromCharCode(offset < 26 ? 65 + offset : 97 + (offset - 26));
      } else if (cp >= 0x1d7ce && cp <= 0x1d7ff) {
        // Mathematical Digits 0-9 (5 наборов по 10)
        out += String.fromCharCode(48 + ((cp - 0x1d7ce) % 10));
      } else {
        out += ch;
      }
    }
    return out;
  }

  /**
   * Конвертирует и оформляет файл решения в черновой `.md`.
   */
  public async convertToDraftMarkdown(input: ConvertTicketInput): Promise<string> {
    const ext = input.sourceExtension.toLowerCase();
    await compilationStorage.ensureSubjectDirs(input.subjectId);
    await compilationStorage.clearTicketImages(input.subjectId, input.ticketNumber);

    let bodyMarkdown = '';

    if (ext === '.docx') {
      bodyMarkdown = await this.convertDocx(input.subjectId, input.ticketNumber, input.sourceFilePath);
    } else if (ext === '.odt') {
      bodyMarkdown = await this.convertOdt(input.subjectId, input.ticketNumber, input.sourceFilePath);
    } else if (ext === '.pdf') {
      bodyMarkdown = await this.convertPdf(input.subjectId, input.ticketNumber, input.sourceFilePath);
    } else if (ext === '.doc') {
      bodyMarkdown = await this.convertLegacyDoc(input.subjectId, input.ticketNumber, input.sourceFilePath);
    } else {
      throw new Error(`Неподдерживаемый формат файла для конвертации: ${ext}`);
    }

    const existingMd = await compilationStorage.readDraftMarkdown(input.subjectId, input.ticketNumber);
    const preservedSources = existingMd ? this.extractExistingSourcesFromFrontmatter(existingMd) : [];
    const mergedSources = input.sources && input.sources.length > 0 ? input.sources : preservedSources;

    const frontmatter = this.buildYamlFrontmatter({
      ticket: input.ticketNumber,
      question: input.question.trim(),
      author: input.authorName?.trim() || '',
      editor: input.editorName?.trim() || '',
      sources: mergedSources,
    });

    const polishedBody = this.beautifyAndFormatMarkdown(bodyMarkdown, input.question);
    const fullMarkdown = `${frontmatter}\n# Билет №${input.ticketNumber}. ${input.question.trim()}\n\n${polishedBody}\n`;

    await this.saveSourcePdf(input.subjectId, input.ticketNumber, input.sourceFilePath, ext).catch((err: any) => {
      console.warn(`source_pdf №${input.ticketNumber}: ${err?.message || err}`);
    });

    return compilationStorage.writeDraftMarkdown(input.subjectId, input.ticketNumber, fullMarkdown);
  }

  private buildYamlFrontmatter(meta: {
    ticket: number;
    question: string;
    author: string;
    editor: string;
    sources: string[];
  }): string {
    const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const sourcesBlock =
      meta.sources.length > 0
        ? `sources:\n${meta.sources.map((s) => `  - "${esc(s)}"`).join('\n')}`
        : 'sources: []';

    return [
      '---',
      `ticket: ${meta.ticket}`,
      `question: "${esc(meta.question)}"`,
      `author: "${esc(meta.author)}"`,
      `editor: "${esc(meta.editor)}"`,
      sourcesBlock,
      '---',
    ].join('\n');
  }

  private extractExistingSourcesFromFrontmatter(rawMd: string): string[] {
    const match = rawMd.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) return [];

    const yamlBody = match[1];
    const inlineMatch = yamlBody.match(/^sources:\s*\[([^\]]*)\]/m);
    if (inlineMatch) {
      return inlineMatch[1]
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    }

    const lines = yamlBody.split(/\r?\n/);
    const sources: string[] = [];
    let inSources = false;

    for (const line of lines) {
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

    return sources;
  }

  private async saveSourcePdf(
    subjectId: number,
    ticketNumber: number,
    sourceFilePath: string,
    ext: string
  ): Promise<void> {
    const { baseDir } = compilationStorage.getSubjectDirs(subjectId);
    const sourcePdfDir = join(baseDir, 'source_pdf');
    await mkdir(sourcePdfDir, { recursive: true });
    const outPdfPath = join(sourcePdfDir, `ticket_${ticketNumber}.pdf`);

    if (ext === '.pdf') {
      await copyFile(sourceFilePath, outPdfPath);
      return;
    }

    await this.runLibreOffice('pdf', sourcePdfDir, sourceFilePath);

    const generatedPath = join(sourcePdfDir, `${basename(sourceFilePath, extname(sourceFilePath))}.pdf`);
    if (existsSync(generatedPath) && generatedPath !== outPdfPath) {
      await rename(generatedPath, outPdfPath);
    }
  }

  // =========================================================================
  // 1. КОНВЕРТАЦИЯ `.docx` (OMML -> MathML -> LaTeX + КАДРИРОВАНИЕ КАРТИНОК)
  // =========================================================================

    private async convertDocx(
    subjectId: number,
    ticketNumber: number,
    filePath: string,
    allowFallback = true
  ): Promise<string> {
    const { imagesDir } = compilationStorage.getSubjectDirs(subjectId);

    let rawBuffer: Buffer;
    let patchedDocxBuffer: Buffer;
    let cropList: CropRect[];

    try {
      rawBuffer = await readFile(filePath);
      const prep = this.preprocessDocxXml(rawBuffer);
      patchedDocxBuffer = prep.patchedDocxBuffer;
      cropList = prep.cropList;
    } catch (err) {
      if (allowFallback) {
        return this.convertLegacyDoc(subjectId, ticketNumber, filePath);
      }
      throw err;
    }

    let imgCounter = 0;

    let result;
    try {
      result = await mammoth.convertToHtml(
    { buffer: patchedDocxBuffer },
      {
        styleMap: [
          "p[style-name='Heading 1'] => h1:fresh",
          "p[style-name='Heading 2'] => h2:fresh",
          "p[style-name='Heading 3'] => h3:fresh",
          "p[style-name='Заголовок 1'] => h1:fresh",
          "p[style-name='Заголовок 2'] => h2:fresh",
          "p[style-name='Заголовок 3'] => h3:fresh",
          "p[style-name='Title'] => h1:fresh",
          "p[style-name='Subtitle'] => h2:fresh",
        ],
              convertImage: mammoth.images.imgElement(async (image) => {
          const currentIdx = imgCounter;
          imgCounter++;

          let buffer = await image.read();
          const mime = (image.contentType || '').toLowerCase();
          const isVectorMetafile =
            mime.includes('wmf') ||
            mime.includes('emf') ||
            this.isWmfOrEmfBuffer(buffer);

          let imgExt = this.mimeToExtension(image.contentType);
          if (isVectorMetafile) {
            buffer = await this.convertVectorMetafileToPng(buffer, ticketNumber, imgCounter);
            imgExt = '.png';
          }

          const imgFileName = `t${ticketNumber}_img${imgCounter}${imgExt}`;
          const imgFullPath = join(imagesDir, imgFileName);

          const crop = cropList.at(currentIdx);
          if (crop && (crop.l > 0 || crop.t > 0 || crop.r > 0 || crop.b > 0)) {
            buffer = await this.applyCropToImageBuffer(buffer, crop).catch(() => buffer);
          }

          await writeFile(imgFullPath, buffer);

          return {
            src: `images/${imgFileName}`,
            alt: `Рисунок ${imgCounter}`,
          };
        }),
      }
    );
    } catch (err: any) {
      if (allowFallback && String(err?.message || err).includes('Could not find main document part')) {
        return this.convertLegacyDoc(subjectId, ticketNumber, filePath);
      }
      throw err;
    }

    return this.turndown.turndown(result.value || '');
  }

  private preprocessDocxXml(docxBuffer: Buffer): {
    patchedDocxBuffer: Buffer;
    cropList: CropRect[];
  } {
    const zip = new AdmZip(docxBuffer);
    const docEntry = zip.getEntry('word/document.xml');
    if (!docEntry) {
      return { patchedDocxBuffer: docxBuffer, cropList: [] };
    }

    const xmlStr = docEntry.getData().toString('utf-8');
    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '@_',
      preserveOrder: true,
      trimValues: false,
    });

    const builder = new XMLBuilder({
      ignoreAttributes: false,
      attributeNamePrefix: '@_',
      preserveOrder: true,
    });

    const parsed = parser.parse(xmlStr);
    const cropList: CropRect[] = [];

    this.transformDocxNodes(parsed, cropList, builder, false);

    const newXmlStr = builder.build(parsed);
    zip.updateFile('word/document.xml', Buffer.from(newXmlStr, 'utf-8'));

    return {
      patchedDocxBuffer: zip.toBuffer(),
      cropList,
    };
  }

  private transformDocxNodes(
    nodes: any[],
    cropList: CropRect[],
    builder: XMLBuilder,
    insideTable = false
  ): void {
    if (!Array.isArray(nodes)) return;

    for (let i = 0; i < nodes.length; i++) {
      const node = nodes.at(i);
      if (!node || typeof node !== 'object') continue;

      if ('m:oMathPara' in node) {
        const latex = this.convertOmmlNodeToLatex(node, 'm:oMathPara', builder);
        nodes[i] = {
          'w:r': [
            {
              'w:t': [
                {
                  '#text': latex
                    ? insideTable
                      ? `$${latex}$`
                      : `\n\n$$${latex}$$\n\n`
                    : '',
                },
              ],
            },
          ],
        };
        continue;
      }

      if ('m:oMath' in node) {
        const latex = this.convertOmmlNodeToLatex(node, 'm:oMath', builder);
        nodes[i] = {
          'w:r': [
            {
              'w:t': [{ '#text': latex ? `$${latex}$` : '' }],
            },
          ],
        };
        continue;
      }

      if ('pic:blipFill' in node) {
        const blipChildren = node['pic:blipFill'] as any[];
        let crop: CropRect = { l: 0, t: 0, r: 0, b: 0 };
        for (const child of blipChildren) {
          if (child && typeof child === 'object' && 'a:srcRect' in child) {
            const attrs = child[':@'] || {};
            crop = {
              l: Math.max(0, Number(attrs['@_l'] || 0) / 1000),
              t: Math.max(0, Number(attrs['@_t'] || 0) / 1000),
              r: Math.max(0, Number(attrs['@_r'] || 0) / 1000),
              b: Math.max(0, Number(attrs['@_b'] || 0) / 1000),
            };
          }
        }
        cropList.push(crop);
      }

      const nextInsideTable = insideTable || 'w:tbl' in node || 'w:tc' in node;
      for (const [key, val] of Object.entries(node)) {
        if (key !== ':@' && key !== '#text' && Array.isArray(val)) {
          this.transformDocxNodes(val, cropList, builder, nextInsideTable);
        }
      }
    }
  }

  private convertOmmlNodeToLatex(node: any, rootTag: 'm:oMath' | 'm:oMathPara', builder: XMLBuilder): string {
    // 1. Сначала пробуем наш точный OMML -> LaTeX парсер (правильно держит интегралы, акценты и скобки)
    const directLatex = this.cleanConvertedLatex(this.fallbackOmmlToLatex(node[rootTag]));
    if (directLatex) {
      return directLatex;
    }

    // 2. Резервный вариант через omml2mathml + mathml-to-latex
    try {
      const cloned = {
        [rootTag]: node[rootTag],
        ':@': {
          ...(node[':@'] || {}),
          '@_xmlns:m': 'http://openxmlformats.org',
        },
      };
      const ommlXml = builder.build([cloned]);
      const mathml = omml2mathmlFn(ommlXml);
      if (mathml) {
        const latex = mathmlToLatexFn(mathml);
        if (latex && latex.trim().length > 0) {
          return this.cleanConvertedLatex(latex);
        }
      }
    } catch {}

    return '';
  }

  private cleanConvertedLatex(raw: string): string {
    let res = raw
      .replace(/[\u2061\u2062\u2063\u200B\uFEFF]/g, '')
      .replace(/\$/g, '')
      .replace(/│/g, '|')
      .replace(/\s+/g, ' ')
      .trim();

    // Экранируем неэкранированный % внутри LaTeX
    res = res.replace(/(?<!\\)%/g, `${BS}%`);

    // Заменяем оставшиеся Unicode-символы внутри LaTeX на стандартные команды
    res = this.unicodeMathToLatex(res);

    // Если уже были \text{...}, временно выносим их, чтобы не было вложенных \text{\text{...}}
    const existingTexts: string[] = [];
    res = res.replace(/\\text\{([^}]*)\}/g, (_m, inner) => {
      const idx = existingTexts.push(inner) - 1;
      return `@@TXT_${idx}@@`;
    });

    // Оборачиваем любые русские слова/фразы (включая однобуквенные предлоги "к", "а", "и") с пробелами по краям
    res = res.replace(/(\s*)([а-яА-ЯёЁ]+(?:[\s/-]+[а-яА-ЯёЁ]+)*)(\s*)/g, (_m, sp1, words, sp2) => {
      return `${sp1 ? ' ' : ''}${BS}text{${sp1 ? ' ' : ''}${words}${sp2 ? ' ' : ''}}${sp2 ? ' ' : ''}`;
    });

    // Возвращаем ранее сохранённые \text{...}
    res = res.replace(/@@TXT_(\d+)@@/g, (_m, idxStr) => `${BS}text{${existingTexts[Number(idxStr)]}}`);

    return res.replace(/\s+/g, ' ').trim();
  }

  private getOmmlPropVal(prNodes: any[], propTag: string): string | undefined {
    if (!Array.isArray(prNodes)) return undefined;
    const prop = prNodes.find((n: any) => n && typeof n === 'object' && propTag in n);
    return prop?.[':@']?.['@_m:val'];
  }

  private fallbackOmmlToLatex(nodes: any): string {
    if (!Array.isArray(nodes)) return '';
    let out = '';

    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      if ('#text' in node) {
        out += this.unicodeMathToLatex(String(node['#text']));
        continue;
      }

      for (const [tag, children] of Object.entries(node)) {
        if (tag === ':@') continue;
        const arr = Array.isArray(children) ? children : [];

        if (tag === 'm:f') {
          const num = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:num')).trim();
          const den = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:den')).trim();
          out += `${BS}frac{${num}}{${den}}`;
        } else if (tag === 'm:rad') {
          const deg = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:deg')).trim();
          const base = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:e')).trim();
          out += deg ? `${BS}sqrt[${deg}]{${base}}` : `${BS}sqrt{${base}}`;
        } else if (tag === 'm:d') {
          // Скобки, модули |...|, фигурные скобки, системы уравнений (m:dPr -> begChr / endChr / sepChr)
          const dPr = this.findOmmlChild(arr, 'm:dPr');
          const begChr = this.getOmmlPropVal(dPr, 'm:begChr') ?? '(';
          const endChr = this.getOmmlPropVal(dPr, 'm:endChr') ?? ')';
          const sepChr = this.getOmmlPropVal(dPr, 'm:sepChr') ?? '|';

          const eParts = arr
            .filter((n: any) => n && typeof n === 'object' && 'm:e' in n)
            .map((n: any) => this.fallbackOmmlToLatex(n['m:e']).trim());

          const mapDelim = (ch: string, isLeft: boolean): string => {
            if (!ch || ch === '') return isLeft ? `${BS}left.` : `${BS}right.`;
            if (ch === '{') return `${BS}left${BS}{`;
            if (ch === '}') return `${BS}right${BS}}`;
            if (ch === '|') return isLeft ? `${BS}left|` : `${BS}right|`;
            if (ch === '‖' || ch === '∥') return isLeft ? `${BS}left${BS}|` : `${BS}right${BS}|`;
            return isLeft ? `${BS}left${ch}` : `${BS}right${ch}`;
          };

          const inner = eParts.join(` ${sepChr} `);
          out += `${mapDelim(begChr, true)}${inner}${mapDelim(endChr, false)}`;
        } else if (tag === 'm:acc') {
          // Акценты над символом: крышка \hat{x}, вектор \vec{x}, точка \dot{x}, черта \bar{x}
          const accPr = this.findOmmlChild(arr, 'm:accPr');
          const chr = this.getOmmlPropVal(accPr, 'm:chr') ?? '̂';
          const base = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:e')).trim();

          const accMap: Record<string, string> = {
            '̂': `${BS}hat`,
            '^': `${BS}hat`,
            'ˆ': `${BS}hat`,
            '̃': `${BS}tilde`,
            '~': `${BS}tilde`,
            '˜': `${BS}tilde`,
            '̄': `${BS}bar`,
            '¯': `${BS}bar`,
            '‾': `${BS}overline`,
            '⃗': `${BS}vec`,
            '→': `${BS}vec`,
            '˙': `${BS}dot`,
            '̇': `${BS}dot`,
            '¨': `${BS}ddot`,
            '̈': `${BS}ddot`,
          };
          const cmd = accMap[chr] || `${BS}hat`;
          out += `${cmd}{${base}}`;
        } else if (tag === 'm:bar') {
          const barPr = this.findOmmlChild(arr, 'm:barPr');
          const pos = this.getOmmlPropVal(barPr, 'm:pos') ?? 'top';
          const base = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:e')).trim();
          out += pos === 'bot' ? `${BS}underline{${base}}` : `${BS}overline{${base}}`;
        } else if (tag === 'm:sSub') {
          const base = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:e')).trim();
          const sub = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:sub')).trim();
          out += `{${base}}_{${sub}}`;
        } else if (tag === 'm:sSup') {
          const base = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:e')).trim();
          const sup = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:sup')).trim();
          out += `{${base}}^{${sup}}`;
        } else if (tag === 'm:sSubSup') {
          const base = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:e')).trim();
          const sub = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:sub')).trim();
          const sup = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:sup')).trim();
          out += `{${base}}_{${sub}}^{${sup}}`;
        } else if (tag === 'm:nary') {
          // Интегралы, суммы, произведения — читаем точный символ оператора из m:naryPr -> m:chr!
          const naryPr = this.findOmmlChild(arr, 'm:naryPr');
          const chr = this.getOmmlPropVal(naryPr, 'm:chr') ?? '∫';
          const sub = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:sub')).trim();
          const sup = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:sup')).trim();
          const expr = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:e')).trim();

          const naryMap: Record<string, string> = {
            '∫': `${BS}int`,
            '∬': `${BS}iint`,
            '∭': `${BS}iiint`,
            '∮': `${BS}oint`,
            '∑': `${BS}sum`,
            '∏': `${BS}prod`,
            '⋃': `${BS}bigcup`,
            '⋂': `${BS}bigcap`,
          };
          const opCmd = naryMap[chr] || `${BS}int`;
          out += `${opCmd}${sub ? `_{${sub}}` : ''}${sup ? `^{${sup}}` : ''} ${expr}`;
        } else if (tag === 'm:limLow') {
          const base = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:e')).trim();
          const lim = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:lim')).trim();
          out += `${BS}lim_{${lim}} ${base}`;
        } else if (tag === 'm:func') {
          const fname = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:fName')).trim();
          const expr = this.fallbackOmmlToLatex(this.findOmmlChild(arr, 'm:e')).trim();
          out += `${fname}${expr}`;
        } else if (tag === 'm:m') {
          // Матрицы / системы уравнений
          const rows = arr
            .filter((n: any) => n && typeof n === 'object' && 'm:mr' in n)
            .map((mr: any) =>
              (mr['m:mr'] as any[])
                .filter((c: any) => c && typeof c === 'object' && 'm:e' in c)
                .map((c: any) => this.fallbackOmmlToLatex(c['m:e']).trim())
                .join(' & ')
            );
          out += `${BS}begin{matrix} ${rows.join(` ${BS}${BS} `)} ${BS}end{matrix}`;
        } else if (tag.endsWith('Pr')) {
          // Игнорируем свойства
        } else {
          out += this.fallbackOmmlToLatex(arr);
        }
      }
    }
    return out;
  }

  private findOmmlChild(nodes: any[], tagName: string): any[] {
    const found = nodes.find((n: any) => n && typeof n === 'object' && tagName in n);
    return found ? (found[tagName] as any[]) : [];
  }

  private unicodeMathToLatex(str: string): string {
    // Комбинируемые диакритические знаки после символа: İ -> \dot{I}, x̂ -> \hat{x}, a⃗ -> \vec{a}
    const normalizedStr = this.normalizeMathAlphanumerics(str)
      .replace(/([A-Za-zα-ωΑ-Ω])\s*[\u0307˙]/g, `${BS}dot{$1}`)
      .replace(/([A-Za-zα-ωΑ-Ω])\s*[\u0302ˆ]/g, `${BS}hat{$1}`)
      .replace(/([A-Za-zα-ωΑ-Ω])\s*[\u20D7→]/g, `${BS}vec{$1}`)
      .replace(/([A-Za-zα-ωΑ-Ω])\s*[\u0304¯]/g, `${BS}bar{$1}`);

    const extraMap: Record<string, string> = {
      '×': `${BS}cdot `, '⋅': `${BS}cdot `, '·': `${BS}cdot `, '÷': `${BS}div `,
      '±': `${BS}pm `, '∓': `${BS}mp `, '≈': `${BS}approx `, '≠': `${BS}neq `,
      '≤': `${BS}le `, '≥': `${BS}ge `, '≪': `${BS}ll `, '≫': `${BS}gg `,
      '∞': `${BS}infty `, '∂': `${BS}partial `, '∇': `${BS}nabla `,
      '∫': `${BS}int `, '∬': `${BS}iint `, '∮': `${BS}oint `,
      '∑': `${BS}sum `, '∏': `${BS}prod `, '√': `${BS}sqrt `,
      '→': `${BS}to `, '⇒': `${BS}Rightarrow `, '⇔': `${BS}Leftrightarrow `,
      '∈': `${BS}in `, '∉': `${BS}notin `, '⊂': `${BS}subset `, '∪': `${BS}cup `, '∩': `${BS}cap `,
      '∀': `${BS}forall `, '∃': `${BS}exists `, '°': `^{${BS}circ}`,
      '²': '^{2}', '³': '^{3}', '¹': '^{1}',
    };
    let res = '';
    for (const ch of normalizedStr) {
      if (GREEK_TO_LATEX[ch]) {
        res += `${GREEK_TO_LATEX[ch]} `;
      } else if (extraMap[ch]) {
        res += extraMap[ch];
      } else {
        res += ch;
      }
    }
    return res;
  }

  private convertUnicodeScriptsToLatex(text: string): string {
    const supMap: Record<string, string> = {
      '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4',
      '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
      '⁺': '+', '⁻': '-', '⁼': '=', '⁽': '(', '⁾': ')',
      'ᵃ': 'a', 'ᵇ': 'b', 'ᶜ': 'c', 'ᵈ': 'd', 'ᵉ': 'e', 'ᶠ': 'f', 'ᵍ': 'g',
      'ʰ': 'h', 'ⁱ': 'i', 'ʲ': 'j', 'ᵏ': 'k', 'ˡ': 'l', 'ᵐ': 'm', 'ⁿ': 'n',
      'ᵒ': 'o', 'ᵖ': 'p', 'ʳ': 'r', 'ˢ': 's', 'ᵗ': 't', 'ᵘ': 'u', 'ᵛ': 'v',
      'ʷ': 'w', 'ˣ': 'x', 'ʸ': 'y', 'ᶻ': 'z',
      'ᵅ': `${BS}alpha`, 'ᵝ': `${BS}beta`, 'ᵞ': `${BS}gamma`, 'ᵟ': `${BS}delta`,
      'ᵋ': `${BS}varepsilon`, 'ᶿ': `${BS}theta`, 'ᶥ': `${BS}iota`, 'ᶲ': `${BS}varphi`,
    };
    const subMap: Record<string, string> = {
      '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4',
      '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9',
      '₊': '+', '₋': '-', '₌': '=', '₍': '(', '₎': ')',
      'ₐ': 'a', 'ₑ': 'e', 'ₒ': 'o', 'ₓ': 'x', 'ᵢ': 'i', 'ᵣ': 'r', 'ᵤ': 'u', 'ᵥ': 'v',
      'ₕ': 'h', 'ₖ': 'k', 'ₗ': 'l', 'ₘ': 'm', 'ₙ': 'n', 'ₚ': 'p', 'ₛ': 's', 'ₜ': 't',
    };

    const supRegex = /([A-Za-z0-9α-ωΑ-Ω∫∑)\]}])([⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᵅᵝᵞᵟᵋᶿᶥᶲ]+)/g;
    const subRegex = /([A-Za-z0-9α-ωΑ-Ω∫∑)\]}])([₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₒₓᵢᵣᵤᵥₕₖₗₘₙₚₛₜ]+)/g;

    let out = text.replace(subRegex, (_m, base, subChars) => {
      const mapped = [...subChars].map((c) => subMap[c] || c).join('');
      return `${base}$_{${mapped}}$`;
    });

    out = out.replace(supRegex, (_m, base, supChars) => {
      const mapped = [...supChars].map((c) => supMap[c] || c).join('');
      return `${base}$^{${mapped}}$`;
    });

    // Если после _{...}$ сразу идёт юникод-надстрочный символ (например ∫₀ᵋ или ∫₀ˡ)
    out = out.replace(/(\$_\{[^}]+\}\$)\s*([⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᵅᵝᵞᵟᵋᶿᶥᶲ]+)/g, (_m, subPart, supChars) => {
      const mapped = [...supChars].map((c) => supMap[c] || c).join('');
      return `${subPart}$^{${mapped}}$`;
    });

    // Склеиваем соседние блоки индексов/степеней: ∫$_{0}$$^{l}$ -> ∫$_{0}^{l}$
    out = out.replace(/([∫∑])\$_\{([^}]+)\}\$\$\^\{([^}]+)\}\$/g, '$1$_{$2}^{$3}$');

    return out;
}

  private async applyCropToImageBuffer(buffer: Buffer, crop: CropRect): Promise<Buffer> {
    const img = await Jimp.read(buffer);
    const w = img.width;
    const h = img.height;
    const x = Math.round((w * crop.l) / 100);
    const y = Math.round((h * crop.t) / 100);
    const cropW = Math.max(10, Math.round(w - x - (w * crop.r) / 100));
    const cropH = Math.max(10, Math.round(h - y - (h * crop.b) / 100));
    if (cropW >= w && cropH >= h) return buffer;
    img.crop({ x, y, w: Math.min(w - x, cropW), h: Math.min(h - y, cropH) });
    return img.getBuffer('image/png');
  }

  private isWmfOrEmfBuffer(buf: Buffer): boolean {
    if (buf.length < 44) return false;
    // WMF Aldus Placeable Header: D7 CD C6 9A
    if (buf[0] === 0xd7 && buf[1] === 0xcd && buf[2] === 0xc6 && buf[3] === 0x9a) return true;
    // EMF Signature " EMF" at offset 40: 20 45 4D 46
    if (buf[40] === 0x20 && buf[41] === 0x45 && buf[42] === 0x4d && buf[43] === 0x46) return true;
    return false;
  }

  private async convertVectorMetafileToPng(
    buffer: Buffer,
    ticketNumber: number,
    imgIndex: number
  ): Promise<Buffer> {
    const tempDir = join(tmpdir(), `stb_wmf_${Date.now()}_${ticketNumber}_${imgIndex}`);
    await mkdir(tempDir, { recursive: true });

    try {
      const isEmf = buffer.length >= 44 && buffer[40] === 0x20 && buffer[41] === 0x45;
      const inPath = join(tempDir, `formula.${isEmf ? 'emf' : 'wmf'}`);
      const outPath = join(tempDir, 'formula.png');

      await writeFile(inPath, buffer);
      await this.runLibreOffice('png', tempDir, inPath);

      if (existsSync(outPath)) {
        const rawPng = await readFile(outPath);
        try {
          const img = await Jimp.read(rawPng);
          img.autocrop({ tolerance: 0.02, cropOnlyFrames: false });
          return await img.getBuffer('image/png');
        } catch {
          return rawPng;
        }
      }
      return buffer;
    } catch {
      return buffer;
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // =========================================================================
  // 2. КОНВЕРТАЦИЯ `.doc` (ЧЕРЕЗ LIBREOFFICE -> `.docx`)
  // =========================================================================

  private async convertLegacyDoc(subjectId: number, ticketNumber: number, filePath: string): Promise<string> {
    const tempDir = join(tmpdir(), `stb_doc_${Date.now()}_${ticketNumber}`);
    await mkdir(tempDir, { recursive: true });

    try {
      await this.runLibreOffice('docx', tempDir, filePath);

      const convertedName = `${basename(filePath, extname(filePath))}.docx`;
      const convertedPath = join(tempDir, convertedName);

      if (!existsSync(convertedPath)) {
        throw new Error('LibreOffice не создал выходной .docx файл.');
      }

      return await this.convertDocx(subjectId, ticketNumber, convertedPath, false);
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async runLibreOffice(
    convertTo: 'pdf' | 'png' | 'docx',
    outDir: string,
    inputPath: string
  ): Promise<void> {
    const sofficeCmd = await this.findLibreOfficeBinary();
    const profileDir = join(tmpdir(), `stb_lo_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
    await mkdir(profileDir, { recursive: true });
    const profileUrl = encodeURI(`file:///${profileDir.replace(/\\/g, '/')}`);

    const args = [
      `-env:UserInstallation=${profileUrl}`,
      '--headless',
      '--norestore',
      '--nofirststartwizard',
      '--convert-to',
      convertTo,
      '--outdir',
      outDir,
      inputPath,
    ];

    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(sofficeCmd, args, {
          stdio: 'ignore',
          windowsHide: true,
        });

        const timer = setTimeout(() => {
          child.kill();
          reject(new Error(`LibreOffice timeout (${convertTo})`));
        }, 25000);

        child.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });

        child.on('close', (code) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(`LibreOffice exit code ${code}`));
        });
      });
    } finally {
      setTimeout(() => {
        rm(profileDir, { recursive: true, force: true }).catch(() => {});
      }, 1500);
    }
  }

  private async findLibreOfficeBinary(): Promise<string> {
    const candidates =
      process.platform === 'win32'
        ? [
            'soffice.com',
            'soffice',
            'C:\\Program Files\\LibreOffice\\program\\soffice.com',
            'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
            'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.com',
            'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
          ]
        : ['soffice', 'libreoffice'];

    for (const cmd of candidates) {
      try {
        await execFileAsync(cmd, ['--version'], { timeout: 10000, windowsHide: true });
        return cmd;
      } catch {}
    }

    throw new Error(
      'Для конвертации старого формата .doc требуется установленный LibreOffice (soffice) в системе.'
    );
  }

  // =========================================================================
  // 3. КОНВЕРТАЦИЯ `.pdf` (СТРУКТУРА, ЗАГОЛОВКИ, ФОРМУЛЫ, КАРТИНКИ ПО Y)
  // =========================================================================

  private async convertPdf(subjectId: number, ticketNumber: number, filePath: string): Promise<string> {
    const { imagesDir } = compilationStorage.getSubjectDirs(subjectId);
    const loadingTask = pdfjsLib.getDocument({
      url: filePath,
      useSystemFonts: true,
      disableFontFace: true,
    });

    const pdfDoc = await loadingTask.promise;
    const allPagesMarkdown: string[] = [];
    let imgCounter = 0;

    for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      const viewport = page.getViewport({ scale: 1.0 });
      const pageHeight = viewport.height;
      const pageWidth = viewport.width;
      const positionedBlocks: PdfPositionedBlock[] = [];

      const textContent = await page.getTextContent();

      interface RawTextItem {
        str: string;
        x: number;
        yTop: number;
        width: number;
        fontSize: number;
        isBold: boolean;
      }

      const rawItems: RawTextItem[] = [];
      const fontSizes: number[] = [];

      for (const item of textContent.items) {
        if (!('str' in item) || !item.str.trim()) continue;
        const tr = Array.isArray(item.transform) ? item.transform : [];
        const x = tr.at(4) ?? 0;
        const pdfY = tr.at(5) ?? 0;
        const fontSize = Math.round(Math.abs(tr.at(3) ?? tr.at(0) ?? 12) * 10) / 10;
        const yTop = pageHeight - pdfY;
        const width = 'width' in item ? Number((item as any).width) : (item as any).str.length * fontSize * 0.5;
        const fontName = 'fontName' in item ? String(item.fontName) : '';
        const isBold = /bold|black|heavy|demi/i.test(fontName);
        const normStr = this.normalizeMathAlphanumerics(item.str);

        // Отсеиваем только технические номера страниц в самом верхнем/нижнем колонтитуле ("1", "2", "1 / 2")
        if (yTop < 45 || yTop > pageHeight - 50) {
          if (/^[-–—]?\s*\d{1,3}(?:\s*\/\s*\d{1,3})?\s*[-–—]?$/.test(normStr.trim())) {
            continue;
          }
        }

        rawItems.push({ str: normStr, x, yTop, width, fontSize, isBold });
        if (normStr.trim().length > 2) fontSizes.push(fontSize);
      }

      fontSizes.sort((a, b) => a - b);
      const medianFontSize = fontSizes.length > 0 ? fontSizes[Math.floor(fontSizes.length / 2)]! : 12;

      rawItems.sort((a, b) => {
        if (Math.abs(a.yTop - b.yTop) <= 4.5) return a.x - b.x;
        return a.yTop - b.yTop;
      });

      interface TextLine {
        yTop: number;
        minX: number;
        maxX: number;
        text: string;
        fontSize: number;
        isBold: boolean;
        consumed?: boolean;
      }

      const textLines: TextLine[] = [];
      let curLineItems: RawTextItem[] = [];
      let baseLineY: number | null = null;
      let baseFontSize: number = medianFontSize;

      const flushLine = () => {
        if (curLineItems.length === 0) return;
        let lineStr = '';
        let boldChars = 0;
        let totalChars = 0;

        for (let k = 0; k < curLineItems.length; k++) {
          const it = curLineItems.at(k)!;
          const prev = k > 0 ? curLineItems.at(k - 1)! : null;
          const clean = it.str.trim();

          totalChars += clean.length;
          if (it.isBold) boldChars += clean.length;

          const isSmaller = it.fontSize < baseFontSize * 0.86;
          const dy = baseLineY !== null ? it.yTop - baseLineY : 0;

          if (prev && isSmaller && dy > 1.2 && dy < 8 && clean.length <= 6) {
            const sub = /[а-яА-ЯёЁ]{2,}/.test(clean) ? `${BS}text{${clean}}` : clean;
            lineStr += `$_{${sub}}$`;
          } else if (prev && isSmaller && dy < -1.2 && dy > -8 && clean.length <= 8 && clean !== '′') {
            const sup = /[а-яА-ЯёЁ]{2,}/.test(clean) ? `${BS}text{${clean}}` : clean;
            lineStr += `$^{${sup}}$`;
          } else {
            const gapX = prev ? it.x - (prev.x + prev.width) : 0;
            const needSpace =
              lineStr.length > 0 &&
              !lineStr.endsWith(' ') &&
              !lineStr.endsWith('-') &&
              !it.str.startsWith(' ') &&
              gapX > 1.2;
            lineStr += (needSpace ? ' ' : '') + it.str;
          }
        }

        // Убираем случайные пробелы между переменной и её числовым индексом в PDF ("f 0" -> "f0", "T 0" -> "T0")
        const trimmed = lineStr
          .replace(/\b([A-Za-zα-ωΑ-Ω])\s+(\d{1,2})\b/g, '$1$2')
          .trim();

        const firstIt = curLineItems.at(0)!;
        const lastIt = curLineItems.at(-1)!;
        if (trimmed && !this.isChartAxisNoise(trimmed)) {
          textLines.push({
            yTop: baseLineY ?? 0,
            minX: firstIt.x,
            maxX: lastIt.x + lastIt.width,
            text: trimmed,
            fontSize: baseFontSize,
            isBold: totalChars > 0 && boldChars / totalChars > 0.75,
          });
        }

        curLineItems = [];
        baseLineY = null;
      };

      for (const it of rawItems) {
        if (baseLineY === null || Math.abs(it.yTop - baseLineY) <= 5.0) {
          if (baseLineY === null) {
            baseLineY = it.yTop;
            baseFontSize = it.fontSize;
          }
          curLineItems.push(it);
        } else {
          flushLine();
          baseLineY = it.yTop;
          baseFontSize = it.fontSize;
          curLineItems.push(it);
        }
      }
      flushLine();

      // Склеиваем двухэтажные дроби и пределы интегралов (строка сверху + формула посередине + строка снизу)
      for (let i = 0; i < textLines.length; i++) {
        const mid = textLines[i]!;
        if (mid.consumed) continue;

        const prev = i > 0 && !textLines[i - 1]!.consumed ? textLines[i - 1]! : null;
        const next = i + 1 < textLines.length && !textLines[i + 1]!.consumed ? textLines[i + 1]! : null;

        if (
          prev &&
          next &&
          Math.abs(mid.yTop - prev.yTop) <= 18 &&
          Math.abs(next.yTop - mid.yTop) <= 18 &&
          prev.text.length <= 32 &&
          next.text.length <= 32 &&
          Math.abs(prev.minX - next.minX) <= 45 &&
          /[=+\-−*/∫]/.test(mid.text)
        ) {
          if (mid.text.includes('∫')) {
            const topLim = prev.text.trim();
            const botLim = next.text.trim();
            mid.text = mid.text.replace('∫', `∫_{${botLim}}^{${topLim}}`);
            prev.consumed = true;
            next.consumed = true;
          } else if (/(?:=|−|-|\+)\s*[A-Za-z0-9]*\s*$/.test(mid.text)) {
            const num = prev.text.trim();
            const den = next.text.trim();
            const numParts = num.split(/\s+/);
            const denParts = den.split(/\s+/);
            if (numParts.length === 2 && denParts.length === 2 && mid.text.includes('=')) {
              const eqSides = mid.text.split('=');
              if (eqSides.length >= 3) {
                mid.text = `${eqSides[0]!.trim()} = ${eqSides[1]!.trim()}${BS}frac{${numParts[0]}}{${denParts[0]}} = ${eqSides[2]!.trim()}${BS}frac{${numParts[1]}}{${denParts[1]}}`;
                prev.consumed = true;
                next.consumed = true;
                continue;
              }
            }
            mid.text = `${mid.text.trim()} ${BS}frac{${num}}{${den}}`;
            prev.consumed = true;
            next.consumed = true;
          }
        }
      }

      const activeLines = textLines.filter((l) => !l.consumed);

      // Определяем базовое левое поле страницы
      const leftMargins = activeLines.map((l) => l.minX).sort((a, b) => a - b);
      const baseLeftMargin = leftMargins.length > 0 ? leftMargins[Math.floor(leftMargins.length * 0.15)]! : 50;

      // Склеиваем строки в структурные блоки
      let paraBuffer = '';
      let paraStartY = 0;

      const flushParagraph = () => {
        if (!paraBuffer) return;
        positionedBlocks.push({ yTop: paraStartY, kind: 'text', content: paraBuffer });
        paraBuffer = '';
      };

      for (let i = 0; i < activeLines.length; i++) {
        const line = activeLines[i]!;
        const prevLine = i > 0 ? activeLines[i - 1]! : null;
        const verticalGap = prevLine ? line.yTop - prevLine.yTop : 0;

        // Выключная формула
        const isCentered = line.minX > baseLeftMargin + pageWidth * 0.14 && line.text.length < 90;
        if (
          (isCentered && this.looksLikeStandaloneFormula(line.text)) ||
          line.text.includes(`${BS}frac{`) ||
          line.text.includes('∫_{')
        ) {
          flushParagraph();
          positionedBlocks.push({
            yTop: line.yTop,
            kind: 'formula',
            content: `$$${this.convertPlainFormulaToLatex(line.text)}$$`,
          });
          continue;
        }

        // Маркированный/нумерованный список
        const hasExplicitBullet = /^([-•*▪–—]|\d+[.)]|[а-яА-Яa-zA-Z][.)])\s+/.test(line.text);
        const isIndentedBulletStart =
          !hasExplicitBullet &&
          line.minX > baseLeftMargin + 14 &&
          !isCentered &&
          prevLine !== null &&
          verticalGap > 13.5 &&
          !/^(где|при этом|формула|основная формула)/i.test(line.text);

        const formattedLineText = hasExplicitBullet
          ? line.text.replace(/^[•▪–—]\s+/, '- ')
          : isIndentedBulletStart
            ? `- ${line.text}`
            : line.text;

        const isNewListItem = hasExplicitBullet || isIndentedBulletStart;

        if (!paraBuffer) {
          paraBuffer = formattedLineText;
          paraStartY = line.yTop;
        } else if (verticalGap > 16 || isNewListItem) {
          flushParagraph();
          paraBuffer = formattedLineText;
          paraStartY = line.yTop;
        } else if (paraBuffer.endsWith('-')) {
          paraBuffer = paraBuffer.slice(0, -1) + line.text;
        } else {
          paraBuffer += ' ' + line.text;
        }
      }
      flushParagraph();

      // Извлекаем растровые картинки со страницы (включая невысокие однострочные формулы)
      try {
        const opList = await page.getOperatorList();
        const seenObjIds = new Set<string>();
        let currentCtm: number[] = [1, 0, 0, 1, 0, 0];
        const ctmStack: number[][] = [];

        for (let i = 0; i < opList.fnArray.length; i++) {
          const fn = opList.fnArray.at(i);
          const args = opList.argsArray.at(i);

          if (fn === pdfjsLib.OPS.save) {
            ctmStack.push([...currentCtm]);
          } else if (fn === pdfjsLib.OPS.restore) {
            currentCtm = ctmStack.pop() || [1, 0, 0, 1, 0, 0];
          } else if (fn === pdfjsLib.OPS.transform && Array.isArray(args) && args.length >= 6) {
            currentCtm = this.multiplyPdfMatrices(currentCtm, args as number[]);
          } else if (fn === pdfjsLib.OPS.paintImageXObject) {
            const objId = args?.at(0);
            if (!objId || seenObjIds.has(objId)) continue;
            seenObjIds.add(objId);

            const imgObj: any = await new Promise((resolve) => {
              page.objs.get(objId, (obj: any) => resolve(obj));
            });

            if (imgObj && imgObj.width && imgObj.height && imgObj.data) {
              if (imgObj.width < 12 || imgObj.height < 10) continue;

              const imgBottomPdfY = currentCtm.at(5) ?? 0;
              const imgRenderedHeight = Math.abs(currentCtm.at(3) ?? 30);
              const imgAnchorY = Math.max(0, pageHeight - (imgBottomPdfY + imgRenderedHeight * 0.35));

              imgCounter++;
              const imgFileName = `t${ticketNumber}_img${imgCounter}.png`;
              await this.savePdfImageToPng(imgObj, join(imagesDir, imgFileName));

              positionedBlocks.push({
                yTop: imgAnchorY,
                kind: 'image',
                content: `![Рисунок ${imgCounter}](images/${imgFileName})`,
              });
            }
          }
        }
      } catch (imgErr) {
        console.warn(`DocumentConverterService: Не удалось извлечь картинки со стр. ${pageNum} PDF:`, imgErr);
      }

      positionedBlocks.sort((a, b) => a.yTop - b.yTop);

      const pageMd = positionedBlocks.map((b) => b.content).join('\n\n');
      if (pageMd.trim()) {
        allPagesMarkdown.push(pageMd);
      }
    }

    return allPagesMarkdown.join('\n\n');
  }

  private isChartAxisNoise(line: string): boolean {
    const clean = line.trim();
    return /^(\d+(.\d+)?\s+){3,}\d+(.\d+)?(\s*[a-zA-Zа-яА-Я%°,]+)?$/.test(clean);
  }

  private isPageNumberOnly(line: string, yTop: number, pageHeight: number): boolean {
    const clean = line.trim();
    const isNearEdge = yTop < 45 || yTop > pageHeight - 45;
    return isNearEdge && /^[-–—]?\s*\d{1,3}\s*[-–—]?$/.test(clean);
  }

  private multiplyPdfMatrices(m1: number[], m2: number[]): number[] {
    const a1 = m1.at(0)!, b1 = m1.at(1)!, c1 = m1.at(2)!, d1 = m1.at(3)!, e1 = m1.at(4)!, f1 = m1.at(5)!;
    const a2 = m2.at(0)!, b2 = m2.at(1)!, c2 = m2.at(2)!, d2 = m2.at(3)!, e2 = m2.at(4)!, f2 = m2.at(5)!;
    return [
      a1 * a2 + b1 * c2,
      a1 * b2 + b1 * d2,
      c1 * a2 + d1 * c2,
      c1 * b2 + d1 * d2,
      e1 * a2 + f1 * c2 + e2,
      e1 * b2 + f1 * d2 + f2,
    ];
  }

  private async savePdfImageToPng(
    imgObj: { width: number; height: number; data: Uint8Array | Uint8ClampedArray },
    outPath: string
  ): Promise<void> {
    const { width, height, data } = imgObj;
    const png = new PNG({ width, height });
    const pixelCount = width * height;

    if (data.length === pixelCount * 4) {
      png.data.set(data);
    } else if (data.length === pixelCount * 3) {
      for (let i = 0, j = 0; i < data.length; i += 3, j += 4) {
        png.data[j] = data[i];
        png.data[j + 1] = data[i + 1];
        png.data[j + 2] = data[i + 2];
        png.data[j + 3] = 255;
      }
    } else if (data.length === pixelCount) {
      for (let i = 0, j = 0; i < data.length; i++, j += 4) {
        const v = data[i];
        png.data[j] = v;
        png.data[j + 1] = v;
        png.data[j + 2] = v;
        png.data[j + 3] = 255;
      }
    } else {
      throw new Error(`Неподдерживаемый буфер PDF-изображения (${data.length} байт)`);
    }

    await writeFile(outPath, PNG.sync.write(png));
  }

  // =========================================================================
  // 4. КОНВЕРТАЦИЯ `.odt` (ZIP + content.xml + Object*/content.xml + Pictures/)
  // =========================================================================

  private async convertOdt(subjectId: number, ticketNumber: number, filePath: string): Promise<string> {
    const { imagesDir } = compilationStorage.getSubjectDirs(subjectId);
    const zip = new AdmZip(filePath);
    const imageMap = new Map<string, string>();
    const mathObjectMap = new Map<string, string>();
    let imgCounter = 0;

    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '@_',
      preserveOrder: true,
      trimValues: false,
    });

    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue;
      const entryPath = entry.entryName.replace(/\\/g, '/');

      if (entryPath.startsWith('Pictures/')) {
        imgCounter++;
        const ext = extname(entryPath).toLowerCase() || '.png';
        const newName = `t${ticketNumber}_img${imgCounter}${ext}`;
        await writeFile(join(imagesDir, newName), entry.getData());
        imageMap.set(entryPath, `images/${newName}`);
      } else if (/^Object\s*\d+\/content.xml$/i.test(entryPath)) {
        const objFolder = entryPath.split('/').at(0)!;
        const mathXml = entry.getData().toString('utf-8');
        let latex = '';

        try {
          latex = this.cleanConvertedLatex(mathmlToLatexFn(mathXml));
        } catch {
          const mathParsed = parser.parse(mathXml);
          latex = this.cleanConvertedLatex(this.mathMlNodesToLatex(mathParsed));
        }

        if (latex) {
          mathObjectMap.set(`./${objFolder}`, `$$${latex}$$`);
          mathObjectMap.set(objFolder, `$$${latex}$$`);
        }
      }
    }

    const contentEntry = zip.getEntry('content.xml');
    if (!contentEntry) {
      throw new Error('В архиве .odt отсутствует файл content.xml');
    }

    const xmlText = contentEntry.getData().toString('utf-8');
    const parsed = parser.parse(xmlText);
    const lines: string[] = [];
    this.walkOdtNodes(parsed, lines, imageMap, mathObjectMap, 0);

    return lines.join('\n');
  }

  private walkOdtNodes(
    nodes: any,
    out: string[],
    imageMap: Map<string, string>,
    mathObjectMap: Map<string, string>,
    listDepth: number
  ): void {
    if (!Array.isArray(nodes)) return;

    for (const node of nodes) {
      if (typeof node !== 'object' || node === null) continue;

      for (const [tag, children] of Object.entries(node)) {
        if (tag === ':@' || tag === '#text') continue;

        if (tag === 'text:h') {
          const level = Math.min(4, Math.max(2, Number(node[':@']?.['@_text:outline-level'] || 1) + 1));
          const text = this.extractOdtText(children as any, imageMap, mathObjectMap).trim();
          if (text) out.push(`\n${'#'.repeat(level)} ${text}\n`);
        } else if (tag === 'text:p') {
          const text = this.extractOdtText(children as any, imageMap, mathObjectMap).trim();
          if (text) {
            const indent = listDepth > 0 ? '  '.repeat(listDepth - 1) + '- ' : '';
            out.push(`${indent}${text}${listDepth === 0 ? '\n' : ''}`);
          }
        } else if (tag === 'text:list') {
          this.walkOdtNodes(children as any, out, imageMap, mathObjectMap, listDepth + 1);
          if (listDepth === 0) out.push('');
        } else if (tag === 'table:table') {
          const mdTable = this.extractOdtTable(children as any, imageMap, mathObjectMap);
          if (mdTable) out.push(`\n${mdTable}\n`);
        } else {
          this.walkOdtNodes(children as any, out, imageMap, mathObjectMap, listDepth);
        }
      }
    }
  }

  private extractOdtText(
    nodes: any,
    imageMap: Map<string, string>,
    mathObjectMap: Map<string, string>
  ): string {
    if (!Array.isArray(nodes)) return '';
    let acc = '';

    for (const node of nodes) {
      if (typeof node !== 'object' || node === null) continue;

      if ('#text' in node) {
        acc += String(node['#text']);
        continue;
      }

      for (const [tag, children] of Object.entries(node)) {
        if (tag === ':@') continue;

        if (tag === 'text:s') {
          const count = Number(node[':@']?.['@_text:c'] || 1);
          acc += ' '.repeat(count);
        } else if (tag === 'text:tab') {
          acc += ' ';
        } else if (tag === 'text:line-break') {
          acc += '\n';
        } else if (tag === 'draw:image') {
          const href = node[':@']?.['@_xlink:href'];
          if (href && imageMap.has(href)) {
            acc += `\n\n![Изображение](${imageMap.get(href)})\n\n`;
          }
        } else if (tag === 'draw:object') {
          const href = node[':@']?.['@_xlink:href'];
          if (href && mathObjectMap.has(href)) {
            acc += mathObjectMap.get(href)!;
          }
        } else {
          acc += this.extractOdtText(children as any, imageMap, mathObjectMap);
        }
      }
    }

    return acc;
  }

  private extractOdtTable(
    tableNodes: any,
    imageMap: Map<string, string>,
    mathObjectMap: Map<string, string>
  ): string {
    const rows: string[][] = [];

    for (const node of tableNodes) {
      if (node['table:table-row']) {
        const rowCells: string[] = [];
        for (const cellNode of node['table:table-row']) {
          if (cellNode['table:table-cell']) {
            const cellText = this.extractOdtText(cellNode['table:table-cell'], imageMap, mathObjectMap)
              .replace(/\n+/g, ' ')
              .trim();
            rowCells.push(cellText);
          }
        }
        if (rowCells.length > 0) rows.push(rowCells);
      }
    }

    if (rows.length === 0) return '';
    const colCount = Math.max(...rows.map((r) => r.length));
    const normalized = rows.map((r) => {
      const copy = [...r];
      while (copy.length < colCount) copy.push('');
      return `| ${copy.join(' | ')} |`;
    });

    const separator = `| ${Array(colCount).fill('---').join(' | ')} |`;
    return [normalized.at(0)!, separator, ...normalized.slice(1)].join('\n');
  }

  private mathMlNodesToLatex(nodes: any): string {
    if (!Array.isArray(nodes)) return '';
    let out = '';

    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;

      if ('#text' in node) {
        out += this.unicodeMathToLatex(String(node['#text']));
        continue;
      }

      for (const [tag, children] of Object.entries(node)) {
        if (tag === ':@') continue;
        const arr = Array.isArray(children) ? children : [];
        const cleanTag = tag.replace(/^math:/, '');

        if (cleanTag === 'mfrac' && arr.length >= 2) {
          out += `${BS}frac{${this.mathMlNodesToLatex([arr.at(0)]).trim()}}{${this.mathMlNodesToLatex([arr.at(1)]).trim()}}`;
        } else if (cleanTag === 'msqrt') {
          out += `${BS}sqrt{${this.mathMlNodesToLatex(arr).trim()}}`;
        } else if (cleanTag === 'mroot' && arr.length >= 2) {
          out += `${BS}sqrt[${this.mathMlNodesToLatex([arr.at(1)]).trim()}]{${this.mathMlNodesToLatex([arr.at(0)]).trim()}}`;
        } else if (cleanTag === 'msub' && arr.length >= 2) {
          out += `{${this.mathMlNodesToLatex([arr.at(0)]).trim()}}_{${this.mathMlNodesToLatex([arr.at(1)]).trim()}}`;
        } else if (cleanTag === 'msup' && arr.length >= 2) {
          out += `{${this.mathMlNodesToLatex([arr.at(0)]).trim()}}^{${this.mathMlNodesToLatex([arr.at(1)]).trim()}}`;
        } else if (cleanTag === 'msubsup' && arr.length >= 3) {
          out += `{${this.mathMlNodesToLatex([arr.at(0)]).trim()}}_{${this.mathMlNodesToLatex([arr.at(1)]).trim()}}^{${this.mathMlNodesToLatex([arr.at(2)]).trim()}}`;
        } else if (cleanTag === 'annotation') {
          // Пропускаем StarMath-аннотацию
        } else {
          out += this.mathMlNodesToLatex(arr);
        }
      }
    }

    return out;
  }

  // =========================================================================
  // 5. ИНТЕЛЛЕКТУАЛЬНОЕ ЧИСТОВОЕ ОФОРМЛЕНИЕ MARKDOWN + LATEX
  // =========================================================================

  /**
   * Полный конвейер авто-оформления любого студенческого документа:
   * 1. чистка LaTeX и склейка индексов;
   * 2. распознавание формул, набранных обычным текстом;
   * 3. выделение подзаголовков, списков, определений, выводов и подписей к рисункам.
   */
  private beautifyAndFormatMarkdown(rawMd: string, questionText: string): string {
    let text = this.normalizeMathAlphanumerics(rawMd)
      .replace(/\r\n/g, '\n')
      .replace(/\u00A0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    // Убираем дублирование самого вопроса билета в первой строке документа
    const firstLine = text.split('\n').at(0)?.replace(/^[#*\s\d.№-]+/, '').trim().toLowerCase() || '';
    const cleanQuestion = questionText.trim().toLowerCase();
    if (firstLine && cleanQuestion && (firstLine === cleanQuestion || firstLine.startsWith(cleanQuestion.slice(0, 35)))) {
      text = text.split('\n').slice(1).join('\n').trim();
    }

    // 0. Корректируем разметку жирного текста из Word (****Текст**** -> **Текст**, **=−** -> =−, **(1-** -> (1-)
    text = text
      .replace(/\u200B/g, '')
      .replace(/\*{4,}([^*\n]+?)\*{4,}/g, '**$1**')
      .replace(/\*\*([=≈<>+\-−*/()[\]]+)\*\*/g, '$1')
      .replace(/\*\*([^*$\n]+?)\*\*:\s*(\$[^$\n]+\$)\*\*/g, '**$1: $2**');

    // 1. Чистим экранирование, звёздочки ** и вертикальные черты модуля │ внутри LaTeX-формул
    text = text
      .replace(/\$\$([^\n$]+?)\$\$/g, (_match, expr) => {
        const clean = expr
          .replace(/\\([_*[\]])/g, '$1')
          .replace(/\*{1,2}/g, '')
          .replace(/│/g, '|')
          .trim();
        return `\n\n$$${clean}$$\n\n`;
      })
      .replace(/\$([^\n$]+?)\$/g, (_match, expr) => {
        const clean = expr
          .replace(/\\([_*[\]])/g, '$1')
          .replace(/\*{1,2}/g, '')
          .replace(/│/g, '|')
          .trim();
        return `$${clean}$`;
      });

    // Переводим юникод-надстрочные (⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻) и юникод-подстрочные (₀..₉, ₐₑₒₓₕₖₗₘₙₚₛₜ) символы в LaTeX
    text = this.convertUnicodeScriptsToLatex(text);

    // Склеиваем переменную перед индексом/степенью: P$_{2}$ -> $P_{2}$
    text = text.replace(/([A-Za-zА-Яа-яα-ωΑ-Ω])\$([_^]\{[^}]+\})\$/g, '$$$1$2$$');

    // Склеиваем подряд идущие формулы ТОЛЬКО если вторая начинается с индекса или степени (_ или ^)
    text = text.replace(/\$([^\n$]+)\$\$([_^][^\n$]+)\$/g, '$$$1$2$$');

    // Если два самостоятельных уравнения стоят подряд в одной строке через пробел: $i_x = ...$ $i_y = ...$
    // Добавляем между ними широкий отступ \qquad, чтобы они не слипались
    text = text.replace(/\$([^\n$]+=[^\n$]+)\$\s*\$([^\n$]+=[^\n$]+)\$/g, '$$$1 \\qquad $2$$');

    // Разделяем слипшиеся картинки на отдельные строки: ![Рисунок 1](...)![Рисунок 2](...)
    text = text.replace(/(!\[[^\]]*\]\([^)]+\))\s*(?=!\[)/g, '$1\n\n');

    // Чиним разорванное жирное выделение перед формулой с двоеточием: **Термин** $M_{B}$**:** -> **Термин $M_{B}$:**
    text = text.replace(/\*\*([^*]+?)\*\*\s*(\$[^$\n]+\$)\*\*:\*\*/g, '**$1 $2:**');

    // 2. Построчное структурное оформление
    const lines = text.split('\n');
    const formattedLines: string[] = [];
    let inCodeBlock = false;

    for (let i = 0; i < lines.length; i++) {
      let line = lines.at(i)!.trim();

      if (line.startsWith('```')) {
        inCodeBlock = !inCodeBlock;
        formattedLines.push(line);
        continue;
      }

      if (inCodeBlock || !line) {
        formattedLines.push(line);
        continue;
      }

      // Если строка уже является заголовком, таблицей, цитатой, картинкой или блочной формулой
      if (
        line.startsWith('#') ||
        line.startsWith('|') ||
        line.startsWith('>') ||
        line.startsWith('$$') ||
        /^!\(.*\).*$/.test(line)
      ) {
        formattedLines.push(line);
        continue;
      }

      // Нормализуем маркеры списков: •, ▪, –, —, * -> -
      if (/^[•▪●○■□]\s+/.test(line)) {
        line = line.replace(/^[•▪●○■□]\s+/, '- ');
      } else if (/^[–—]\s+(?=[а-яa-z0-9])/i.test(line)) {
        line = line.replace(/^[–—]\s+/, '- ');
      }

      // Подпись к рисунку сразу после картинки -> *Рис. ...*
      const prevNonEmpty = [...formattedLines].reverse().find((l) => l.trim().length > 0) || '';
      if (
        prevNonEmpty.startsWith('![') &&
        /^(рис.?|рисунок|схема|график|диаграмма)\s*\d*/i.test(line)
      ) {
        formattedLines.push(`*${line.replace(/^\*+|\*+$/g, '')}*`);
        continue;
      }

      // Примечания, выводы, важное -> цитата > **Вывод:** ...
      const calloutMatch = line.match(/^(Примечание|Важно|Вывод|Выводы|Замечание|Итог)\s*[:.—-]\s*(.+)$/i);
      if (calloutMatch) {
        const label = calloutMatch[1]!;
        const rest = this.enrichInlineMath(calloutMatch[2]!);
        formattedLines.push(`> **${label[0]!.toUpperCase() + label.slice(1).toLowerCase()}:** ${rest}`);
        continue;
      }

      // Отдельная строка, являющаяся уравнением/формулой
      if (!line.startsWith('-') && !/^\d+[.)]\s/.test(line) && this.looksLikeStandaloneFormula(line)) {
        const latex = this.convertPlainFormulaToLatex(line);
        formattedLines.push(`\n$$${latex}$$\n`);
        continue;
      }

      // Внутристрочное обогащение формул и выделение определений
      line = this.enrichInlineMath(line);

      // 1) Склеиваем математическое выражение после двоеточия ДО конца выражения (точки/точки с запятой перед текстом)
      line = line.replace(
        /:\s+([^:.!?\n]*\$[^:.!?\n]*=[^:.!?\n]+?)([.,;])(?=\s+[А-ЯA-ZЁ]|$)/g,
        (_m, mathTail, punct) => {
          const cyrWords = mathTail.replace(/\\text\{[^}]*\}/g, '').match(/[а-яА-ЯёЁ]{4,}/g) || [];
          if (cyrWords.length > 0) return `: ${mathTail}${punct}`;

          const cleanedTail = mathTail
            .replace(/\$/g, '')
            .replace(/\*{1,2}/g, '')
            .replace(/\\([[\]_*])/g, '$1')
            .replace(/−/g, '-')
            .replace(/·/g, ` ${BS}cdot `)
            .replace(/°/g, `^{${BS}circ}`);
          const converted = this.unicodeMathToLatex(cleanedTail).replace(/\s+/g, ' ').trim();
          return `: $${converted}$${punct}`;
        }
      );

      // 2) Если вся строка — короткое математическое выражение, частично обёрнутое в $...$ (например **Δl = $l_{k}$ − $l_{0}$**)
      const strippedBold = line.replace(/^\*\*|\*\*$/g, '').trim();
      const cyrWordsInLine = strippedBold.replace(/\\text\{[^}]*\}/g, '').match(/[а-яА-ЯёЁ]{3,}/g) || [];
      if (
        strippedBold.includes('$') &&
        strippedBold.length <= 85 &&
        cyrWordsInLine.length === 0 &&
        /[=<>≤≥≈]/.test(strippedBold) &&
        !strippedBold.startsWith('-')
      ) {
        const merged = this.unicodeMathToLatex(
          strippedBold
            .replace(/\$/g, '')
            .replace(/\\([[\]_*])/g, '$1')
            .replace(/(?<=[A-Za-z0-9)\]}])\*(?=[A-Za-z0-9(\\[{])/g, ` ${BS}cdot `)
            .replace(/\*{1,2}/g, '')
            .replace(/−/g, '-')
            .replace(/·/g, ` ${BS}cdot `)
            .replace(/°/g, `^{${BS}circ}`)
        );
        line = `$${merged.replace(/\s+/g, ' ').trim()}$`;
      }

      line = this.highlightLeadingTerm(line);
      formattedLines.push(line);
    }

    // Проверка структуры: строки не должны содержать несбалансированные знаки $$ или $
    const safeLines = formattedLines.map((ln) => {
      if (ln.trim() === '$$') return '';
      const dblCount = (ln.match(/\$\$/g) || []).length;
      if (dblCount % 2 === 1) {
        return ln.replace(/\$\$/g, '$');
      }
      const singleClean = ln.replace(/\$\$/g, '');
      const singleCount = (singleClean.match(/\$/g) || []).length;
      if (singleCount % 2 === 1) {
        const lastIdx = ln.lastIndexOf('$');
        return ln.slice(0, lastIdx) + ln.slice(lastIdx + 1);
      }
      return ln;
    });

    return safeLines
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
}

  /**
   * Выделяет жирным термин в начале абзаца или пункта списка.
   */
  private highlightLeadingTerm(line: string): string {
    // Пункт списка с тире-определением: "- Термин — пояснение"
    const listDefMatch = line.match(/^(\s*(?:-|\d+\.)\s+)([А-ЯA-ZЁ][а-яА-ЯёЁa-zA-Z0-9\s()/-]{1,45}?)\s+([—–-])\s+(.+)$/);
    if (listDefMatch && !listDefMatch[2]!.includes('**')) {
      return `${listDefMatch[1]}**${listDefMatch[2]!.trim()}** ${listDefMatch[3]} ${listDefMatch[4]}`;
    }

    // Обычный абзац с тире-определением: "Термин — это ..."
    const paraDefMatch = line.match(/^([А-ЯA-ZЁ][а-яА-ЯёЁa-zA-Z0-9\s()/-]{2,50}?)\s+([—–])\s+(это\s+.+|называется\s+.+|представляет\s+.+|характеризует\s+.+)$/i);
    if (paraDefMatch && !paraDefMatch[1]!.includes('**')) {
      return `**${paraDefMatch[1]!.trim()}** ${paraDefMatch[2]} ${paraDefMatch[3]}`;
    }

    // Короткий заголовок с двоеточием в начале строки: "Достоинства: ..."
    const colonLabelMatch = line.match(/^(\s*(?:-|\d+\.)?\s*)([А-ЯA-ZЁ][а-яА-ЯёЁa-zA-Z\s]{2,32}:)\s+(.+)$/);
    if (colonLabelMatch && !colonLabelMatch[2]!.includes('**')) {
      return `${colonLabelMatch[1]}**${colonLabelMatch[2]}** ${colonLabelMatch[3]}`;
    }

    return line;
  }

  /**
   * Определяет, является ли строка самостоятельной математической формулой,
   * набранной студентом обычным текстом без редактора формул.
   */
  private looksLikeStandaloneFormula(line: string): boolean {
    const clean = line.trim();
    if (clean.length < 3 || clean.length > 110) return false;
    if (clean.startsWith('$') || clean.startsWith('#') || clean.startsWith('|')) return false;

    // Не считаем формулой обычные предложения с длинными русскими словами
    const cyrillicWords = clean.match(/[а-яА-ЯёЁ]{4,}/g) || [];
    if (cyrillicWords.length > 2) return false;

    // Должен быть знак равенства/сравнения или математический оператор
    const hasRelation = /[=≈≠≤≥<>]/.test(clean);
    const hasMathOps = /[-+*/^√∑∫∂∆Δα-ωΑ-Ω]/.test(clean);

    if (hasRelation && (hasMathOps || /^[A-Za-zα-ωΑ-Ω][A-Za-z0-9_а-яА-ЯёЁ()]*\s=/.test(clean))) {
      return true;
    }

    return false;
  }

  /**
   * Преобразует строку обычного текста с уравнением в чистый LaTeX.
   */
  private convertPlainFormulaToLatex(raw: string): string {
    let expr = raw
      .replace(/\$/g, '')
      .replace(/^\*{1,2}|\*{1,2}$/g, '')
      // Снимаем экранирование Turndown (\[, \], \_, \*) перед конвертацией в LaTeX
      .replace(/\\([[\]_*])/g, '$1')
      .trim();

    // Настоящее умножение — это '*' строго между двумя операндами без пробелов (a*b или 2*x),
    // все остальные '*' — это артефакты курсива/жирного от Turndown, удаляем их.
    expr = expr.replace(/(?<=[A-Za-z0-9α-ωΑ-Ω)\]}])\*(?=[A-Za-z0-9α-ωΑ-Ω(\\[{])/g, ` ${BS}cdot `);
    expr = expr.replace(/\*/g, '');

    // Номер формулы в конце строки учитываем ТОЛЬКО если перед ним есть пробел и реальные круглые скобки: "U = IR (1)"
    let tagSuffix = '';
    const tagMatch = expr.match(/\s+\((\d+(?:\.\d+)*)\)\s*$/);
    if (tagMatch && tagMatch[1]) {
      tagSuffix = ` ${BS}tag{${tagMatch[1]}}`;
      expr = expr.slice(0, tagMatch.index).trim();
    }

    expr = this.unicodeMathToLatex(expr);

    // Операторы сравнения
    expr = expr
      .replace(/<=/g, `${BS}le `)
      .replace(/>=/g, `${BS}ge `)
      .replace(/!=/g, `${BS}neq `)
      .replace(/~=/g, `${BS}approx `);

    // Стандартные функции
    expr = expr.replace(/\b(sin|cos|tg|ctg|tan|cot|arcsin|arccos|arctg|ln|lg|log|exp|lim|max|min)\b/gi, (m) => {
      return `${BS}${m.toLowerCase()}`;
    });

    // Квадратный корень со скобками: \sqrt (a + b) -> \sqrt{a + b}
    expr = expr.replace(/\\sqrt\s*\(([^()]+)\)/g, `${BS}sqrt{$1}`);

    // Индексы вида U_1, P_ном -> U_{1}, P_{\text{ном}}
    expr = expr.replace(/([A-Za-zа-яА-Я]+)_([A-Za-z0-9а-яА-ЯёЁ]+)/g, (_m, base, sub) => {
      const cleanSub = /[а-яА-ЯёЁ]{2,}/.test(sub) ? `${BS}text{${sub}}` : sub;
      return `${base}_{${cleanSub}}`;
    });

    // Слитные индексы в формулах: U1ном -> U_{1\text{ном}}, Uк.а -> U_{\text{к.а}}, Uк -> U_{\text{к}}, U1 -> U_{1}
    expr = expr.replace(/\b([A-Za-z])(\d{1,2})([а-яА-ЯёЁ]{1,6})\b/g, `$1_{$2${BS}text{$3}}`);
    expr = expr.replace(/\b([A-Za-z])([а-яА-ЯёЁ]{1,6}(?:\.[а-яА-ЯёЁ]{1,6})*)\b/g, `$1_{${BS}text{$2}}`);
    expr = expr.replace(/\b([A-Z])(\d{1,2})\b/g, '$1_{$2}');

    // Степени вида x^2, 10^-3 -> x^{2}, 10^{-3}
    expr = expr.replace(/\^(-?[A-Za-z0-9]+)/g, '^{$1}');

    // Экранируем % -> \% внутри LaTeX
    expr = expr.replace(/(?<!\\)%/g, `${BS}%`);

    // Красивый интервал между несколькими формулами в одной строке, разделёнными точкой с запятой
    expr = expr.replace(/;\s+/g, `; ${BS}qquad `);

    // Убираем внутренние $ если попали из convertUnicodeScriptsToLatex
    expr = expr.replace(/\$/g, '');

    // Временно защищаем уже созданные \text{...}
    const protectedTexts: string[] = [];
    expr = expr.replace(/\\text\{([^}]*)\}/g, (_m, inner) => {
      const idx = protectedTexts.push(inner) - 1;
      return `@@PTXT_${idx}@@`;
    });

    // Оставшиеся русские слова/союзы (например "или", "при") оборачиваем в \text{ ... }
    expr = expr.replace(/(\s*)([а-яА-ЯёЁ]{2,}(?:[\s/-]+[а-яА-ЯёЁ]{2,})*)(\s*)/g, (_m, sp1, words, sp2) => {
      return `${sp1 ? ' ' : ''}${BS}text{${sp1 ? ' ' : ''}${words}${sp2 ? ' ' : ''}}${sp2 ? ' ' : ''}`;
    });

    expr = expr.replace(/@@PTXT_(\d+)@@/g, (_m, idxStr) => `${BS}text{${protectedTexts[Number(idxStr)]}}`);

    return `${expr.replace(/\s+/g, ' ').trim()}${tagSuffix}`;
}

  /**
   * Аккуратно обогащает внутристрочные обозначения внутри обычного текста,
   * не трогая уже оформленные $ ... $, ссылки [...](...) и заголовки.
   */
  private enrichInlineMath(line: string): string {
    // Разбиваем строку на сегменты: уже готовый LaTeX / ссылки / обычный текст
    const segments = line.split(/(\$[^$]+\$|!\[[^\]]*\]\([^)]+\)|\[[^\]]+\]\([^)]+\))/g);

    return segments
      .map((seg) => {
        if (!seg) return seg;
        if (seg.startsWith('$') || seg.startsWith('![') || /^\[[^\]]+\]\([^)]+\)$/.test(seg)) {
          return seg;
        }

        let s = seg;

        // 1. Одиночные греческие буквы в тексте: "угол φ" -> "угол $\varphi$"
        s = s.replace(/(?<![A-Za-zА-Яа-я0-9_])([α-ωΑ-Ω])(?![A-Za-zА-Яа-я0-9_])/g, (_m, g) => {
          return GREEK_TO_LATEX[g] ? `$${GREEK_TO_LATEX[g]}$` : g;
        });

        // 2. Переменные с явным нижним индексом или степенью: U_1, I_кз, x^2, 10^-6
        s = s.replace(/\b([A-Za-z])_([A-Za-z0-9а-яА-ЯёЁ]{1,6})\b/g, (_m, v, sub) => {
          const cleanSub = /[а-яА-ЯёЁ]{2,}/.test(sub) ? `${BS}text{${sub}}` : sub;
          return `$${v}_{${cleanSub}}$`;
        });
        s = s.replace(/\b([A-Za-z0-9]+)\^(-?[A-Za-z0-9]{1,5})\b/g, '$$$1^{$2}$$');

        // 3. Слитные физические/математические обозначения с цифрой: U1, I2, R1
        s = s.replace(/\b([A-Z])(\d{1,2})\b/g, '$$$1_{$2}$$');

        // 4. Обозначения с кириллическим индексом: Pном, Uном, Iкз
        s = s.replace(/\b([A-Z])(ном|кз|хх|мах|мин|макс|раб|пуск|вх|вых)\b/g, `$$$1_{${BS}text{$2}}$$`);

        // 5. Единицы измерения со степенью: м2, м3, см2, см3, мм2
        s = s.replace(/(?<![а-яА-ЯёЁa-zA-Z])(мм|см|дм|м|км)([23])(?![а-яА-ЯёЁa-zA-Z0-9])/g, `$${BS}text{$1}^{$2}$`);

        // 6. Тригонометрия с греческой буквой: cosφ, sinα, tgφ
        s = s.replace(/\b(cos|sin|tg|ctg)\s*([α-ωΑ-Ω])\b/gi, (_m, fn, g) => {
          const gLatex = GREEK_TO_LATEX[g] || g;
          return `$${BS}${fn.toLowerCase()}${gLatex}$`;
        });

        // 7. Внутристрочные уравнения вида "*U′*2*I′*2=*U* 2 *I* 2" или "U'2 I'2 = U2 I2"
        s = s.replace(
          /(?<![А-Яа-яёЁA-Za-z])((?:\*?[A-Za-z][′']?\*?\s*\d{1,2}\s*){1,3}=\s*(?:\*?[A-Za-z][′']?\*?\s*\d{1,2}\s*){1,3})(?=[.,;:\s)]|$)/g,
          (_m, eq) => {
            const cleanEq = eq
              .replace(/\*/g, '')
              .replace(/′/g, "'")
              .replace(/([A-Za-z])('?)\s*(\d{1,2})/g, '$1$2_{$3}')
              .replace(/\s+/g, ' ')
              .trim();
            return `$${cleanEq}$`;
          }
        );

        // Склеиваем соседние инлайн-формулы
        s = s.replace(/\$([^\$]+)\$\$([^\$]+)\$/g, '$$$1$2$');

        return s;
      })
      .join('');
  }

  private mimeToExtension(mime?: string): string {
    const map: Record<string, string> = {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/jpg': '.jpg',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'image/svg+xml': '.svg',
    };
    return (mime && map[mime.toLowerCase()]) || '.png';
  }

  private hasVectorShapeGroup(docxBuffer: Buffer): boolean {
    try {
      const zip = new AdmZip(docxBuffer);
      const xml = zip.getEntry('word/document.xml')?.getData().toString('utf-8') || '';
      return xml.includes('<wpg:wgp') || xml.includes('<v:group');
    } catch {
      return false;
    }
  }

  private async replaceVectorShapeGroupWithRenderedImage(
    docxPath: string,
    docxBuffer: Buffer,
    md: string,
    imagesDir: string,
    ticketNumber: number,
    nextImgNum: number
  ): Promise<string> {
    try {
      const zip = new AdmZip(docxBuffer);
      const xml = zip.getEntry('word/document.xml')?.getData().toString('utf-8') || '';

      // Собираем все текстовые метки, которые находятся внутри <wpg:wgp>...</wpg:wgp> или <v:group>...</v:group>
      const groupBlocks = [
        ...(xml.match(/<wpg:wgp[\s\S]*?<\/wpg:wgp>/g) || []),
        ...(xml.match(/<v:group[\s\S]*?<\/v:group>/g) || []),
      ];
      if (groupBlocks.length === 0) return md;

      const shapeLabels = new Set<string>();
      for (const block of groupBlocks) {
        const textMatches = block.match(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g) || [];
        for (const tm of textMatches) {
          const clean = tm.replace(/<[^>]+>/g, '').trim();
          if (clean) shapeLabels.add(clean);
        }
      }

      // Конвертируем исходный .docx в PNG через LibreOffice (если 1 страница — выйдет document.png)
      const tempDir = join(process.cwd(), 'data', 'archives', `vec_tmp_${Date.now()}_${ticketNumber}`);
      await mkdir(tempDir, { recursive: true });

      try {
        const sofficeCmd = await this.findLibreOfficeBinary();
        await execFileAsync(sofficeCmd, [
          '--headless',
          '--convert-to',
          'png',
          '--outdir',
          tempDir,
          docxPath,
        ]);

        const pngName = `${basename(docxPath, extname(docxPath))}.png`;
        const renderedPngPath = join(tempDir, pngName);

        if (!existsSync(renderedPngPath)) return md;

        const outImgName = `t${ticketNumber}_img${nextImgNum}.png`;
        const rawPng = await readFile(renderedPngPath);
        const img = await Jimp.read(rawPng);
        img.autocrop({ tolerance: 0.02, cropOnlyFrames: false });
        await writeFile(join(imagesDir, outImgName), await img.getBuffer('image/png'));

        // Удаляем из текста короткие строки-метки, вытащенные из векторных фигур, и ставим картинку
        const filteredLines: string[] = [];
        let imageInserted = false;

        for (const line of md.split('\n')) {
          const stripped = line.replace(/[*_$]/g, '').trim();
          if (stripped && stripped.length <= 15 && shapeLabels.has(stripped)) {
            if (!imageInserted) {
              filteredLines.push(`\n![Рисунок ${nextImgNum}](images/${outImgName})\n`);
              imageInserted = true;
            }
            continue;
          }
          filteredLines.push(line);
        }

        if (!imageInserted) {
          filteredLines.push(`\n![Рисунок ${nextImgNum}](images/${outImgName})\n`);
        }

        return filteredLines.join('\n');
      } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    } catch {
      return md;
    }
  }
}

export const documentConverterService = new DocumentConverterService();
