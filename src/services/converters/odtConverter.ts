import { writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { createRequire } from 'node:module';
import AdmZip from 'adm-zip';
import { XMLParser } from 'fast-xml-parser';
import { compilationStorage } from '../../storage/CompilationStorage.js';
import { cleanConvertedLatex, unicodeMathToLatex } from './mathNormalizer.js';

const require = createRequire(import.meta.url);
const BS = String.fromCharCode(92); // '\'

const rawMathmlToLatex = require('mathml-to-latex');
const mathmlToLatexFn: (mml: string) => string =
  rawMathmlToLatex?.MathMLToLaTeX?.convert ||
  rawMathmlToLatex?.default?.MathMLToLaTeX?.convert ||
  rawMathmlToLatex?.convert ||
  rawMathmlToLatex?.default;

/**
 * Конвертирует документ `.odt` (ZIP + `content.xml` + `Object*` + `Pictures/`) в сырой Markdown.
 */
export async function convertOdtToMarkdown(
  subjectId: number,
  ticketNumber: number,
  filePath: string
): Promise<string> {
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
        latex = cleanConvertedLatex(mathmlToLatexFn(mathXml));
      } catch {
        const mathParsed = parser.parse(mathXml);
        latex = cleanConvertedLatex(mathMlNodesToLatex(mathParsed));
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
  const lines: Array<string> = [];
  walkOdtNodes(parsed, lines, imageMap, mathObjectMap, 0);

  return lines.join('\n');
}

function walkOdtNodes(
  nodes: any,
  out: Array<string>,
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
        const text = extractOdtText(children as any, imageMap, mathObjectMap).trim();
        if (text) out.push(`\n${'#'.repeat(level)} ${text}\n`);
      } else if (tag === 'text:p') {
        const text = extractOdtText(children as any, imageMap, mathObjectMap).trim();
        if (text) {
          const indent = listDepth > 0 ? '  '.repeat(listDepth - 1) + '- ' : '';
          out.push(`${indent}${text}${listDepth === 0 ? '\n' : ''}`);
        }
      } else if (tag === 'text:list') {
        walkOdtNodes(children as any, out, imageMap, mathObjectMap, listDepth + 1);
        if (listDepth === 0) out.push('');
      } else if (tag === 'table:table') {
        const mdTable = extractOdtTable(children as any, imageMap, mathObjectMap);
        if (mdTable) out.push(`\n${mdTable}\n`);
      } else {
        walkOdtNodes(children as any, out, imageMap, mathObjectMap, listDepth);
      }
    }
  }
}

function extractOdtText(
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
        acc += extractOdtText(children as any, imageMap, mathObjectMap);
      }
    }
  }

  return acc;
}

function extractOdtTable(
  tableNodes: any,
  imageMap: Map<string, string>,
  mathObjectMap: Map<string, string>
): string {
  const rows: Array<Array<string>> = [];

  for (const node of tableNodes) {
    if (node['table:table-row']) {
      const rowCells: Array<string> = [];
      for (const cellNode of node['table:table-row']) {
        if (cellNode['table:table-cell']) {
          const cellText = extractOdtText(cellNode['table:table-cell'], imageMap, mathObjectMap)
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

function mathMlNodesToLatex(nodes: any): string {
  if (!Array.isArray(nodes)) return '';
  let out = '';

  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;

    if ('#text' in node) {
      out += unicodeMathToLatex(String(node['#text']));
      continue;
    }

    for (const [tag, children] of Object.entries(node)) {
      if (tag === ':@') continue;
      const arr = Array.isArray(children) ? children : [];
      const cleanTag = tag.replace(/^math:/, '');

      if (cleanTag === 'mfrac' && arr.length >= 2) {
        out += `${BS}frac{${mathMlNodesToLatex([arr.at(0)]).trim()}}{${mathMlNodesToLatex([arr.at(1)]).trim()}}`;
      } else if (cleanTag === 'msqrt') {
        out += `${BS}sqrt{${mathMlNodesToLatex(arr).trim()}}`;
      } else if (cleanTag === 'mroot' && arr.length >= 2) {
        out += `${BS}sqrt[${mathMlNodesToLatex([arr.at(1)]).trim()}]{${mathMlNodesToLatex([arr.at(0)]).trim()}}`;
      } else if (cleanTag === 'msub' && arr.length >= 2) {
        out += `{${mathMlNodesToLatex([arr.at(0)]).trim()}}_{${mathMlNodesToLatex([arr.at(1)]).trim()}}`;
      } else if (cleanTag === 'msup' && arr.length >= 2) {
        out += `{${mathMlNodesToLatex([arr.at(0)]).trim()}}^{${mathMlNodesToLatex([arr.at(1)]).trim()}}`;
      } else if (cleanTag === 'msubsup' && arr.length >= 3) {
        out += `{${mathMlNodesToLatex([arr.at(0)]).trim()}}_{${mathMlNodesToLatex([arr.at(1)]).trim()}}^{${mathMlNodesToLatex([arr.at(2)]).trim()}}`;
      } else if (cleanTag === 'annotation') {
        // Пропускаем StarMath-аннотацию
      } else {
        out += mathMlNodesToLatex(arr);
      }
    }
  }

  return out;
}

