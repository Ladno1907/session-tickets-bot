/**
 * Движок раскладки PDF (конспект и шпаргалки).
 *
 * Функции этого файла исполняются ВНУТРИ страницы Puppeteer (`page.evaluate`),
 * поэтому не должны ссылаться на что-либо за пределами своего тела.
 *
 * Идея: страница — это коробка фиксированного размера, внутри которой лежат
 * «потоки» (`[data-flow]`): одна колонка у конспекта, три у шпаргалок. Движок
 * переносит блоки билета из источника в потоки по порядку и сам решает, где
 * разорвать абзац / список / таблицу, когда место в колонке кончается.
 * Печать браузера ничего не фрагментирует — она просто печатает готовые страницы.
 *
 * Правила разрыва:
 *  - билет, который целиком помещается в одну колонку (страницу), никогда не рвётся:
 *    если ему не хватает места, он целиком уходит в следующую колонку;
 *  - билет выше целой колонки рвётся: абзац — только по границе строк, под заголовком
 *    должно остаться не меньше `minGlueLines` строк, в следующую колонку должно уйти
 *    не меньше `minTailLines` строк — иначе узел уезжает целиком;
 *  - заголовок никогда не остаётся внизу колонки без текста (data-keep-next, h1–h6);
 *  - список рвётся между пунктами, таблица — между строками (с повтором шапки).
 */

export interface PdfLayoutFlow {
  /** Селектор контейнера с ещё не разложенным содержимым потока. */
  source: string;
  /** Номер страницы, с которой начинается поток (с 1). */
  startPage: number;
  /** Селектор `<template>` первой страницы потока. */
  firstTemplate: string;
  /** Селектор `<template>` остальных страниц потока. */
  nextTemplate: string;
}

export interface PdfLayoutOptions {
  /** Минимум строк, которое должно остаться под заголовком в той же колонке. */
  minGlueLines: number;
  /** Минимум строк, который должен уйти в следующую колонку при разрыве абзаца. */
  minTailLines: number;
  /** Билет выше целой колонки не начинают, если в ней осталось меньше этой доли высоты. */
  minStartFraction: number;
  /** Ставить метку «№N» над продолжением разорванного билета в следующей колонке. */
  continuationMarks: boolean;
  /**
   * Насколько можно уменьшить кегль билета, чтобы он уместился в одну колонку
   * целиком, без разрыва (0.85 — максимум на 15% мельче; 1 — не уменьшать).
   * Билеты, которые не влезают даже после дожатия, рвутся — их «хвост» при этом
   * заведомо больше (1 − maxTicketShrink) высоты колонки, микрокусков не бывает.
   */
  maxTicketShrink: number;
}

export interface PdfLayoutInput {
  flows: PdfLayoutFlow[];
  options: PdfLayoutOptions;
}

export interface PdfLayoutReport {
  pages: number;
  /** Номер страницы, на которой лежит элемент с `data-mark` (например, начало билета). */
  marks: Record<string, number>;
  warnings: string[];
}

