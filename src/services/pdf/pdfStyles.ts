/**
 * Стили PDF-документов. Общая часть — «страница фиксированного размера + потоки
 * внутри» (см. pdfLayout.ts), дальше — своя типографика конспекта и шпаргалок.
 *
 * Плейсхолдеры `{{FONT}}` заменяются на CSS-стек шрифтов при сборке.
 */

export const BASE_PDF_CSS = `
@page { size: A4; margin: 0; }
html, body { margin: 0; padding: 0; background: #fff; }
* { box-sizing: border-box; }
body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }

/* Страница — коробка ровно формата A4. Печатаем как есть, без браузерной фрагментации. */
.page {
  position: relative;
  display: flex;
  flex-direction: column;
  width: 210mm;
  height: 296.9mm;
  overflow: hidden;
  background: #fff;
}
.page + .page { break-before: page; }

/* Поток — колонка фиксированной высоты, которую заполняет движок раскладки. */
.flow {
  flex: 1 1 0;
  min-height: 0;
  overflow: hidden;
  position: relative;
}
.flow > :first-child { margin-top: 0 !important; }
/* --squeeze < 1 раскладчик ставит билету, который нужно уместить на одной полосе (см. pdfLayout.ts). */
.flow > * { font-size: calc(1em * var(--squeeze, 1)); }

/* Источник потока: та же колонка, но за пределами листа — из неё движок берёт блоки. */
.flow-src {
  flex: none;
  height: auto;
  overflow: visible;
  position: absolute;
  left: -300cm;
  top: 0;
}

/* «Голова» разорванного абзаца: её последняя строка — не конец абзаца, поэтому тоже растягиваем. */
.flow-split-head { text-align-last: justify; }

/* Метка-продолжение билета в следующей колонке. */
.flow-cont {
  display: inline-block;
  font-size: 0.88em;
  font-weight: bold;
  line-height: 1.3;
  color: #fff;
  background: #000;
  padding: 0 0.9mm;
  border-radius: 0.5mm;
  margin: 1.6mm 0 0.6mm;
}

a { color: inherit; text-decoration: none; }

/* Формулы MathJax (SVG). Ничего не искажаем: скобки, нормы и пределы рисует сам MathJax. */
mjx-container { max-width: 100%; }
body mjx-container[display="true"] {
  margin: 0.45em 0 0.5em;
  padding: 0.05em 0;
}
mjx-container[data-mjx-error] { color: #b00020; }
`;

