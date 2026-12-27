import {
  GREEK_TO_LATEX,
  normalizeMathAlphanumerics,
  unicodeMathToLatex,
  convertUnicodeScriptsToLatex,
} from './mathNormalizer.js';

const BS = String.fromCharCode(92); // '\'

/**
 * Полный конвейер авто-оформления любого студенческого документа:
 * 1. чистка LaTeX и склейка индексов;
 * 2. распознавание формул, набранных обычным текстом;
 * 3. выделение подзаголовков, списков, определений, выводов и подписей к рисункам.
 */
export function beautifyAndFormatMarkdown(rawMd: string, questionText: string): string {
  let text = normalizeMathAlphanumerics(rawMd)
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

  // 0. Корректируем разметку жирного текста из Word
  text = text
    .replace(/\u200B/g, '')
    .replace(/\*{4,}([^*\n]+?)\*{4,}/g, '**\$1**')
    .replace(/\*\*([=≈<>+\-−*/()[\]]+)\*\*/g, '\$1')
    .replace(/\*\*([^*\(\n]+?)\*\*:\s*(\$[^\)\n]+\$)\*\*/g, '**\$1: \$2**');

  // 1. Чистим экранирование, звёздочки ** и вертикальные черты модуля │ внутри LaTeX-формул
  text = text
    .replace(/\$\$([^\n\$]+?)\$\$/g, (_match, expr) => {
      const clean = expr
        .replace(/\\([_*[\]])/g, '\$1')
        .replace(/\*{1,2}/g, '')
        .replace(/│/g, '|')
        .trim();
      return `\n\n$$${clean}$$\n\n`;
    })
    .replace(/\$([^\n\$]+?)\$/g, (_match, expr) => {
      const clean = expr
        .replace(/\\([_*[\]])/g, '\$1')
        .replace(/\*{1,2}/g, '')
        .replace(/│/g, '|')
        .trim();
      return `$${clean}$`;
    });

  // Переводим юникод-надстрочные и юникод-подстрочные символы в LaTeX
  text = convertUnicodeScriptsToLatex(text);

  // Склеиваем переменную перед индексом/степенью: P₂ -> P₂
  text = text.replace(/([A-Za-zА-Яа-яα-ωΑ-Ω])\$([_^]\{[^}]+\})\$/g, '\[\$1\$2\]');

  // Склеиваем подряд идущие формулы ТОЛЬКО если вторая начинается с индекса или степени (_ или ^)
  text = text.replace(/\$([^\n\(]+)\$\$([_^][^\n\)]+)\$/g, '\[\$1\$2\]');

  // Если два самостоятельных уравнения стоят подряд в одной строке через пробел
  text = text.replace(/\$([^\n\(]+=[^\n\)]+)\$\s*\$([^\n\(]+=[^\n\)]+)\$/g, '\[\$1 \qquad \$2\]');

  // Разделяем слипшиеся картинки на отдельные строки
  text = text.replace(/(!\[[^\]]*\]\([^)]+\))\s*(?=!\[)/g, '\$1\n\n');

  // Чиним разорванное жирное выделение перед формулой с двоеточием
  text = text.replace(/\*\*([^*]+?)\*\*\s*(\$[^\$\n]+\$)\*\*:\*\*/g, '**\$1 \$2:**');

  // 2. Построчное структурное оформление
  const lines = text.split('\n');
  const formattedLines: Array<string> = [];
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

    if (
      line.startsWith('#') ||
      line.startsWith('|') ||
      line.startsWith('>') ||
      line.startsWith('$$') ||
      /^!\[.*\]\(.*\)$/.test(line)
    ) {
      formattedLines.push(line);
      continue;
    }

    if (/^[•▪●○■□]\s+/.test(line)) {
      line = line.replace(/^[•▪●○■□]\s+/, '- ');
    } else if (/^[–—]\s+(?=[а-яa-z0-9])/i.test(line)) {
      line = line.replace(/^[–—]\s+/, '- ');
    }

    const prevNonEmpty = [...formattedLines].reverse().find((l) => l.trim().length > 0) || '';
    if (
      prevNonEmpty.startsWith('![') &&
      /^(рис\.?|рисунок|схема|график|диаграмма)\s*\d*/i.test(line)
    ) {
      formattedLines.push(`*${line.replace(/^\*+|\*+$/g, '')}*`);
      continue;
    }

    const calloutMatch = line.match(/^(Примечание|Важно|Вывод|Выводы|Замечание|Итог)\s*[:.—-]\s*(.+)$/i);
    if (calloutMatch) {
      const label = calloutMatch[1]!;
      const rest = enrichInlineMath(calloutMatch[2]!);
      formattedLines.push(`> **${label[0]!.toUpperCase() + label.slice(1).toLowerCase()}:** ${rest}`);
      continue;
    }

    if (!line.startsWith('-') && !/^\d+[.)]\s/.test(line) && looksLikeStandaloneFormula(line)) {
      const latex = convertPlainFormulaToLatex(line);
      formattedLines.push(`\n$$${latex}$$\n`);
      continue;
    }

    line = enrichInlineMath(line);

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
        const converted = unicodeMathToLatex(cleanedTail).replace(/\s+/g, ' ').trim();
        return `: $${converted}$${punct}`;
      }
    );

    const strippedBold = line.replace(/^\*\*|\*\*$/g, '').trim();
    const cyrWordsInLine = strippedBold.replace(/\\text\{[^}]*\}/g, '').match(/[а-яА-ЯёЁ]{3,}/g) || [];
    if (
      strippedBold.includes('$') &&
      strippedBold.length <= 85 &&
      cyrWordsInLine.length === 0 &&
      /[=<>≤≥≈]/.test(strippedBold) &&
      !strippedBold.startsWith('-')
    ) {
      const merged = unicodeMathToLatex(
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

    line = highlightLeadingTerm(line);
    formattedLines.push(line);
  }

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
export function highlightLeadingTerm(line: string): string {
  const listDefMatch = line.match(/^(\s*(?:-|\d+\.)\s+)([А-ЯA-ZЁ][а-яА-ЯёЁa-zA-Z0-9\s()/-]{1,45}?)\s+([—–-])\s+(.+)$/);
  if (listDefMatch && !listDefMatch[2]!.includes('**')) {
    return `${listDefMatch[1]}**${listDefMatch[2]!.trim()}** ${listDefMatch[3]} ${listDefMatch[4]}`;
  }

  const paraDefMatch = line.match(/^([А-ЯA-ZЁ][а-яА-ЯёЁa-zA-Z0-9\s()/-]{2,50}?)\s+([—–])\s+(это\s+.+|называется\s+.+|представляет\s+.+|характеризует\s+.+)$/i);
  if (paraDefMatch && !paraDefMatch[1]!.includes('**')) {
    return `**${paraDefMatch[1]!.trim()}** ${paraDefMatch[2]} ${paraDefMatch[3]}`;
  }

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
export function looksLikeStandaloneFormula(line: string): boolean {
  const clean = line.trim();
  if (clean.length < 3 || clean.length > 110) return false;
  if (clean.startsWith('$') || clean.startsWith('#') || clean.startsWith('|')) return false;

  const cyrillicWords = clean.match(/[а-яА-ЯёЁ]{4,}/g) || [];
  if (cyrillicWords.length > 2) return false;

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
export function convertPlainFormulaToLatex(raw: string): string {
  let expr = raw
    .replace(/\$/g, '')
    .replace(/^\*{1,2}|\*{1,2}$/g, '')
    .replace(/\\([[\]_*])/g, '$1')
    .trim();

  expr = expr.replace(/(?<=[A-Za-z0-9α-ωΑ-Ω)\]}])\*(?=[A-Za-z0-9α-ωΑ-Ω(\\[{])/g, ` ${BS}cdot `);
  expr = expr.replace(/\*/g, '');

  let tagSuffix = '';
  const tagMatch = expr.match(/\s+\((\d+(?:\.\d+)*)\)\s*$/);
  if (tagMatch && tagMatch[1]) {
    tagSuffix = ` ${BS}tag{${tagMatch[1]}}`;
    expr = expr.slice(0, tagMatch.index).trim();
  }

  expr = unicodeMathToLatex(expr);

  expr = expr
    .replace(/<=/g, `${BS}le `)
    .replace(/>=/g, `${BS}ge `)
    .replace(/!=/g, `${BS}neq `)
    .replace(/~=/g, `${BS}approx `);

  expr = expr.replace(/\b(sin|cos|tg|ctg|tan|cot|arcsin|arccos|arctg|ln|lg|log|exp|lim|max|min)\b/gi, (m) => {
    return `${BS}${m.toLowerCase()}`;
  });

  expr = expr.replace(/\\sqrt\s*\(([^()]+)\)/g, `${BS}sqrt{$1}`);

  expr = expr.replace(/([A-Za-zа-яА-Я]+)_([A-Za-z0-9а-яА-ЯёЁ]+)/g, (_m, base, sub) => {
    const cleanSub = /[а-яА-ЯёЁ]{2,}/.test(sub) ? `${BS}text{${sub}}` : sub;
    return `${base}_{${cleanSub}}`;
  });

  expr = expr.replace(/\b([A-Za-z])(\d{1,2})([а-яА-ЯёЁ]{1,6})\b/g, `$1_{$2${BS}text{$3}}`);
  expr = expr.replace(/\b([A-Za-z])([а-яА-ЯёЁ]{1,6}(?:\.[а-яА-ЯёЁ]{1,6})*)\b/g, `$1_{${BS}text{$2}}`);
  expr = expr.replace(/\b([A-Z])(\d{1,2})\b/g, '$1_{$2}');

  expr = expr.replace(/\^(-?[A-Za-z0-9]+)/g, '^{$1}');
  expr = expr.replace(/(?<!\\)%/g, `${BS}%`);
  expr = expr.replace(/;\s+/g, `; ${BS}qquad `);
  expr = expr.replace(/\$/g, '');

  const protectedTexts: Array<string> = [];
  expr = expr.replace(/\\text\{([^}]*)\}/g, (_m, inner) => {
    const idx = protectedTexts.push(inner) - 1;
    return `@@PTXT_${idx}@@`;
  });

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
export function enrichInlineMath(line: string): string {
  const segments = line.split(/(\$[^$]+\$|!\[[^\]]*\]\([^)]+\)|\[[^\]]+\]\([^)]+\))/g);

  return segments
    .map((seg) => {
      if (!seg) return seg;
      if (seg.startsWith('$') || seg.startsWith('![') || /^\[[^\]]+\]\([^)]+\)$/.test(seg)) {
        return seg;
      }

      let s = seg;

      s = s.replace(/(?<![A-Za-zА-Яа-я0-9_])([α-ωΑ-Ω])(?![A-Za-zА-Яа-я0-9_])/g, (_m, g) => {
        return GREEK_TO_LATEX[g] ? `$${GREEK_TO_LATEX[g]}$` : g;
      });

      s = s.replace(/\b([A-Za-z])_([A-Za-z0-9а-яА-ЯёЁ]{1,6})\b/g, (_m, v, sub) => {
        const cleanSub = /[а-яА-ЯёЁ]{2,}/.test(sub) ? `${BS}text{${sub}}` : sub;
        return `$${v}_{${cleanSub}}$`;
      });
      s = s.replace(/\b([A-Za-z0-9]+)\^(-?[A-Za-z0-9]{1,5})\b/g, '$$$1^{$2}$$');

      s = s.replace(/\b([A-Z])(\d{1,2})\b/g, '$$$1_{$2}$$');
      s = s.replace(/\b([A-Z])(ном|кз|хх|мах|мин|макс|раб|пуск|вх|вых)\b/g, `$$$1_{${BS}text{$2}}$$`);
      s = s.replace(/(?<![а-яА-ЯёЁa-zA-Z])(мм|см|дм|м|км)([23])(?![а-яА-ЯёЁa-zA-Z0-9])/g, `$${BS}text{$1}^{$2}$`);

      s = s.replace(/\b(cos|sin|tg|ctg)\s*([α-ωΑ-Ω])\b/gi, (_m, fn, g) => {
        const gLatex = GREEK_TO_LATEX[g] || g;
        return `$${BS}${fn.toLowerCase()}${gLatex}$`;
      });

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

      s = s.replace(/\$([^\$]+)\$\$([^\$]+)\$/g, '$$$1$2$');

      return s;
    })
    .join('');
}