export function runPdfLayout(input: PdfLayoutInput): PdfLayoutReport {
  const EPS = 0.75;
  const opt = input.options;
  const warnings: string[] = [];
  const marks: Record<string, number> = {};
  const pagesRoot = document.querySelector<HTMLElement>('#pages');
  if (!pagesRoot) throw new Error('В документе нет контейнера #pages');

  // -------------------------------------------------------------------------
  // УТИЛИТЫ
  // -------------------------------------------------------------------------

  type Atom = { element: boolean; node: Node; forced: boolean; block: boolean };
  type Pos = { node: Node; offset: number };
  type Line = { top: number; bottom: number; atom: Atom; index: number };
  type Kind = 'text' | 'list' | 'table' | 'container' | 'atomic';
  type PlaceResult = 'ok' | 'split' | 'moved' | 'unrolled';

  const BLOCK_DISPLAY = new Set(['block', 'list-item', 'table', 'flex', 'grid', 'flow-root']);
  const ATOMIC_TAGS = new Set([
    'IMG', 'SVG', 'VIDEO', 'IFRAME', 'CANVAS', 'INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'OBJECT', 'EMBED', 'HR', 'MATH',
  ]);
  const INLINE_WRAPPERS = new Set(['STRONG', 'B', 'EM', 'I', 'SPAN', 'A', 'CODE', 'SUP', 'SUB', 'SMALL', 'U', 'S', 'MARK', 'FONT']);

  const tagOf = (el: Element): string => el.tagName.toLowerCase();
  const bottom = (el: Element): number => el.getBoundingClientRect().bottom;
  const label = (el: Element): string => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 70);
  const note = (page: number, text: string) => {
    warnings.push(`Стр. ${page}: ${text}`);
  };
  const isCaptionText = (el: HTMLElement): boolean => {
    const text = (el.textContent || '').trim();
    return (
      text.length < 220 &&
      /^(рис|рисунок|график|диаграмма|табл|таблица|схема|зависимость|осциллограмма|спектрограмма)\s*[.:№]?\s*\d/i.test(text)
    );
  };

  /** Блок без текста: только картинка или только формула — его нельзя разорвать. */
  const isSolid = (el: HTMLElement): boolean => {
    if (el.classList.contains('math-display')) return true;
    const hasText = !!(el.textContent || '').trim();
    if (el.querySelector('img, svg') && !hasText) return true;
    return el.children.length === 1 && el.firstElementChild!.tagName === 'MJX-CONTAINER';
  };

  const kindOf = (el: HTMLElement): Kind => {
    const tag = tagOf(el);
    if (tag === 'table') return 'table';
    if (tag === 'ul' || tag === 'ol') return 'list';
    if (isSolid(el)) return 'atomic';
    if (tag === 'p' || tag === 'div') {
      const blocks = Array.from(el.children).filter(
        (c) => c.tagName === 'UL' || c.tagName === 'OL' || c.tagName === 'TABLE' || BLOCK_DISPLAY.has(getComputedStyle(c).display)
      );
      return tag === 'div' && blocks.length > 0 ? 'container' : 'text';
    }
    if (/^h[1-6]$/.test(tag) || tag === 'dt' || tag === 'dd') return 'text';
    if (tag === 'blockquote' || tag === 'section' || tag === 'figure' || tag === 'details') return 'container';
    return 'atomic';
  };

  /** Разворачивает «билеты» в плоский список блоков (шапка + тело). */
  const flatten = (src: HTMLElement): HTMLElement[] => {
    const out: HTMLElement[] = [];
    const visit = (el: HTMLElement, ticket?: string) => {
      const own = el.dataset.ticket ?? ticket;
      if (own) el.dataset.ticket = own;
      if (el.hasAttribute('data-flow-expand')) {
        Array.from(el.children).forEach((c) => visit(c as HTMLElement, own));
        return;
      }
      out.push(el);
    };
    Array.from(src.children).forEach((c) => visit(c as HTMLElement));

    // подпись рисунка не должна отрываться от самого рисунка
    for (let i = 0; i + 1 < out.length; i++) {
      const cur = out[i];
      const next = out[i + 1];
      const curCaption = kindOf(cur) === 'text' && isCaptionText(cur);
      const nextCaption = kindOf(next) === 'text' && isCaptionText(next);
      if (kindOf(cur) === 'atomic' && nextCaption) {
        cur.setAttribute('data-keep-next', '');
        next.classList.add('caption');
      } else if (curCaption && kindOf(next) === 'atomic') {
        cur.classList.add('caption');
        cur.setAttribute('data-keep-next', '');
      }
    }
    return out;
  };

  // -------------------------------------------------------------------------
  // СТРОКИ: находим границу строки и точку разрыва в DOM
  // -------------------------------------------------------------------------

  /**
   * Атомы — это текстовые узлы и неразрывные элементы (формулы, картинки, `<br>`,
   * вложенные блоки). Обычные `strong` / `em` / `span` прозрачны — проваливаемся внутрь.
   */
  const collectAtoms = (root: HTMLElement): Atom[] => {
    const atoms: Atom[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let forced = false;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeType === Node.TEXT_NODE) {
        if (!n.nodeValue || !/\S/.test(n.nodeValue)) continue;
        atoms.push({ element: false, node: n, forced, block: false });
        forced = false;
        continue;
      }
      const el = n as HTMLElement;
      if (el.tagName === 'BR') {
        forced = true;
        continue;
      }
      const display = getComputedStyle(el).display;
      const block = BLOCK_DISPLAY.has(display);
      if (ATOMIC_TAGS.has(el.tagName) || block || display !== 'inline') {
        atoms.push({ element: true, node: el, forced, block });
        forced = false;
        // детей атомарного элемента не разбираем — прыгаем за его поддерево
        let last: Node = el;
        while (last.lastChild) last = last.lastChild;
        if (last !== el) walker.currentNode = last;
      }
    }
    return atoms;
  };

  const rectsOf = (atom: Atom): DOMRectList => {
    if (atom.element) return (atom.node as Element).getClientRects();
    const range = document.createRange();
    range.selectNodeContents(atom.node);
    return range.getClientRects();
  };

  /** Считает строки блока и находит первую строку, которая не помещается до `limit`. */
  const analyzeLines = (el: HTMLElement, limit: number): { total: number; fit: number; line: Line | null } => {
    const lines: Line[] = [];
    let prevRight = -Infinity;
    for (const atom of collectAtoms(el)) {
      const rects = rectsOf(atom);
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (r.width < 0.3) continue;
        const startsNew = lines.length === 0 || i > 0 || atom.forced || atom.block || r.left < prevRight - 0.5;
        if (startsNew) {
          lines.push({ top: r.top, bottom: r.bottom, atom, index: i });
          prevRight = r.right;
        } else {
          const cur = lines[lines.length - 1];
          cur.top = Math.min(cur.top, r.top);
          cur.bottom = Math.max(cur.bottom, r.bottom);
          prevRight = Math.max(prevRight, r.right);
        }
      }
    }
    let fit = lines.length;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].bottom > limit + EPS) {
        fit = i;
        break;
      }
    }
    return { total: lines.length, fit, line: fit < lines.length ? lines[fit] : null };
  };

  /** Позиция в DOM, с которой начинается заданная строка. */
  const splitPos = (line: Line): Pos | null => {
    const node = line.atom.node;
    if (line.atom.element) {
      const parent = node.parentNode;
      if (!parent) return null;
      return { node: parent, offset: Array.prototype.indexOf.call(parent.childNodes, node) };
    }
    const text = node as Text;
    const len = text.nodeValue ? text.nodeValue.length : 0;
    if (line.index === 0 || len === 0) return { node: text, offset: 0 };
    // внутри текстового узла двоичным поиском ищем первый символ новой строки
    const target = rectsOf(line.atom)[line.index].top;
    const range = document.createRange();
    const yAt = (offset: number): number => {
      range.setStart(text, offset);
      range.setEnd(text, offset);
      const rects = range.getClientRects();
      return rects.length ? rects[0].top : NaN;
    };
    let lo = 1;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const y = yAt(mid);
      if (Number.isNaN(y) || y >= target - 0.5) hi = mid;
      else lo = mid + 1;
    }
    return { node: text, offset: lo };
  };

  /** Убирает пустые `strong`/`em`/…, оставшиеся на краю после разрыва. */
  const trimEdge = (el: HTMLElement, edge: 'start' | 'end') => {
    for (let i = 0; i < 50; i++) {
      const n = (edge === 'start' ? el.firstChild : el.lastChild) as HTMLElement | null;
      if (!n || n.nodeType !== Node.ELEMENT_NODE) return;
      if (INLINE_WRAPPERS.has(n.tagName) && !n.textContent) el.removeChild(n);
      else return;
    }
  };

  /** Рвёт `el` в позиции `pos`: всё до позиции уходит в новую «голову», остальное остаётся в `el`. */
  const splitAt = (el: HTMLElement, pos: Pos): HTMLElement | null => {
    const range = document.createRange();
    range.setStart(el, 0);
    range.setEnd(pos.node, pos.offset);
    let headFragment: DocumentFragment;
    try {
      headFragment = range.extractContents();
    } catch {
      return null;
    }
    const meaningful =
      headFragment.querySelector('img, svg, mjx-container, br, hr') || (headFragment.textContent || '').trim();
    if (!meaningful) {
      el.prepend(headFragment);
      return null;
    }
    const head = el.cloneNode(false) as HTMLElement;
    head.removeAttribute('id');
    head.appendChild(headFragment);
    trimEdge(head, 'end');
    trimEdge(el, 'start');
    head.classList.add('flow-split-head');
    el.classList.add('flow-split-tail');
    el.parentNode!.insertBefore(head, el);
    return head;
  };

  const unsplit = (head: HTMLElement, el: HTMLElement) => {
    // переносим с конца: вставка каждого `lastChild` перед `el.firstChild` сохраняет порядок
    // (перенос `firstChild` разворачивал детей «головы» задом наперёд и перемешивал абзац)
    while (head.lastChild) el.insertBefore(head.lastChild, el.firstChild);
    head.remove();
    el.classList.remove('flow-split-tail');
  };

  // -------------------------------------------------------------------------
  // УМЕНЬШЕНИЕ: блок шире колонки или выше целой колонки
  // -------------------------------------------------------------------------

  const shrinkStep = (el: HTMLElement) => {
    const k = parseFloat(el.dataset.fitScale || '1') * 0.93;
    el.dataset.fitScale = k.toFixed(3);
    // размеры формул заданы в ex — они масштабируются вместе с font-size
    if (el.tagName === 'MJX-CONTAINER') el.style.fontSize = `${(k * 100).toFixed(1)}%`;
    else el.style.zoom = k.toFixed(3);
  };

  /** Блок, который шире колонки, ужимаем, чтобы он не вылезал за край. */
  const fitWidth = (scope: HTMLElement, flow: HTMLElement) => {
    const right = flow.getBoundingClientRect().right;
    const targets: HTMLElement[] = [];
    if (scope.matches('table, mjx-container[display], pre')) targets.push(scope);
    scope.querySelectorAll('table, mjx-container[display], pre').forEach((el) => targets.push(el as HTMLElement));
    for (const el of targets) {
      let guard = 0;
      while (guard < 12 && (el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > right + 1)) {
        shrinkStep(el);
        guard++;
      }
      if (guard >= 12) {
        // уменьшением не влезает — вписываем в колонку переносом, а не оставляем вылезающим за край
        if (tagOf(el) === 'table') {
          el.style.tableLayout = 'fixed';
          el.style.width = '100%';
          el.style.wordBreak = 'break-word';
        } else {
          el.style.whiteSpace = 'pre-wrap';
          el.style.wordBreak = 'break-word';
        }
        if (el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > right + 1) {
          note(currentPage(), `блок шире колонки: «${label(el)}»`);
        }
      }
    }
  };

  /** Блок выше целой колонки: уменьшаем картинку / формулу / таблицу по высоте. */
  const shrinkToFit = (node: HTMLElement, limit: number): boolean => {
    const rect = node.getBoundingClientRect();
    const avail = limit - rect.top;
    if (avail <= 0) return false;
    if (rect.height <= avail + EPS) return true;
    const images = Array.from(node.querySelectorAll('img')).filter((img) => img.getBoundingClientRect().height > 4);
    if (images.length > 0) {
      const extra = rect.height - avail;
      for (const img of images) {
        img.style.maxHeight = `${Math.max(24, img.getBoundingClientRect().height - extra)}px`;
        img.style.width = 'auto';
      }
    } else if (node.querySelector('mjx-container')) {
      const k = Math.max(0.35, avail / rect.height);
      node.querySelectorAll<HTMLElement>('mjx-container').forEach((m) => {
        m.style.fontSize = `${(k * 100).toFixed(1)}%`;
      });
    } else {
      const k = Math.max(0.4, avail / rect.height);
      node.style.zoom = k.toFixed(3);
    }
    return node.getBoundingClientRect().bottom <= limit + EPS;
  };

  const fixColumnWidths = (table: HTMLElement) => {
    const row = table.querySelector('tr') as HTMLTableRowElement | null;
    if (!row || table.querySelector(':scope > colgroup')) return;
    const widths = Array.from(row.cells).map((cell) => cell.getBoundingClientRect().width);
    if (widths.length === 0) return;
    const colgroup = document.createElement('colgroup');
    for (const w of widths) {
      const col = document.createElement('col');
      col.style.width = `${w.toFixed(2)}px`;
      colgroup.appendChild(col);
    }
    table.prepend(colgroup);
  };

  // -------------------------------------------------------------------------
  // ПОТОК
  // -------------------------------------------------------------------------

  let currentPage = (): number => 0;

  for (const flow of input.flows) {
    const src = document.querySelector<HTMLElement>(flow.source);
    if (!src) throw new Error(`Не найден источник раскладки ${flow.source}`);

    let pending = flatten(src);
    let boxes: HTMLElement[] = [];
    let box: HTMLElement | null = null;
    let page = flow.startPage - 1;
    let firstPage = true;
    let lastPlaced: HTMLElement | null = null;
    let glue = false;
    const contMarks = new Map<string, HTMLElement>();

    currentPage = () => page;

    const openBox = () => {
      while (boxes.length === 0) {
        page += 1;
        const selector = firstPage ? flow.firstTemplate : flow.nextTemplate;
        const tpl = document.querySelector<HTMLTemplateElement>(selector);
        if (!tpl || !tpl.content.firstElementChild) throw new Error(`Не найден шаблон страницы «${selector}»`);
        const pageEl = tpl.content.firstElementChild.cloneNode(true) as HTMLElement;
        pageEl.dataset.page = String(page);
        pagesRoot.appendChild(pageEl);
        boxes = Array.from(pageEl.querySelectorAll<HTMLElement>('[data-flow]'));
        firstPage = false;
      }
      box = boxes.shift()!;
      lastPlaced = null;
    };

    openBox();
    const boxHeight = box!.getBoundingClientRect().height;

    /**
     * Билет чуть выше целой колонки можно уместить на одной полосе, слегка уменьшив
     * кегль, — разрыв ради пары строк хуже, чем текст мельче. А если разрыв оставил бы
     * «огрызок» из пары строк (хвост ≤ orphanTailFraction высоты билета), дожимаем ещё
     * глубже — до minOrphanShrink. Отступы заданы в мм и не сжимаются, поэтому масштаб
     * подбираем по фактическому замеру: в исходнике потока переменная --squeeze на детях
     * билета не действует (правило `.flow > *` бьёт только по прямым детям колонки),
     * поэтому для замера масштабируем сам article инлайновым font-size, а билетам,
     * которые дожали, выставляем --squeeze на узлах — сработает при размещении в колонке.
     */
    const squeezeScales = new Map<string, number>();
    if (opt.maxTicketShrink < 1) {
      const byTicket = new Map<string, HTMLElement[]>();
      pending.forEach((node) => {
        const key = node.dataset.ticket;
        if (!key) return;
        byTicket.set(key, [...(byTicket.get(key) || []), node]);
      });
      src.querySelectorAll<HTMLElement>(':scope > [data-ticket]').forEach((article) => {
        const nodes = byTicket.get(article.dataset.ticket || '');
        const heading = article.firstElementChild as HTMLElement | null;
        if (!nodes || !heading) return;
        const gap = parseFloat(getComputedStyle(heading).marginTop) || 0;
        // замер повторяет размещение: текст масштабируется через font-size article,
        // картинки — через --squeeze на узлах (их max-width в CSS выражен через неё)
        const measureAt = (scale: number): number => {
          nodes.forEach((node) => {
            if (scale === 1) node.style.removeProperty('--squeeze');
            else node.style.setProperty('--squeeze', scale.toFixed(4));
          });
          article.style.fontSize = scale === 1 ? '' : `${scale}em`;
          return article.getBoundingClientRect().height + gap;
        };
        const natural = measureAt(1);
        if (natural <= boxHeight + EPS) return;
        // дожимаем только если даже при предельном кегле билет влезает в колонку:
        // тогда разрыва нет вовсе; иначе билет рвётся с полновесным хвостом
        if (natural * opt.maxTicketShrink > boxHeight - 1) {
          measureAt(1);
          return;
        }
        // подбираем масштаб так, чтобы билет занял ровно колонку: замер повторяет
        // размещение (текст через font-size article, картинки через --squeeze на узлах),
        // поэтому пара итераций сходится с учётом фиксированных отступов в мм
        let scale = Math.min(0.995, (boxHeight - 1) / natural);
        for (let i = 0; i < 3; i++) {
          const h = measureAt(scale);
          if (h <= boxHeight + EPS) break;
          scale = scale * ((boxHeight - 1) / h);
        }
        nodes.forEach((node) => node.style.setProperty('--squeeze', scale.toFixed(4)));
        squeezeScales.set(article.dataset.ticket || '', scale);
        article.style.fontSize = '';
      });
    }

    /**
     * Высота каждого билета «в свободном виде»: источник имеет ту же ширину,
     * что и колонка, поэтому замер точен. Билет, который целиком помещается
     * в пустую колонку, никогда не рвётся — полоса шпор режется целиком.
     */
    const ticketSizes = new Map<string, { height: number; gap: number }>();
    Array.from(src.children).forEach((child) => {
      const el = child as HTMLElement;
      const heading = el.firstElementChild as HTMLElement | null;
      if (el.dataset.ticket && heading) {
        const s = squeezeScales.get(el.dataset.ticket);
        ticketSizes.set(el.dataset.ticket, {
          height: el.getBoundingClientRect().height * (s ?? 1),
          gap: parseFloat(getComputedStyle(heading).marginTop) || 0,
        });
      }
    });

    /** Можно ли начинать этот билет в текущей — уже не пустой — колонке. */
    const canStartTicket = (head: HTMLElement): boolean => {
      const b = box!;
      const rect = b.getBoundingClientRect();
      let used = rect.top;
      Array.from(b.children).forEach((c) => {
        used = Math.max(used, c.getBoundingClientRect().bottom);
      });
      const free = rect.bottom - used;
      const size = head.dataset.ticket ? ticketSizes.get(head.dataset.ticket) : undefined;
      if (!size) return free / rect.height >= opt.minStartFraction;
      const needed = size.height + size.gap + 1;
      if (size.height + size.gap <= rect.height + EPS) return needed <= free;
      // билет выше целой колонки — всегда со свежей: начатый посреди колонки, он
      // оставит микро-«голову», порвётся ещё раз и расплещется на три куска.
      // Со свежей — ровно два куска и один разрыв; «хвост» при этом заведомо
      // не микроскопический (рвутся только билеты выше 1/(maxTicketShrink) полосы)
      return false;
    };

    const contMark = (ticket: string): HTMLElement => {
      let el = contMarks.get(ticket);
      if (!el) {
        el = document.createElement('div');
        el.className = 'flow-cont';
        el.dataset.ticket = ticket;
        el.setAttribute('data-keep-next', '');
        el.textContent = `№${ticket}`;
        contMarks.set(ticket, el);
      }
      return el;
    };

    /** Перед «хвостом» билета в следующей колонке ставим метку с его номером. */
    const pushBack = (nodes: HTMLElement[]) => {
      const lead = nodes[0];
      if (
        opt.continuationMarks &&
        lead.dataset.ticket &&
        !lead.hasAttribute('data-flow-start') &&
        !lead.classList.contains('flow-cont')
      ) {
        // если метка этого же билета ещё не размещена и уже стоит в очереди — не дублируем
        const pendingLead = pending[0];
        const alreadyPending =
          pendingLead && pendingLead.classList.contains('flow-cont') && pendingLead.dataset.ticket === lead.dataset.ticket;
        if (!alreadyPending) nodes.unshift(contMark(lead.dataset.ticket));
      }
      pending.unshift(...nodes);
    };

    const dropMark = (el: HTMLElement) => {
      if (el.dataset.mark && marks[el.dataset.mark] === page) delete marks[el.dataset.mark];
    };

    const accept = (node: HTMLElement, closeAfter = false): PlaceResult => {
      fitWidth(node, box!);
      // метка-продолжение размещена: снимаем её с кэша, чтобы при следующем
      // разрыве билета создалась НОВАЯ метка, а не переезд этой же (иначе
      // appendChild перетащит её из предыдущей колонки, и там она пропадёт)
      if (node.classList.contains('flow-cont')) contMarks.delete(node.dataset.ticket!);
      lastPlaced = node;
      if (closeAfter) box = null;
      return 'ok';
    };

    /** Узел не помещается — целиком переносим в следующую колонку. */
    const moveOut = (node: HTMLElement): PlaceResult => {
      box!.removeChild(node);
      dropMark(node);
      const back: HTMLElement[] = [node];
      // под заголовком ничего не осталось — уносим и заголовки
      while (glue && lastPlaced && isKeepNext(lastPlaced) && box!.children.length > 1) {
        back.unshift(lastPlaced);
        dropMark(lastPlaced);
        box!.removeChild(lastPlaced);
        lastPlaced = box!.lastElementChild as HTMLElement | null;
      }
      box = null;
      pushBack(back);
      return 'moved';
    };

    /** Заголовки (h1–h6) и узлы с data-keep-next не бросаем внизу колонки без следующего блока. */
    const isKeepNext = (el: HTMLElement): boolean => el.hasAttribute('data-keep-next') || /^h[1-6]$/i.test(el.tagName);

    /** В колонке осталась «голова» узла, остальное уходит дальше. */
    const finishSplit = (remainder: HTMLElement): PlaceResult => {
      box = null;
      pushBack([remainder]);
      return 'split';
    };

    const keepOverflowing = (node: HTMLElement, what: string): PlaceResult => {
      note(page, `${what} выше целой колонки — низ будет обрезан: «${label(node)}»`);
      return accept(node, true);
    };

    /** Рвёт абзац по строкам, если это разрешено правилами. Возвращает true, если разорвали. */
    const splitByLines = (el: HTMLElement, limit: number, minHead: number, minTail: number): boolean => {
      const info = analyzeLines(el, limit);
      if (info.line === null || info.fit < minHead || info.total - info.fit < minTail) return false;
      const pos = splitPos(info.line);
      if (!pos) return false;
      const head = splitAt(el, pos);
      if (!head) return false;
      if (head.getBoundingClientRect().bottom > limit + EPS) {
        unsplit(head, el);
        return false;
      }
      return true;
    };

    const placeText = (node: HTMLElement, limit: number, solo: boolean): PlaceResult => {
      const minHead = glue ? Math.max(2, opt.minGlueLines) : 2;
      if (splitByLines(node, limit, minHead, opt.minTailLines)) return finishSplit(node);
      if (!solo) return moveOut(node);
      // абзац в одиночку не помещается в целую колонку
      if (splitByLines(node, limit, 1, 1)) return finishSplit(node);
      return keepOverflowing(node, 'абзац');
    };

    const listItems = (list: HTMLElement): HTMLElement[] =>
      Array.from(list.children).filter((c) => c.tagName === 'LI') as HTMLElement[];

    const placeList = (node: HTMLElement, limit: number, solo: boolean): PlaceResult => {
      if (listItems(node).every((li) => bottom(li) <= limit + EPS)) return accept(node);
      if (solo) {
        // первый пункт сам выше целой колонки — рвём его по строкам
        const first = listItems(node)[0];
        if (first && bottom(first) > limit + EPS && !splitByLines(first, limit, 1, 1)) {
          return keepOverflowing(node, 'пункт списка');
        }
      }
      let items = listItems(node);
      let k = items.findIndex((li) => bottom(li) > limit + EPS);
      if (k <= 0) return moveOut(node);
      // следующий пункт пробуем порвать по строкам, чтобы не оставлять дыру.
      // ВАЖНО: splitByLines мутирует дерево — items[k] становится «хвостом», а
      // «голова» — новый элемент; поэтому в голову списка берём ПЕРВЫЕ k детей
      // узла (они и есть li1…li(k-1) + голова разорванного пункта), а не устаревшие ссылки
      if (k < items.length && !isSolid(items[k])) {
        if (splitByLines(items[k], limit, 2, opt.minTailLines)) k++;
      }
      const head = node.cloneNode(false) as HTMLElement;
      head.removeAttribute('id');
      const moved = Array.from(node.children).slice(0, k).filter((c) => c.tagName === 'LI');
      for (const li of moved) head.appendChild(li);
      if (node.tagName === 'OL') {
        const base = parseInt(node.getAttribute('start') || '1', 10);
        node.setAttribute('start', String(base + moved.length));
      }
      node.parentNode!.insertBefore(head, node);
      return finishSplit(node);
    };

    const placeTable = (node: HTMLElement, limit: number, solo: boolean): PlaceResult => {
      const headRows = Array.from(node.querySelectorAll<HTMLElement>(':scope > thead > tr'));
      const bodyRows = Array.from(
        node.querySelectorAll<HTMLElement>(':scope > tbody > tr, :scope > tr')
      ).filter((row) => headRows.indexOf(row) < 0);
      const k = bodyRows.findIndex((row) => bottom(row) > limit + EPS);
      if (k < 0) return accept(node);
      if (k <= 0) {
        if (!solo) return moveOut(node);
        if (shrinkToFit(node, limit)) return accept(node);
        return keepOverflowing(node, 'строка таблицы');
      }
      fixColumnWidths(node);
      // «голова»: та же таблица с шапкой и первыми k строками тела
      const head = node.cloneNode(false) as HTMLElement;
      head.removeAttribute('id');
      let taken = 0;
      for (const section of Array.from(node.children) as HTMLElement[]) {
        if (tagOf(section) === 'tbody') {
          const part = section.cloneNode(false) as HTMLElement;
          while (taken < k && section.firstElementChild) {
            part.appendChild(section.firstElementChild);
            taken++;
          }
          if (part.children.length > 0) head.appendChild(part);
        } else {
          head.appendChild(section.cloneNode(true));
        }
      }
      node.parentNode!.insertBefore(head, node);
      return finishSplit(node);
    };

    const placeContainer = (node: HTMLElement, limit: number, solo: boolean): PlaceResult => {
      const kids = Array.from(node.children) as HTMLElement[];
      const k = kids.findIndex((c) => bottom(c) > limit + EPS);
      if (k < 0) return accept(node);
      if (k === 0) {
        if (!solo) return moveOut(node);
        // первый ребёнок сам не помещается в целую колонку — расклеиваем контейнер на части
        node.remove();
        pending.unshift(...kids);
        return 'unrolled';
      }
      // следующий ребёнок пробуем порвать по строкам: его «голова» встанет перед ним
      let take = k;
      if (k < kids.length && kindOf(kids[k]) === 'text' && splitByLines(kids[k], limit, 2, opt.minTailLines)) {
        take = k + 1;
      }
      const head = node.cloneNode(false) as HTMLElement;
      head.removeAttribute('id');
      for (let i = 0; i < take; i++) head.appendChild(node.firstElementChild!);
      node.parentNode!.insertBefore(head, node);
      return finishSplit(node);
    };

    const placeAtomic = (node: HTMLElement, limit: number, solo: boolean): PlaceResult => {
      if (!solo) return moveOut(node);
      if (shrinkToFit(node, limit)) return accept(node);
      return keepOverflowing(node, 'блок');
    };

    const place = (node: HTMLElement, solo: boolean): PlaceResult => {
      const b = box!;
      b.appendChild(node);
      if (node.dataset.mark) marks[node.dataset.mark] = page;
      const limit = b.getBoundingClientRect().bottom;
      if (bottom(node) <= limit + EPS) return accept(node);
      switch (kindOf(node)) {
        case 'text':
          return placeText(node, limit, solo);
        case 'list':
          return placeList(node, limit, solo);
        case 'table':
          return placeTable(node, limit, solo);
        case 'container':
          return placeContainer(node, limit, solo);
        default:
          return placeAtomic(node, limit, solo);
      }
    };

    // -----------------------------------------------------------------------
    // ОСНОВНОЙ ЦИКЛ
    // -----------------------------------------------------------------------

    let guard = 0;
    while (pending.length > 0) {
      if (++guard > 200000) {
        note(page, 'раскладка не сошлась — прервано');
        break;
      }
      if (!box) openBox();
      const lead = pending[0];
      // билет, целиком помещающийся в колонку, не начинаем, если здесь он не уместится целиком
      if (lead.hasAttribute('data-flow-start') && box!.children.length > 0 && !canStartTicket(lead)) {
        box = null;
        continue;
      }
      const node = pending.shift()!;
      const solo = box!.children.length === 0;
      if (node.tagName === 'HR' && solo) continue;

      glue = !!lastPlaced && isKeepNext(lastPlaced);
      place(node, solo);
    }
  }

  // -------------------------------------------------------------------------
  // ФИНАЛЬНАЯ ПРОВЕРКА ШИРИНЫ
  // -------------------------------------------------------------------------

  pagesRoot.querySelectorAll<HTMLElement>('[data-flow]').forEach((flow) => {
    Array.from(flow.children).forEach((child) => fitWidth(child as HTMLElement, flow));
  });

  return { pages: pagesRoot.querySelectorAll(':scope > .page').length, marks, warnings };
}

