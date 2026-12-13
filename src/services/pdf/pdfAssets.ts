import { existsSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * Ресурсы, которые встраиваются в HTML перед печатью в PDF:
 * текстовые шрифты (data-URI, чтобы PDF не зависел от шрифтов на машине)
 * и локальная установка MathJax из `node_modules`.
 */

interface FontFace {
  weight: number;
  style: 'normal' | 'italic';
}

export interface FontFamilyRequest {
  /** Пакет `@fontsource`, например `tinos`. */
  package: string;
  /** Имя семейства в CSS. */
  family: string;
  /** Нужные начертания (жирный/курсив для остальных браузер синтезирует сам). */
  faces: FontFace[];
  /** Unicode-наборы (нарезки woff2 внутри пакета). */
  subsets: string[];
}

/**
 * Конспект: Tinos (метрически совместим с Times New Roman, есть кириллица).
 * Операторы вроде `≤ → ≈ √ ∫ ∑ ∞` в Tinos отсутствуют, поэтому за ним идёт
 * DejaVu Serif / DejaVu Sans — браузер берёт из них только недостающие символы.
 */
export const CONSPECT_FONTS: FontFamilyRequest[] = [
  {
    package: 'tinos',
    family: 'Tinos',
    faces: [
      { weight: 400, style: 'normal' },
      { weight: 400, style: 'italic' },
      { weight: 700, style: 'normal' },
      { weight: 700, style: 'italic' },
    ],
    subsets: ['latin', 'cyrillic', 'greek'],
  },
  { package: 'dejavu-serif', family: 'DejaVu Symbols Serif', faces: [{ weight: 400, style: 'normal' }], subsets: ['latin'] },
  { package: 'dejavu-sans', family: 'DejaVu Symbols Sans', faces: [{ weight: 400, style: 'normal' }], subsets: ['latin'] },
];

/** Шпаргалки: Arimo (метрически совместим с Arial) + та же запаска для символов. */
export const SHPORY_FONTS: FontFamilyRequest[] = [
  {
    package: 'arimo',
    family: 'Arimo',
    faces: [
      { weight: 400, style: 'normal' },
      { weight: 400, style: 'italic' },
      { weight: 700, style: 'normal' },
      { weight: 700, style: 'italic' },
    ],
    subsets: ['latin', 'cyrillic', 'greek'],
  },
  { package: 'dejavu-sans', family: 'DejaVu Symbols Sans', faces: [{ weight: 400, style: 'normal' }], subsets: ['latin'] },
];

/** CSS-стек шрифтов для подстановки в правила документа. */
export const CONSPECT_FONT_STACK = "'Tinos', 'DejaVu Symbols Serif', 'DejaVu Symbols Sans', serif";
export const SHPORY_FONT_STACK = "'Arimo', 'DejaVu Symbols Sans', sans-serif";

const fontsCssCache = new Map<string, string>();

/** Собирает `@font-face` с телами шрифтов, закодированными в data-URI. */
export function buildEmbeddedFontsCss(requests: FontFamilyRequest[]): string {
  const cacheKey = JSON.stringify(requests);
  const cached = fontsCssCache.get(cacheKey);
  if (cached) return cached;

  const nodeModules = join(process.cwd(), 'node_modules', '@fontsource');
  const rules: string[] = [];
  for (const req of requests) {
    for (const face of req.faces) {
      for (const subset of req.subsets) {
        const file = join(nodeModules, req.package, 'files', `${req.package}-${subset}-${face.weight}-${face.style}.woff2`);
        if (!existsSync(file)) {
          throw new Error(`Не найден файл шрифта ${file}. Выполните «npm install».`);
        }
        const body = readFileSync(file).toString('base64');
        rules.push(
          `@font-face{font-family:'${req.family}';font-style:${face.style};font-weight:${face.weight};` +
            `font-display:block;src:url(data:font/woff2;base64,${body}) format('woff2');}`
        );
      }
    }
  }

  const css = rules.join('\n');
  fontsCssCache.set(cacheKey, css);
  return css;
}

/** Относительный URL, пригодный для страницы, лежащей в `fromDir`. */
function urlFrom(fromDir: string, target: string): string {
  const rel = relative(fromDir, target).split(sep).join('/');
  return rel.startsWith('.') || rel.includes('/') ? rel : `./${rel}`;
}

/**
 * Конфигурация MathJax v4 (SVG-вывод). Компоненты и шрифт формул грузятся
 * из локального `node_modules`, поэтому сборка работает без интернета.
 *
 * Страница обязательно открывается по `file://`: в `about:blank` MathJax
 * падает на определении своего базового URL.
 */
export function buildMathJaxSetup(params: {
  htmlDir: string;
  scale: number;
  unknownFamily: string;
}): { scriptSrc: string; configJson: string } {
  const nodeModules = join(process.cwd(), 'node_modules');
  const startup = join(nodeModules, 'mathjax', 'startup.js');
  if (!existsSync(startup)) {
    throw new Error(`Не найден MathJax (${startup}). Выполните «npm install».`);
  }
  if (!existsSync(join(nodeModules, '@mathjax', 'mathjax-newcm-font'))) {
    throw new Error('Не найден шрифт формул MathJax (@mathjax/mathjax-newcm-font). Выполните «npm install».');
  }

  const config = {
    loader: { load: ['input/tex', 'output/svg'] },
    tex: {
      // обрабатываются только формулы, которые мы сами пометили при разборе markdown
      inlineMath: [['\\(', '\\)']],
      displayMath: [['\\[', '\\]']],
      tags: 'ams',
    },
    output: {
      fontPath: `${urlFrom(params.htmlDir, join(nodeModules, '@mathjax'))}/%%FONT%%-font`,
      // длинные выключные формулы переносятся по строкам, а не сжимаются
      displayOverflow: 'linebreak',
      linebreaks: { inline: true, width: '100%', lineleading: 0.25 },
      scale: params.scale,
      unknownFamily: params.unknownFamily,
    },
    svg: { fontCache: 'global' },
    options: { enableMenu: false },
  };

  return { scriptSrc: urlFrom(params.htmlDir, startup), configJson: JSON.stringify(config) };
}
