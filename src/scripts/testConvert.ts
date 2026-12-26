import { existsSync } from 'node:fs';
import { extname, basename } from 'node:path';
import { documentConverterService } from '../services/DocumentConverterService.js';

async function main(): Promise<void> {
  const [filePath, rawNum, rawQuestion, rawSubjectId] = process.argv.slice(2);

  if (!filePath) {
    console.error('❌ Укажите путь к файлу для конвертации.');
    console.error('Пример: npm run test:convert -- "data/tickets/Билет_1.docx" 1 "Текст вопроса" [subjectId]');
    process.exit(1);
  }

  if (!existsSync(filePath)) {
    console.error(`❌ Файл не найден: ${filePath}`);
    process.exit(1);
  }

  const ext = extname(filePath).toLowerCase();
  const ticketNumber = rawNum ? Number(rawNum) : Number(filePath.match(/(\d+)/)?.[1] || 1);
  const subjectId = rawSubjectId ? Number(rawSubjectId) : 999;
  const question =
    rawQuestion?.trim() ||
    basename(filePath, extname(filePath)).replace(/^[\d._-\s]+/, '').trim() ||
    `Тестовый вопрос №${ticketNumber}`;

  console.log(`⏳ Конвертация: ${filePath}`);
  console.log(`   Предмет ID: ${subjectId} | Билет №${ticketNumber} | Вопрос: "${question}"`);

  const outPath = await documentConverterService.convertToDraftMarkdown({
    subjectId,
    ticketNumber,
    question,
    sourceFilePath: filePath,
    sourceExtension: ext,
  });

  console.log(`✅ Готово! Результат сохранён: ${outPath}`);
}

main().catch((err) => {
  console.error('❌ Ошибка конвертации:', err);
  process.exit(1);
});