/** Заполняет номера страниц и убирает служебные узлы перед печатью. */
export function finalizePdfPages(): void {
  const pages = Array.from(document.querySelectorAll<HTMLElement>('#pages > .page'));
  pages.forEach((pageEl, i) => {
    pageEl.querySelectorAll('.page-num').forEach((n) => {
      n.textContent = String(i + 1);
    });
    pageEl.querySelectorAll('.page-total').forEach((n) => {
      n.textContent = String(pages.length);
    });
  });
  document.querySelectorAll('.flow-src, body > template').forEach((n) => n.remove());
}

/** Список формул, которые MathJax не смог набрать (для предупреждения админу). */
export function collectMathErrors(): string[] {
  const out: string[] = [];
  document.querySelectorAll<HTMLElement>('#pages mjx-container[data-mjx-error], #pages [data-mml-node="merror"]').forEach(
    (el) => {
      const container = el.closest<HTMLElement>('mjx-container') || el;
      const ticket = el.closest<HTMLElement>('[data-ticket]');
      const tex = container.querySelector('[data-mml-node="math"]')?.getAttribute('data-latex') || labelOf(el);
      out.push(
        `${ticket ? `билет №${ticket.dataset.ticket}: ` : ''}«${tex.slice(0, 90)}» — ${el.getAttribute('data-mjx-error') || 'синтаксическая ошибка'}`
      );
    }
  );
  return out;
}