export const CONSPECT_PDF_CSS = `
.doc-conspect { font-family: {{FONT}}; color: #111; }
.doc-conspect .page { padding: 21mm 18mm 20mm 24mm; }
.doc-conspect .flow, .doc-conspect .flow-src {
  width: 168mm;
  font-size: 12pt;
  line-height: 1.4;
}

.doc-conspect .page-head {
  position: absolute;
  top: 9mm;
  left: 24mm;
  right: 18mm;
  display: flex;
  justify-content: space-between;
  gap: 8mm;
  font-size: 9pt;
  color: #777;
  padding-bottom: 1.5mm;
  border-bottom: 0.4pt solid #cfcfcf;
}
.doc-conspect .page-foot {
  position: absolute;
  bottom: 8mm;
  left: 0;
  right: 0;
  text-align: center;
  font-size: 9.5pt;
  color: #555;
}

/* --- титул ------------------------------------------------------------- */
.page-title { padding-top: 40mm; }
.title-kicker {
  text-align: center;
  font-size: 11pt;
  letter-spacing: 0.22em;
  text-transform: uppercase;
  color: #666;
  margin-bottom: 7mm;
}
.title-subject {
  text-align: center;
  font-size: 24pt;
  font-weight: bold;
  line-height: 1.2;
  margin: 0 0 6mm;
}
.title-meta { text-align: center; font-size: 12pt; color: #333; margin-bottom: 14mm; }
.title-details {
  font-size: 11pt;
  line-height: 1.45;
  margin: 0 auto 16mm;
  max-width: 150mm;
}
.title-details div { margin-bottom: 1.2mm; }

/* --- оглавление -------------------------------------------------------- */
.toc-title {
  font-size: 15pt;
  font-weight: bold;
  margin: 0 0 4mm;
  padding-bottom: 1.8mm;
  border-bottom: 1pt solid #111;
}
.toc-list { list-style: none; margin: 0; padding: 0; }
.toc-item {
  position: relative;
  padding-right: 4.4em;
  margin: 0 0 2.1mm;
  font-size: 11.5pt;
  line-height: 1.3;
}
.toc-num { display: inline-block; min-width: 2.3em; font-weight: bold; }
.toc-page { position: absolute; right: 0; top: 0; font-weight: bold; }
.toc-leader { position: absolute; height: 0; border-bottom: 0.9px dotted #999; }

/* --- билет ------------------------------------------------------------- */
.ticket-heading {
  font-size: 14.5pt;
  font-weight: bold;
  line-height: 1.25;
  text-align: left;
  hyphens: manual;
  margin: 8mm 0 3mm;
  padding-bottom: 1.8mm;
  border-bottom: 1pt solid #111;
}
.ticket-attribution { font-size: 9.5pt; color: #666; margin: -1mm 0 3.4mm; }

h2, h3, h4, h5, h6 {
  font-weight: bold;
  text-align: left;
  hyphens: manual;
  line-height: 1.25;
  margin: 4.6mm 0 1.8mm;
}
h2 { font-size: 13.5pt; }
h3 { font-size: 13pt; }
h4 { font-size: 12.5pt; }
h5, h6 { font-size: 12pt; }

p { margin: 0 0 2.5mm; text-align: justify; hyphens: auto; }
ul, ol { margin: 0 0 2.6mm; padding-left: 6.5mm; }
li { margin: 0 0 1mm; text-align: justify; hyphens: auto; }
li > ul, li > ol { margin: 1mm 0 0.6mm; }
li::marker { color: #222; }

blockquote {
  margin: 2.4mm 0 3mm;
  padding: 0.6mm 5mm;
  border-left: 2pt solid #999;
  color: #222;
}
hr { border: 0; border-top: 0.5pt solid #bbb; margin: 3mm 0; }

table {
  width: 100%;
  border-collapse: collapse;
  margin: 2mm 0 4.2mm;
  font-size: 10.5pt;
  line-height: 1.32;
}
th, td {
  border: 0.5pt solid #333;
  padding: 1.3mm 2mm;
  vertical-align: middle;
  text-align: left;
  hyphens: auto;
}
th { background: #f1f1f1; font-weight: bold; }

img {
  display: block;
  max-width: 100%;
  max-height: 105mm;
  height: auto;
  margin: 2.4mm auto;
}
p > img:only-child { margin-top: 1.2mm; margin-bottom: 1.2mm; }
.caption {
  text-align: center;
  font-style: italic;
  font-size: 10.5pt;
  color: #222;
  hyphens: manual;
  margin: -0.8mm 0 4.2mm;
}
`;

