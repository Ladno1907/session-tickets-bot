import { readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { documentBuilderService } from '../services/DocumentBuilderService.js';

async function main(): Promise<void> {
  const subjectId = process.argv[2] ? Number(process.argv[2]) : 991;
  const draftsDir = join(process.cwd(), 'data', 'compiled', String(subjectId), 'drafts');

  if (!existsSync(draftsDir)) {
    console.error(`❌ Папка ${draftsDir} не найдена. Сначала прогоните convert:preview.`);
    process.exit(1);
  }

  const files = (await readdir(draftsDir))
    .filter((f) => /^ticket_\d+\.md$/i.test(f))
    .sort((a, b) => a.localeCompare(b, 'ru', { numeric: true }));

  if (files.length === 0) {
    console.error(`❌ В папке ${draftsDir} нет ни одного файла ticket_*.md`);
    process.exit(1);
  }

  const tickets: {
    ticketNumber: number;
    question: string;
    authorName?: string;
    editorName?: string;
  }[] = [];

  for (const file of files) {
    const num = Number(file.match(/(\d+)/)![1]);
    const raw = await readFile(join(draftsDir, file), 'utf-8');
    const firstLine = raw.split('\n')[0] || '';
    const rawTitle = firstLine.replace(/^#\s*Билет\s*№?\d+\.\s*/i, '').trim();

    let question = rawTitle || `Вопрос ${num}`;
    let authorName: string | undefined;
    let editorName: string | undefined;

    const csvMatch = rawTitle.match(
      /^\d+,(.+?),([А-ЯЁа-яё]+\s+[А-ЯЁа-яё]+)(?:,([А-ЯЁа-яё]+\s+[А-ЯЁа-яё]+))?$/
    );
    if (csvMatch) {
      question = csvMatch[1].trim();
      authorName = csvMatch[2].trim();
      editorName = csvMatch[3]?.trim() || undefined;
    }

    tickets.push({ ticketNumber: num, question, authorName, editorName });
  }

  console.log(`🚀 Сборка конспекта и шпор из ${tickets.length} билетов (папка ${subjectId})...`);

  const out = await documentBuilderService.buildAllSubjectOutputs({
    subjectId,
    subjectName: subjectId === 991 ? 'Тестовый конспект (DOCX)' : 'Тестовый конспект (PDF)',
    tickets,
  });

  console.log(`\n✅ Готово! Собрано полных билетов: ${out.includedCount}, коротких: ${out.includedShortCount}`);
  console.log(`📄 Конспект (полный):    ${out.conspectFullPdf}`);
  if (out.conspectCompactPdf) console.log(`📄 Конспект (компакт):   ${out.conspectCompactPdf}`);
  console.log(`📄 Шпоры (полные):       ${out.shporyFullPdf}`);
  if (out.shporyShortPdf) console.log(`📄 Шпоры (короткие):     ${out.shporyShortPdf}`);
}

main().catch((err) => {
  console.error('❌ Ошибка сборки:', err);
  process.exit(1);
});