function labelOf(el: Element): string {
  return (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90);
}

/**
 * Выключная формула, которая в markdown стояла внутри строки текста
 * (`Частота повторения: $$f = 1/T$$`), становится отдельным блоком:
 * абзац вокруг неё режется на «до» и «после».
 */
export function promoteInlineDisplayMath(): void {
  const hasContent = (frag: Node): boolean =>
    !!(frag.textContent || '').trim() || !!(frag as ParentNode).querySelector?.('img, svg, mjx-container');

  document.querySelectorAll<HTMLElement>('.math-display-inline').forEach((el) => {
    const host = el.closest('p, li, dd, dt, h1, h2, h3, h4, h5, h6');
    const block = document.createElement('div');
    block.className = 'math-display';
    el.replaceWith(block);
    block.appendChild(el);
    el.classList.remove('math-display-inline');
    if (!host) return;

    const start = document.createRange();
    start.setStartBefore(host.firstChild!);
    start.setEndBefore(block);
    const headFragment = start.extractContents();

    const end = document.createRange();
    end.setStartAfter(block);
    end.setEndAfter(host.lastChild!);
    const tailFragment = end.extractContents();

    if (hasContent(tailFragment)) {
      const tail = host.cloneNode(false) as HTMLElement;
      tail.removeAttribute('id');
      tail.appendChild(tailFragment);
      host.after(tail);
    }
    if (hasContent(headFragment)) {
      const head = host.cloneNode(false) as HTMLElement;
      head.removeAttribute('id');
      head.appendChild(headFragment);
      host.before(head);
    }
  });
}

