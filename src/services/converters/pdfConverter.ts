import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { compilationStorage } from '../../storage/CompilationStorage.js';
import { normalizeMathAlphanumerics } from './mathNormalizer.js';
import { looksLikeStandaloneFormula, convertPlainFormulaToLatex } from './markdownBeautifier.js';

const BS = String.fromCharCode(92); // '\'

interface PdfPositionedBlock {
  yTop: number;
  kind: 'text' | 'heading' | 'formula' | 'image';
  content: string;
}

/**
 * Конвертирует `.pdf` в сырой Markdown с распознаванием индексов, двухэтажных дробей,
 * пределов интегралов, выключных формул и растровых картинок по Y-координате.
 */
export async function convertPdfToMarkdown(
  subjectId: number,
  ticketNumber: number,
  filePath: string
): Promise<string> {
  const { imagesDir } = compilationStorage.getSubjectDirs(subjectId);
  const loadingTask = pdfjsLib.getDocument({
    url: filePath,
    useSystemFonts: true,
    disableFontFace: true,
  });

  const pdfDoc = await loadingTask.promise;
  const allPagesMarkdown: Array<string> = [];
  let imgCounter = 0;

  for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
    const page = await pdfDoc.getPage(pageNum);
    const viewport = page.getViewport({ scale: 1.0 });
    const pageHeight = viewport.height;
    const pageWidth = viewport.width;
    const positionedBlocks: Array<PdfPositionedBlock> = [];

    const textContent = await page.getTextContent();

    interface RawTextItem {
      str: string;
      x: number;
      yTop: number;
      width: number;
      fontSize: number;
      isBold: boolean;
    }

    const rawItems: Array<RawTextItem> = [];
    const fontSizes: Array<number> = [];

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
      const normStr = normalizeMathAlphanumerics(item.str);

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

    const textLines: Array<TextLine> = [];
    let curLineItems: Array<RawTextItem> = [];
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

      const trimmed = lineStr
        .replace(/\b([A-Za-zα-ωΑ-Ω])\s+(\d{1,2})\b/g, '$1$2')
        .trim();

      const firstIt = curLineItems.at(0)!;
      const lastIt = curLineItems.at(-1)!;
      if (trimmed && !isChartAxisNoise(trimmed)) {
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

    const leftMargins = activeLines.map((l) => l.minX).sort((a, b) => a - b);
    const baseLeftMargin = leftMargins.length > 0 ? leftMargins[Math.floor(leftMargins.length * 0.15)]! : 50;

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

      const isCentered = line.minX > baseLeftMargin + pageWidth * 0.14 && line.text.length < 90;
      if (
        (isCentered && looksLikeStandaloneFormula(line.text)) ||
        line.text.includes(`${BS}frac{`) ||
        line.text.includes('∫_{')
      ) {
        flushParagraph();
        positionedBlocks.push({
          yTop: line.yTop,
          kind: 'formula',
          content: `$$${convertPlainFormulaToLatex(line.text)}$$`,
        });
        continue;
      }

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

    try {
      const opList = await page.getOperatorList();
      const seenObjIds = new Set<string>();
      let currentCtm = new Array<number>(1, 0, 0, 1, 0, 0);
      const ctmStack = new Array<Array<number>>();

      for (let i = 0; i < opList.fnArray.length; i++) {
        const fn = opList.fnArray.at(i);
        const args = opList.argsArray.at(i);

        if (fn === pdfjsLib.OPS.save) {
          ctmStack.push([...currentCtm]);
        } else if (fn === pdfjsLib.OPS.restore) {
          currentCtm = ctmStack.pop() || new Array<number>(1, 0, 0, 1, 0, 0);
        } else if (fn === pdfjsLib.OPS.transform && Array.isArray(args) && args.length >= 6) {
          currentCtm = multiplyPdfMatrices(currentCtm, args as Array<number>);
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
            await savePdfImageToPng(imgObj, join(imagesDir, imgFileName));

            positionedBlocks.push({
              yTop: imgAnchorY,
              kind: 'image',
              content: `![Рисунок ${imgCounter}](images/${imgFileName})`,
            });
          }
        }
      }
    } catch (imgErr) {
      console.warn(`PdfConverter: Не удалось извлечь картинки со стр. ${pageNum} PDF:`, imgErr);
    }

    positionedBlocks.sort((a, b) => a.yTop - b.yTop);

    const pageMd = positionedBlocks.map((b) => b.content).join('\n\n');
    if (pageMd.trim()) {
      allPagesMarkdown.push(pageMd);
    }
  }

  return allPagesMarkdown.join('\n\n');
}

function isChartAxisNoise(line: string): boolean {
  const clean = line.trim();
  return /^(\d+(.\d+)?\s+){3,}\d+(.\d+)?(\s*[a-zA-Zа-яА-Я%°,]+)?$/.test(clean);
}

function multiplyPdfMatrices(m1: Array<number>, m2: Array<number>): Array<number> {
  const a1 = m1.at(0)!, b1 = m1.at(1)!, c1 = m1.at(2)!, d1 = m1.at(3)!, e1 = m1.at(4)!, f1 = m1.at(5)!;
  const a2 = m2.at(0)!, b2 = m2.at(1)!, c2 = m2.at(2)!, d2 = m2.at(3)!, e2 = m2.at(4)!, f2 = m2.at(5)!;
  return new Array<number>(
    a1 * a2 + b1 * c2,
    a1 * b2 + b1 * d2,
    c1 * a2 + d1 * c2,
    c1 * b2 + d1 * d2,
    e1 * a2 + f1 * c2 + e2,
    e1 * b2 + f1 * d2 + f2
  );
}

async function savePdfImageToPng(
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

