import { mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { ZipArchive } from 'archiver';
import AdmZip from 'adm-zip';
import { compiledTicketRepository } from '../database/repositories/CompiledTicketRepo.js';

export type CompiledTicketReviewStatus = 'draft' | 'approved';

export interface CompiledTicketManifestItem {
  ticketId: number;
  ticketNumber: number;
  question: string;
  /** Исходное расширение оригинала ('.docx', '.pdf', '.doc', '.odt'). */
  sourceExtension: string;
  /** Версия файла из таблицы `tickets`, по которой был собран черновик. */
  sourceFileVersion: number;
  /** Версия черновика `.md` (растёт при переконвертации или импорте правки). */
  draftVersion: number;
  /** Наличие сокращённой версии `ticket_<N>_short.md` на диске. */
  hasShortVersion: boolean;
  /** Статус проверки админом: 'draft' (на проверке) или 'approved' (готов к сборке). */
  reviewStatus: CompiledTicketReviewStatus;
  /** Дата/время последней конвертации из оригинала (ISO). */
  convertedAt: string;
  /** Дата/время последнего обновления `.md` админом (ISO). */
  editedAt?: string;
}

export interface SubjectCompilationManifest {
  subjectId: number;
  subjectName: string;
  updatedAt: string;
  tickets: Record<number, CompiledTicketManifestItem>;
}

export interface ParsedQuestionItem {
  ticketNumber: number;
  question: string;
  studentName?: string;
  editorName?: string;
}

export interface ImportedZipResult {
  updatedFull: number[];
  updatedShort: number[];
  imagesAdded: number;
  hasQuestionsFile: boolean;
}

/**
 * Изолированное файловое хранилище для подготовки итогового конспекта и шпаргалок
 * (`data/compiled/<subjectId>/`). Не затрагивает оригиналы студентов (`data/tickets/`).
 */
export class CompilationStorage {
  private readonly rootDir = join(process.cwd(), 'data', 'compiled');

  public getSubjectDirs(subjectId: number): {
    baseDir: string;
    draftsDir: string;
    imagesDir: string;
    outputDir: string;
    questionsPath: string;
  } {
    const baseDir = join(this.rootDir, String(subjectId));
    const draftsDir = join(baseDir, 'drafts');
    return {
      baseDir,
      draftsDir,
      imagesDir: join(draftsDir, 'images'),
      outputDir: join(baseDir, 'output'),
      questionsPath: join(draftsDir, 'questions.md'),
    };
  }

  public getDraftMarkdownPath(subjectId: number, ticketNumber: number): string {
    return join(this.getSubjectDirs(subjectId).draftsDir, `ticket_${ticketNumber}.md`);
  }

  public getShortMarkdownPath(subjectId: number, ticketNumber: number): string {
    return join(this.getSubjectDirs(subjectId).draftsDir, `ticket_${ticketNumber}_short.md`);
  }

  public getOutputPaths(subjectId: number): {
    conspectFullPdf: string;
    conspectCompactPdf: string;
    shporyFullPdf: string;
    shporyShortPdf: string;
  } {
    const { outputDir } = this.getSubjectDirs(subjectId);
    return {
      conspectFullPdf: join(outputDir, 'conspect_full.pdf'),
      conspectCompactPdf: join(outputDir, 'conspect_compact.pdf'),
      shporyFullPdf: join(outputDir, 'shpory_full.pdf'),
      shporyShortPdf: join(outputDir, 'shpory_short.pdf'),
    };
  }

  /**
   * Гарантирует существование всех рабочих директорий предмета.
   */
  public async ensureSubjectDirs(subjectId: number): Promise<void> {
    const dirs = this.getSubjectDirs(subjectId);
    await mkdir(dirs.draftsDir, { recursive: true });
    await mkdir(dirs.imagesDir, { recursive: true });
    await mkdir(dirs.outputDir, { recursive: true });
  }

  // =========================================================================
  // РАБОТА С РЕЕСТРОМ ЧЕРНОВИКОВ В SQLITE (`compiled_tickets`)
  // =========================================================================

  public async loadManifest(subjectId: number, subjectName: string): Promise<SubjectCompilationManifest> {
    await this.ensureSubjectDirs(subjectId);
    const rows = await compiledTicketRepository.findBySubjectId(subjectId);

    const tickets: Record<number, CompiledTicketManifestItem> = {};
    for (const row of rows) {
      tickets[row.ticketNumber] = {
        ticketId: row.ticketId,
        ticketNumber: row.ticketNumber,
        question: row.question,
        sourceExtension: row.sourceExtension,
        sourceFileVersion: row.sourceFileVersion,
        draftVersion: row.draftVersion,
        hasShortVersion: this.hasShortMarkdown(subjectId, row.ticketNumber),
        reviewStatus: row.reviewStatus,
        convertedAt: row.convertedAt,
        editedAt: row.editedAt ?? undefined,
      };
    }

    return {
      subjectId,
      subjectName,
      updatedAt: new Date().toISOString(),
      tickets,
    };
  }

  public async saveManifest(manifest: SubjectCompilationManifest): Promise<void> {
    await this.ensureSubjectDirs(manifest.subjectId);
    manifest.updatedAt = new Date().toISOString();

    for (const item of Object.values(manifest.tickets)) {
      await compiledTicketRepository.upsert({
        subjectId: manifest.subjectId,
        ticketNumber: item.ticketNumber,
        ticketId: item.ticketId,
        question: item.question,
        sourceExtension: item.sourceExtension,
        sourceFileVersion: item.sourceFileVersion,
        draftVersion: item.draftVersion,
        hasShortVersion: this.hasShortMarkdown(manifest.subjectId, item.ticketNumber) ? 1 : 0,
        reviewStatus: item.reviewStatus,
        convertedAt: item.convertedAt,
        editedAt: item.editedAt ?? null,
      });
    }
  }

  // =========================================================================
  // ЧТЕНИЕ / ЗАПИСЬ ЧЕРНОВИКОВ `.md` И ОЧИСТКА КАРТИНОК БИЛЕТА
  // =========================================================================

  public async writeDraftMarkdown(subjectId: number, ticketNumber: number, markdown: string): Promise<string> {
    await this.ensureSubjectDirs(subjectId);
    const mdPath = this.getDraftMarkdownPath(subjectId, ticketNumber);
    await writeFile(mdPath, markdown, 'utf-8');
    return mdPath;
  }

  public async readDraftMarkdown(subjectId: number, ticketNumber: number): Promise<string | null> {
    const mdPath = this.getDraftMarkdownPath(subjectId, ticketNumber);
    if (!existsSync(mdPath)) return null;
    return readFile(mdPath, 'utf-8');
  }

  public hasShortMarkdown(subjectId: number, ticketNumber: number): boolean {
    return existsSync(this.getShortMarkdownPath(subjectId, ticketNumber));
  }

  public async writeShortMarkdown(subjectId: number, ticketNumber: number, markdown: string): Promise<string> {
    await this.ensureSubjectDirs(subjectId);
    const shortPath = this.getShortMarkdownPath(subjectId, ticketNumber);
    await writeFile(shortPath, markdown, 'utf-8');
    return shortPath;
  }

  public async readShortMarkdown(subjectId: number, ticketNumber: number): Promise<string | null> {
    const shortPath = this.getShortMarkdownPath(subjectId, ticketNumber);
    if (!existsSync(shortPath)) return null;
    return readFile(shortPath, 'utf-8');
  }

  /**
   * Удаляет старые извлечённые картинки конкретного билета (`t<ticketNumber>_img*`) перед переконвертацией.
   */
  public async clearTicketImages(subjectId: number, ticketNumber: number): Promise<void> {
    const { imagesDir } = this.getSubjectDirs(subjectId);
    if (!existsSync(imagesDir)) return;

    const prefix = `t${ticketNumber}_img`;
    const files = await readdir(imagesDir);
    for (const file of files) {
      if (file.startsWith(prefix)) {
        await rm(join(imagesDir, file), { force: true }).catch(() => {});
      }
    }
  }

  // =========================================================================
  // РАБОТА СО СВОДНЫМ ФАЙЛОМ ВОПРОСОВ (`questions.md`)
  // =========================================================================

  /**
   * Записывает сводный файл `drafts/questions.md` со списком вопросов и опциональными исполнителями.
   */
  public async writeQuestionsMarkdown(
    subjectId: number,
    subjectName: string,
    items: ParsedQuestionItem[]
  ): Promise<string> {
    await this.ensureSubjectDirs(subjectId);
    const { questionsPath } = this.getSubjectDirs(subjectId);

    const sorted = [...items].sort((a, b) => a.ticketNumber - b.ticketNumber);
    const lines: string[] = [`# ${subjectName.trim()}`, ''];

    for (const item of sorted) {
      const metaParts: string[] = [];
      if (item.studentName) metaParts.push(`student: ${item.studentName.trim()}`);
      if (item.editorName) metaParts.push(`editor: ${item.editorName.trim()}`);
      const metaComment = metaParts.length > 0 ? ` <!-- ${metaParts.join(' | ')} -->` : '';
      lines.push(`${item.ticketNumber}. ${item.question.trim()}${metaComment}`);
    }

    await writeFile(questionsPath, `${lines.join('\n')}\n`, 'utf-8');
    return questionsPath;
  }

  /**
   * Парсит загруженный `.md` файл с вопросами предмета.
   * Возвращает название предмета (из заголовка `# ...`, если указан) и отсортированный список вопросов.
   */
  public parseQuestionsMarkdown(rawContent: string): {
    subjectName?: string;
    items: ParsedQuestionItem[];
  } {
    const normalized = rawContent.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');

    let subjectName: string | undefined;
    const itemsMap = new Map<number, ParsedQuestionItem>();

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      if (!subjectName && line.startsWith('# ')) {
        subjectName = line.replace(/^#\s+/, '').trim() || undefined;
        continue;
      }

      const match = line.match(/^(\d+)[.)]\s+(.+)$/);
      if (!match) continue;

      const ticketNumber = parseInt(match[1], 10);
      if (isNaN(ticketNumber) || ticketNumber <= 0) continue;

      let rest = match[2].trim();
      let studentName: string | undefined;
      let editorName: string | undefined;

      const commentMatch = rest.match(/<!--\s*(.*?)\s*-->$/);
      if (commentMatch) {
        rest = rest.slice(0, commentMatch.index).trim();
        for (const part of commentMatch[1].split('|')) {
          const [k, ...vParts] = part.split(':');
          const key = k?.trim().toLowerCase();
          const val = vParts.join(':').trim();
          if (key === 'student' && val) studentName = val;
          if (key === 'editor' && val) editorName = val;
        }
      }

      if (!rest) {
        throw new Error(`Вопрос №${ticketNumber} не может быть пустым.`);
      }

      itemsMap.set(ticketNumber, {
        ticketNumber,
        question: rest,
        studentName,
        editorName,
      });
    }

    const items = Array.from(itemsMap.values()).sort((a, b) => a.ticketNumber - b.ticketNumber);
    if (items.length === 0) {
      throw new Error('В файле .md не найдено ни одного нумерованного вопроса (формат: «1. Текст вопроса»).');
    }

    return { subjectName, items };
  }

  // =========================================================================
  // ЭКСПОРТ И ИМПОРТ ZIP-АРХИВОВ ЧЕРНОВИКОВ (ДЛЯ OBSIDIAN / VS CODE)
  // =========================================================================

  /**
   * Упаковывает папку `drafts/` (`ticket_*.md`, `ticket_*_short.md`, `questions.md`, `images/`)
   * во временный ZIP-архив в `os.tmpdir()`.
   */
  public async createDraftsZip(subjectId: number, subjectName: string): Promise<string> {
    await this.ensureSubjectDirs(subjectId);

    const { draftsDir } = this.getSubjectDirs(subjectId);
    const safeSubject = subjectName
      .trim()
      .replace(/[\/\\:*?"<>|]/g, '_')
      .replace(/\s+/g, '_');

    const zipPath = join(tmpdir(), `stb_drafts_${safeSubject}_${Date.now()}.zip`);

    await new Promise<void>((resolve, reject) => {
      const output = createWriteStream(zipPath);
      const archive = new ZipArchive({ zlib: { level: 9 } });

      output.on('close', () => resolve());
      archive.on('error', (err: Error) => reject(err));

      archive.pipe(output);

      if (existsSync(draftsDir)) {
        archive.glob('**/*', { cwd: draftsDir });
      }

      archive.finalize();
    });

    return zipPath;
  }

  /**
   * Распаковывает загруженный админом ZIP-архив с отредактированными `.md`, `_short.md`
   * и картинками в `drafts/`.
   */
  public async importDraftsZip(subjectId: number, zipFilePath: string): Promise<ImportedZipResult> {
    await this.ensureSubjectDirs(subjectId);
    const { draftsDir, imagesDir, questionsPath } = this.getSubjectDirs(subjectId);

    const zip = new AdmZip(zipFilePath);
    const entries = zip.getEntries();

    const updatedFullSet = new Set<number>();
    const updatedShortSet = new Set<number>();
    let imagesAdded = 0;
    let hasQuestionsFile = false;

    for (const entry of entries) {
      if (entry.isDirectory) continue;

      const normalizedName = entry.entryName.replace(/\\/g, '/');
      const fileName = basename(normalizedName);

      if (fileName.toLowerCase() === 'questions.md') {
        await writeFile(questionsPath, entry.getData());
        hasQuestionsFile = true;
        continue;
      }

      const shortMatch = fileName.match(/^ticket_(\d+)_short\.md$/i);
      if (shortMatch) {
        const ticketNum = parseInt(shortMatch[1], 10);
        await writeFile(join(draftsDir, `ticket_${ticketNum}_short.md`), entry.getData());
        updatedShortSet.add(ticketNum);
        continue;
      }

      const fullMatch = fileName.match(/^ticket_(\d+)\.md$/i);
      if (fullMatch) {
        const ticketNum = parseInt(fullMatch[1], 10);
        await writeFile(join(draftsDir, `ticket_${ticketNum}.md`), entry.getData());
        updatedFullSet.add(ticketNum);
        continue;
      }

      if (normalizedName.includes('images/') && /\.(png|jpg|jpeg|gif|webp|svg)$/i.test(fileName)) {
        await writeFile(join(imagesDir, fileName), entry.getData());
        imagesAdded++;
      }
    }

    return {
      updatedFull: Array.from(updatedFullSet).sort((a, b) => a - b),
      updatedShort: Array.from(updatedShortSet).sort((a, b) => a - b),
      imagesAdded,
      hasQuestionsFile,
    };
  }
}

export const compilationStorage = new CompilationStorage();

