import { readdir, copyFile, mkdir, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname, basename } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { documentConverterService } from '../services/DocumentConverterService.js';
import { compilationStorage } from '../storage/CompilationStorage.js';

const execFileAsync = promisify(execFile);

async function findLibreOfficeBinary(): Promise<string> {
  const candidates =
    process.platform === 'win32'
      ? [
          'soffice',
          'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
          'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
        ]
      : ['soffice', 'libreoffice'];

  for (const cmd of candidates) {
    try {
      await execFileAsync(cmd, ['--version']);
      return cmd;
    } catch {}
  }

  throw new Error('Для конвертации .docx в эталонный PDF требуется установленный LibreOffice (soffice).');
}

async function convertSourceToPdf(
  sofficeCmd: string,
  sourcePath: string,
  ext: string,
  outPdfPath: string
): Promise<void> {
  if (ext === '.pdf') {
    await copyFile(sourcePath, outPdfPath);
    return;
  }

  const outDir = join(outPdfPath, '..');
  await execFileAsync(sofficeCmd, [
    '--headless',
    '--convert-to',
    'pdf',
    '--outdir',
    outDir,
    sourcePath,
  ]);

  const generatedName = `${basename(sourcePath, extname(sourcePath))}.pdf`;
  const generatedPath = join(outDir, generatedName);

  if (existsSync(generatedPath) && generatedPath !== outPdfPath) {
    await rename(generatedPath, outPdfPath);
  }
}

async function main(): Promise<void> {
  const rawFilter = (process.argv[2] || '').toLowerCase().replace(/^\./, '');

  if (rawFilter !== 'docx' && rawFilter !== 'pdf') {
    console.error('❌ Укажите формат для конвертации: docx или pdf');
    console.error('   Примеры:');
    console.error('   npm run convert:preview -- docx');
    console.error('   npm run convert:preview -- pdf');
    process.exit(1);
  }

  const targetExt = `.${rawFilter}`;
  const subjectId = rawFilter === 'docx' ? 991 : 992;
  const ticketsDir = join(process.cwd(), 'data', 'tickets');

  if (!existsSync(ticketsDir)) {
    console.error('❌ Папка data/tickets не найдена.');
    process.exit(1);
  }

  const entries = await readdir(ticketsDir, { withFileTypes: true });
  const files = entries
    .filter((e) => e.isFile() && extname(e.name).toLowerCase() === targetExt)
    .sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true }));

  if (files.length === 0) {
    console.log(`⚠️ В папке data/tickets не найдено файлов с расширением ${targetExt}.`);
    return;
  }

  const sofficeCmd = targetExt === '.docx' ? await findLibreOfficeBinary() : 'soffice';

  await compilationStorage.ensureSubjectDirs(subjectId);
  const subjectDir = join(process.cwd(), 'data', 'compiled', String(subjectId));
  const sourcePdfDir = join(subjectDir, 'source_pdf');
  await mkdir(sourcePdfDir, { recursive: true });

  console.log(`🚀 Этап [${rawFilter.toUpperCase()}]: найдено файлов — ${files.length}`);
  console.log(`📂 Папка результатов: data/compiled/${subjectId}/\n`);

  const usedNumbers = new Set<number>();
  let fallbackCounter = 1;

  for (const entry of files) {
    const filePath = join(ticketsDir, entry.name);

    const numMatch = entry.name.match(/(\d+)/);
    let ticketNumber = numMatch ? Number(numMatch[1]) : fallbackCounter;
    while (usedNumbers.has(ticketNumber)) {
      ticketNumber = ++fallbackCounter;
    }
    usedNumbers.add(ticketNumber);

    const cleanQuestion =
      basename(entry.name, targetExt).replace(/^[\d._-\s]+/, '').trim() || basename(entry.name, targetExt);

    try {
      console.log(`⏳ [${ticketNumber}] ${entry.name}...`);

      const mdPath = await documentConverterService.convertToDraftMarkdown({
        subjectId,
        ticketNumber,
        question: cleanQuestion,
        sourceFilePath: filePath,
        sourceExtension: targetExt,
      });

      const pdfOutPath = join(sourcePdfDir, `ticket_${ticketNumber}.pdf`);
      await convertSourceToPdf(sofficeCmd, filePath, targetExt, pdfOutPath);

      console.log(`   ✅ MD:       ${mdPath}`);
      console.log(`   📄 Исх. PDF: ${pdfOutPath}\n`);
    } catch (err) {
      console.error(`   ❌ Ошибка на ${entry.name}:`, err);
    }
  }

  console.log(`🎉 Готово! Сравнивайте data/compiled/${subjectId}/source_pdf/ и drafts/.`);
}

main().catch((err) => {
  console.error('Критическая ошибка скрипта:', err);
  process.exit(1);
});