/**
 * Конспект: оглавление. Ставит номера страниц билета и рисует отточия
 * от конца последней строки вопроса до номера (позиции измеряются по факту).
 */
export function fillConspectToc(marks: Record<string, number>): void {
  document.querySelectorAll<HTMLElement>('.toc-item').forEach((li) => {
    const page = li.dataset.mark ? marks[li.dataset.mark] : undefined;
    const text = li.querySelector<HTMLElement>('.toc-text');
    const pageNum = li.querySelector<HTMLElement>('.toc-page');
    if (!text || !pageNum) return;
    if (page) pageNum.textContent = String(page);

    const range = document.createRange();
    range.selectNodeContents(text);
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0.3);
    const last = rects[rects.length - 1];
    if (!last) return;

    const liRect = li.getBoundingClientRect();
    const em = parseFloat(getComputedStyle(li).fontSize);
    pageNum.style.top = `${(last.top - liRect.top).toFixed(1)}px`;

    const gap = 0.6 * em;
    const width = pageNum.getBoundingClientRect().left - gap - (last.right + gap);
    if (width < em) return;
    const leader = document.createElement('span');
    leader.className = 'toc-leader';
    leader.style.left = `${(last.right - liRect.left + gap).toFixed(1)}px`;
    leader.style.width = `${width.toFixed(1)}px`;
    leader.style.top = `${(last.bottom - liRect.top - 0.3 * em).toFixed(1)}px`;
    li.appendChild(leader);
  });
}

/** Конспект: в колонтитуле каждой страницы — какие билеты на ней лежат. */
export function fillConspectHeaders(): void {
  document.querySelectorAll<HTMLElement>('#pages > .page').forEach((pageEl) => {
    const head = pageEl.querySelector<HTMLElement>('.head-tickets');
    if (!head) return;
    const nums = new Set<string>();
    pageEl.querySelectorAll<HTMLElement>('[data-ticket]').forEach((el) => {
      if (el.dataset.ticket) nums.add(el.dataset.ticket);
    });
    const list = Array.from(nums)
      .map(Number)
      .filter((n) => !Number.isNaN(n))
      .sort((a, b) => a - b);
    if (list.length === 0) return;
    const first = list[0];
    const lastItem = list[list.length - 1];
    const continuous = list.every((n, i) => i === 0 || n === list[i - 1] + 1);
    head.textContent =
      list.length === 1
        ? `Билет №${first}`
        : continuous
          ? `Билеты №${first}–${lastItem}`
          : `Билеты №${list.join(', ')}`;
  });
}
