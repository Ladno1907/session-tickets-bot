import { writeFile, mkdir, rm, readFile } from 'node:fs/promises';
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
import { Jimp } from 'jimp';
import { compilationStorage } from '../../storage/CompilationStorage.js';
import { cleanConvertedLatex, unicodeMathToLatex } from './mathNormalizer.js';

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

interface CropRect {
  l: number;
  t: number;
  r: number;
  b: number;
}

function createTurndownService(): TurndownService {
  const turndown = new TurndownService({
    headingStyle: 'atx',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    emDelimiter: '*',
    strongDelimiter: '**',
  });

  turndown.addRule('shiftHeadings', {
    filter: ['h1', 'h2', 'h3', 'h4'],
    replacement: (content, node) => {
      const level = Math.min(4, Math.max(2, Number(node.nodeName.charAt(1)) + 1));
      const hashes = '#'.repeat(level);
      const clean = content.replace(/\*\*/g, '').trim();
      return clean ? `\n\n${hashes} ${clean}\n\n` : '';
    },
  });

  turndown.addRule('subscriptToLatex', {
    filter: 'sub',
    replacement: (content) => {
      const clean = content.trim();
      if (!clean) return '';
      const formatted = /[а-яА-ЯёЁ]{2,}/.test(clean) ? `${BS}text{${clean}}` : clean;
      return `$_{${formatted}}$`;
    },
  });

  turndown.addRule('superscriptToLatex', {
    filter: 'sup',
    replacement: (content) => {
      const clean = content.trim();
      if (!clean) return '';
      const formatted = /[а-яА-ЯёЁ]{2,}/.test(clean) ? `${BS}text{${clean}}` : clean;
      return `$^{${formatted}}$`;
    },
  });

  turndown.addRule('cleanTables', {
    filter: 'table',
    replacement: (_content, node) => {
      const el = node as HTMLElement;
      const trs = Array.from(el.querySelectorAll('tr'));
      if (trs.length === 0) return '';

      const matrix = trs.map((tr) =>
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

  turndown.escape = (str: string) => {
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

  return turndown;
}

const sharedTurndown = createTurndownService();

/**
 * Конвертирует `.docx` в сырой Markdown (OMML -> LaTeX + кадрирование картинок + WMF/EMF).
 */
export async function convertDocxToMarkdown(
  subjectId: number,
  ticketNumber: number,
  filePath: string,
  allowFallback = true
): Promise<string> {
  const { imagesDir } = compilationStorage.getSubjectDirs(subjectId);

  let rawBuffer: Buffer;
  let patchedDocxBuffer: Buffer;
  let cropList: Array<CropRect>;

  try {
    rawBuffer = await readFile(filePath);
    const prep = preprocessDocxXml(rawBuffer);
    patchedDocxBuffer = prep.patchedDocxBuffer;
    cropList = prep.cropList;
  } catch (err) {
    if (allowFallback) {
      return convertLegacyDocToMarkdown(subjectId, ticketNumber, filePath);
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
            isWmfOrEmfBuffer(buffer);

          let imgExt = mimeToExtension(image.contentType);
          if (isVectorMetafile) {
            buffer = await convertVectorMetafileToPng(buffer, ticketNumber, imgCounter);
            imgExt = '.png';
          }

          const imgFileName = `t${ticketNumber}_img${imgCounter}${imgExt}`;
          const imgFullPath = join(imagesDir, imgFileName);

          const crop = cropList.at(currentIdx);
          if (crop && (crop.l > 0 || crop.t > 0 || crop.r > 0 || crop.b > 0)) {
            buffer = await applyCropToImageBuffer(buffer, crop).catch(() => buffer);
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
      return convertLegacyDocToMarkdown(subjectId, ticketNumber, filePath);
    }
    throw err;
  }

  return sharedTurndown.turndown(result.value || '');
}

/**
 * Конвертирует старый `.doc` через LibreOffice (`soffice --convert-to docx`) в `.md`.
 */
export async function convertLegacyDocToMarkdown(
  subjectId: number,
  ticketNumber: number,
  filePath: string
): Promise<string> {
  const tempDir = join(tmpdir(), `stb_doc_${Date.now()}_${ticketNumber}`);
  await mkdir(tempDir, { recursive: true });

  try {
    await runLibreOffice('docx', tempDir, filePath);

    const convertedName = `${basename(filePath, extname(filePath))}.docx`;
    const convertedPath = join(tempDir, convertedName);

    if (!existsSync(convertedPath)) {
      throw new Error('LibreOffice не создал выходной .docx файл.');
    }

    return await convertDocxToMarkdown(subjectId, ticketNumber, convertedPath, false);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function preprocessDocxXml(docxBuffer: Buffer): {
  patchedDocxBuffer: Buffer;
  cropList: Array<CropRect>;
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
  const cropList = new Array<CropRect>();

  transformDocxNodes(parsed, cropList, builder, false);

  const newXmlStr = builder.build(parsed);
  zip.updateFile('word/document.xml', Buffer.from(newXmlStr, 'utf-8'));

  return {
    patchedDocxBuffer: zip.toBuffer(),
    cropList,
  };
}

function transformDocxNodes(
  nodes: Array<any>,
  cropList: Array<CropRect>,
  builder: XMLBuilder,
  insideTable = false
): void {
  if (!Array.isArray(nodes)) return;

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes.at(i);
    if (!node || typeof node !== 'object') continue;

    if ('m:oMathPara' in node) {
      const latex = convertOmmlNodeToLatex(node, 'm:oMathPara', builder);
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
      const latex = convertOmmlNodeToLatex(node, 'm:oMath', builder);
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
      const blipChildren = node['pic:blipFill'] as Array<any>;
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
        transformDocxNodes(val, cropList, builder, nextInsideTable);
      }
    }
  }
}

function convertOmmlNodeToLatex(node: any, rootTag: 'm:oMath' | 'm:oMathPara', builder: XMLBuilder): string {
  const directLatex = cleanConvertedLatex(fallbackOmmlToLatex(node[rootTag]));
  if (directLatex) {
    return directLatex;
  }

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
        return cleanConvertedLatex(latex);
      }
    }
  } catch {}

  return '';
}

function getOmmlPropVal(prNodes: Array<any>, propTag: string): string | undefined {
  if (!Array.isArray(prNodes)) return undefined;
  const prop = prNodes.find((n: any) => n && typeof n === 'object' && propTag in n);
  return prop?.[':@']?.['@_m:val'];
}

function findOmmlChild(nodes: Array<any>, tagName: string): Array<any> {
  const found = nodes.find((n: any) => n && typeof n === 'object' && tagName in n);
  return found ? (found[tagName] as Array<any>) : [];
}

function fallbackOmmlToLatex(nodes: any): string {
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

      if (tag === 'm:f') {
        const num = fallbackOmmlToLatex(findOmmlChild(arr, 'm:num')).trim();
        const den = fallbackOmmlToLatex(findOmmlChild(arr, 'm:den')).trim();
        out += `${BS}frac{${num}}{${den}}`;
      } else if (tag === 'm:rad') {
        const deg = fallbackOmmlToLatex(findOmmlChild(arr, 'm:deg')).trim();
        const base = fallbackOmmlToLatex(findOmmlChild(arr, 'm:e')).trim();
        out += deg ? `${BS}sqrt[${deg}]{${base}}` : `${BS}sqrt{${base}}`;
      } else if (tag === 'm:d') {
        const dPr = findOmmlChild(arr, 'm:dPr');
        const begChr = getOmmlPropVal(dPr, 'm:begChr') ?? '(';
        const endChr = getOmmlPropVal(dPr, 'm:endChr') ?? ')';
        const sepChr = getOmmlPropVal(dPr, 'm:sepChr') ?? '|';

        const eParts = arr
          .filter((n: any) => n && typeof n === 'object' && 'm:e' in n)
          .map((n: any) => fallbackOmmlToLatex(n['m:e']).trim());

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
        const accPr = findOmmlChild(arr, 'm:accPr');
        const chr = getOmmlPropVal(accPr, 'm:chr') ?? '̂';
        const base = fallbackOmmlToLatex(findOmmlChild(arr, 'm:e')).trim();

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
        const barPr = findOmmlChild(arr, 'm:barPr');
        const pos = getOmmlPropVal(barPr, 'm:pos') ?? 'top';
        const base = fallbackOmmlToLatex(findOmmlChild(arr, 'm:e')).trim();
        out += pos === 'bot' ? `${BS}underline{${base}}` : `${BS}overline{${base}}`;
      } else if (tag === 'm:sSub') {
        const base = fallbackOmmlToLatex(findOmmlChild(arr, 'm:e')).trim();
        const sub = fallbackOmmlToLatex(findOmmlChild(arr, 'm:sub')).trim();
        out += `{${base}}_{${sub}}`;
      } else if (tag === 'm:sSup') {
        const base = fallbackOmmlToLatex(findOmmlChild(arr, 'm:e')).trim();
        const sup = fallbackOmmlToLatex(findOmmlChild(arr, 'm:sup')).trim();
        out += `{${base}}^{${sup}}`;
      } else if (tag === 'm:sSubSup') {
        const base = fallbackOmmlToLatex(findOmmlChild(arr, 'm:e')).trim();
        const sub = fallbackOmmlToLatex(findOmmlChild(arr, 'm:sub')).trim();
        const sup = fallbackOmmlToLatex(findOmmlChild(arr, 'm:sup')).trim();
        out += `{${base}}_{${sub}}^{${sup}}`;
      } else if (tag === 'm:nary') {
        const naryPr = findOmmlChild(arr, 'm:naryPr');
        const chr = getOmmlPropVal(naryPr, 'm:chr') ?? '∫';
        const sub = fallbackOmmlToLatex(findOmmlChild(arr, 'm:sub')).trim();
        const sup = fallbackOmmlToLatex(findOmmlChild(arr, 'm:sup')).trim();
        const expr = fallbackOmmlToLatex(findOmmlChild(arr, 'm:e')).trim();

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
        const base = fallbackOmmlToLatex(findOmmlChild(arr, 'm:e')).trim();
        const lim = fallbackOmmlToLatex(findOmmlChild(arr, 'm:lim')).trim();
        out += `${BS}lim_{${lim}} ${base}`;
      } else if (tag === 'm:func') {
        const fname = fallbackOmmlToLatex(findOmmlChild(arr, 'm:fName')).trim();
        const expr = fallbackOmmlToLatex(findOmmlChild(arr, 'm:e')).trim();
        out += `${fname}${expr}`;
      } else if (tag === 'm:m') {
        const rows = arr
          .filter((n: any) => n && typeof n === 'object' && 'm:mr' in n)
          .map((mr: any) =>
            (mr['m:mr'] as Array<any>)
              .filter((c: any) => c && typeof c === 'object' && 'm:e' in c)
              .map((c: any) => fallbackOmmlToLatex(c['m:e']).trim())
              .join(' & ')
          );
        out += `${BS}begin{matrix} ${rows.join(` ${BS}${BS} `)} ${BS}end{matrix}`;
      } else if (tag.endsWith('Pr')) {
        // Игнорируем свойства
      } else {
        out += fallbackOmmlToLatex(arr);
      }
    }
  }
  return out;
}

async function applyCropToImageBuffer(buffer: Buffer, crop: CropRect): Promise<Buffer> {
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

function isWmfOrEmfBuffer(buf: Buffer): boolean {
  if (buf.length < 44) return false;
  if (buf.at(0) === 0xd7 && buf.at(1) === 0xcd && buf.at(2) === 0xc6 && buf.at(3) === 0x9a) return true;
  if (buf.at(40) === 0x20 && buf.at(41) === 0x45 && buf.at(42) === 0x4d && buf.at(43) === 0x46) return true;
  return false;
}

async function convertVectorMetafileToPng(
  buffer: Buffer,
  ticketNumber: number,
  imgIndex: number
): Promise<Buffer> {
  const tempDir = join(tmpdir(), `stb_wmf_${Date.now()}_${ticketNumber}_${imgIndex}`);
  await mkdir(tempDir, { recursive: true });

  try {
    const isEmf = buffer.length >= 44 && buffer.at(40) === 0x20 && buffer.at(41) === 0x45;
    const inPath = join(tempDir, `formula.${isEmf ? 'emf' : 'wmf'}`);
    const outPath = join(tempDir, 'formula.png');

    await writeFile(inPath, buffer);
    await runLibreOffice('png', tempDir, inPath);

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

export async function runLibreOffice(
  convertTo: 'pdf' | 'png' | 'docx',
  outDir: string,
  inputPath: string
): Promise<void> {
  const sofficeCmd = await findLibreOfficeBinary();
  const profileDir = join(tmpdir(), `stb_lo_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
  await mkdir(profileDir, { recursive: true });
  const profileUrl = encodeURI(`file:///${profileDir.replace(/\\/g, '/')}`);

  const args = new Array<string>(
    `-env:UserInstallation=${profileUrl}`,
    '--headless',
    '--norestore',
    '--nofirststartwizard',
    '--convert-to',
    convertTo,
    '--outdir',
    outDir,
    inputPath
  );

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

async function findLibreOfficeBinary(): Promise<string> {
  const candidates =
    process.platform === 'win32'
      ? new Array<string>(
          'soffice.com',
          'soffice',
          'C:\\Program Files\\LibreOffice\\program\\soffice.com',
          'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
          'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.com',
          'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe'
        )
      : new Array<string>('soffice', 'libreoffice');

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

function mimeToExtension(mime?: string): string {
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