export const SHPORY_PDF_CSS = `
.doc-shpory { font-family: {{FONT}}; color: #000; }
.doc-shpory .page { padding: 5mm 5mm 7.5mm; }
.doc-shpory .flow, .doc-shpory .flow-src {
  width: 66.6667mm;
  padding: 0 2.4mm;
  font-size: 6.8pt;
  line-height: 1.12;
}
/* выносные формулы в шпорах прижимаем: у строк с формулами высота и так больше текстовой */
.doc-shpory mjx-container[display="true"] { margin: 0.2em 0 0.26em; }

.sheet-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 4mm;
  font-size: 7.6pt;
  font-weight: bold;
  line-height: 1.2;
  border-bottom: 0.6pt solid #000;
  padding: 0 0.6mm 1mm;
}
.sheet-head .sheet-sub { font-weight: normal; font-size: 6.6pt; color: #333; white-space: nowrap; }
.sheet-cols { flex: 1 1 0; min-height: 0; display: flex; }
.col { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; }

/* Линии реза: рисуются всегда, независимо от того, заполнены колонки или нет. */
.cut {
  position: absolute;
  top: 11.2mm;
  bottom: 8.4mm;
  width: 0;
  border-left: 0.35pt solid #000;
}
.cut-1 { left: calc(5mm + 66.6667mm); }
.cut-2 { left: calc(5mm + 133.3334mm); }

.sheet-foot {
  position: absolute;
  bottom: 2.7mm;
  left: 0;
  right: 0;
  text-align: center;
  font-size: 6pt;
  color: #333;
}

/* --- список вопросов --------------------------------------------------- */
.toc-title {
  font-size: 7.6pt;
  font-weight: bold;
  line-height: 1.2;
  margin: 1.4mm 0 1mm;
  padding-bottom: 0.8mm;
  border-bottom: 0.5pt solid #000;
}
.toc-list { list-style: none; margin: 0 0 1.6mm; padding: 0; font-size: 6.3pt; line-height: 1.2; }
.toc-item { margin: 0 0 0.5mm; text-align: left; hyphens: auto; }
.toc-num { display: inline-block; min-width: 4.3mm; font-weight: bold; }

/* --- шапка билета ------------------------------------------------------ */
.ticket-heading {
  font-size: calc(1.088em * var(--squeeze, 1));
  font-weight: bold;
  line-height: 1.2;
  margin: 2.1mm 0 1mm;
  padding-bottom: 0.8mm;
  border-bottom: 0.5pt solid #000;
}
.ticket-no {
  display: inline-block;
  background: #000;
  color: #fff;
  padding: 0 1.1mm;
  margin-right: 1.5mm;
  border-radius: 0.5mm;
}

h2, h3, h4, h5, h6 {
  font-size: calc(1.044em * var(--squeeze, 1));
  font-weight: bold;
  line-height: 1.2;
  margin: 1.2mm 0 0.4mm;
}

p { margin: 0 0 0.7mm; text-align: justify; hyphens: auto; }
ul, ol { margin: 0 0 0.9mm; padding-left: 3.7mm; }
li { margin: 0 0 0.3mm; text-align: justify; hyphens: auto; }
li > ul, li > ol { margin: 0.4mm 0 0.25mm; }

blockquote {
  margin: 1.1mm 0;
  padding: 0.4mm 2mm;
  border-left: 1pt solid #000;
}
hr { border: 0; border-top: 0.4pt solid #777; margin: 1.2mm 0; }

table {
  width: 100%;
  border-collapse: collapse;
  margin: 1mm 0 1.3mm;
  font-size: calc(0.91em * var(--squeeze, 1));
  line-height: 1.16;
}
th, td {
  border: 0.4pt solid #000;
  padding: 0.4mm 0.8mm;
  vertical-align: middle;
  text-align: left;
  hyphens: auto;
}
th { font-weight: bold; }
/* в таблицах текст мельче — формулы слегка увеличиваем, чтобы дроби остались читаемыми */
.doc-shpory table mjx-container { font-size: 112%; }
/* картинки дожатого билета (--squeeze) ужимаются вместе с текстом: без этого
   билет с крупными графиками не влезает в полосу даже при мелком кегле */
.doc-shpory .flow > * img {
  width: auto;
  max-width: calc(100% * var(--squeeze, 1));
}

img {
  display: block;
  max-width: 100%;
  max-height: 92mm;
  height: auto;
  margin: 1mm auto;
}
p > img:only-child { margin-top: 0.8mm; margin-bottom: 0.8mm; }
.caption {
  text-align: center;
  font-style: italic;
  font-size: calc(0.9em * var(--squeeze, 1));
  hyphens: manual;
  margin: -0.5mm 0 1.3mm;
}
`;
