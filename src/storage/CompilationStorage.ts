import { mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { ZipArchive } from 'archiver';
import AdmZip from 'adm-zip';

export type CompiledTicketReviewStatus = 'draft' | 'approved';

export interface CompiledTicketManifestItem {
  ticketId: number;
  ticketNumber: number;
  question: string;
  /** Исходное расширение оригинала (например: '.docx', '.pdf', '.doc', '.odt'). */
  sourceExtension: string;
  /** Версия файла из таблицы `tickets`, по которой был собран черновик. */
  sourceFileVersion: number;
  /** Версия черновика `.md` (увеличивается при каждой переконвертации или импорте правки). */
  draftVersion: number;
  /** Статус проверки админом: 'draft' (требует проверки) или 'approved' (готов к финальной сборке). */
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

/**
 * Изолированное файловое хранилище для подготовки итогового конспекта и шпаргалок (`data/compiled/<subjectId>/`).
 * Не затрагивает оригиналы студентов (`data/tickets/`) и не требует изменений схемы SQLite.
 */
export class CompilationStorage {
  private readonly rootDir = join(process.cwd(), 'data', 'compiled');
  private readonly tempArchiveDir = join(process.cwd(), 'data', 'archives');

  public getSubjectDirs(subjectId: number): {
    baseDir: string;
    draftsDir: string;
    imagesDir: string;
    outputDir: string;
    manifestPath: string;
  } {
    const baseDir = join(this.rootDir, String(subjectId));
    return {
      baseDir,
      draftsDir: join(baseDir, 'drafts'),
      imagesDir: join(baseDir, 'drafts', 'images'),
      outputDir: join(baseDir, 'output'),
      manifestPath: join(baseDir, 'manifest.json'),
    };
  }

  public getDraftMarkdownPath(subjectId: number, ticketNumber: number): string {
    return join(this.getSubjectDirs(subjectId).draftsDir, `ticket_${ticketNumber}.md`);
  }

  public getOutputPaths(subjectId: number): {
    conspectPdf: string;
    conspectDocx: string;
    shporyPdf: string;
    shporyDocx: string;
  } {
    const { outputDir } = this.getSubjectDirs(subjectId);
    return {
      conspectPdf: join(outputDir, 'conspect.pdf'),
      conspectDocx: join(outputDir, 'conspect.docx'),
      shporyPdf: join(outputDir, 'shpory.pdf'),
      shporyDocx: join(outputDir, 'shpory.docx'),
    };
  }

  /**
   * Гарантирует существование всех рабочих папок для предмета.
   */
  public async ensureSubjectDirs(subjectId: number): Promise<void> {
    const dirs = this.getSubjectDirs(subjectId);
    await mkdir(dirs.draftsDir, { recursive: true });
    await mkdir(dirs.imagesDir, { recursive: true });
    await mkdir(dirs.outputDir, { recursive: true });
  }

  // =========================================================================
  // РАБОТА С МАНИФЕСТОМ (`manifest.json`)
  // =========================================================================

  public async loadManifest(subjectId: number, subjectName: string): Promise<SubjectCompilationManifest> {
    await this.ensureSubjectDirs(subjectId);
    const { manifestPath } = this.getSubjectDirs(subjectId);

    if (!existsSync(manifestPath)) {
      const fresh: SubjectCompilationManifest = {
        subjectId,
        subjectName,
        updatedAt: new Date().toISOString(),
        tickets: {},
      };
      await this.saveManifest(fresh);
      return fresh;
    }

    try {
      const raw = await readFile(manifestPath, 'utf-8');
      const parsed = JSON.parse(raw) as SubjectCompilationManifest;
      parsed.subjectName = subjectName;
      parsed.tickets = parsed.tickets || {};
      return parsed;
    } catch {
      const fallback: SubjectCompilationManifest = {
        subjectId,
        subjectName,
        updatedAt: new Date().toISOString(),
        tickets: {},
      };
      await this.saveManifest(fallback);
      return fallback;
    }
  }

  public async saveManifest(manifest: SubjectCompilationManifest): Promise<void> {
    await this.ensureSubjectDirs(manifest.subjectId);
    manifest.updatedAt = new Date().toISOString();
    const { manifestPath } = this.getSubjectDirs(manifest.subjectId);
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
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
  // ЭКСПОРТ И ИМПОРТ ZIP-АРХИВОВ ЧЕРНОВИКОВ (ДЛЯ OBSIDIAN / VS CODE)
  // =========================================================================

  /**
   * Упаковывает папку `drafts/` (все `.md` + подпапку `images/` + `manifest.json`) в ZIP-архив.
   */
  public async createDraftsZip(subjectId: number, subjectName: string): Promise<string> {
    await this.ensureSubjectDirs(subjectId);
    await mkdir(this.tempArchiveDir, { recursive: true });

    const { draftsDir, manifestPath } = this.getSubjectDirs(subjectId);
    const safeSubject = subjectName
      .trim()
      .replace(/[\/\\:*?"<>|]/g, '_')
      .replace(/\s+/g, '_');

    const zipPath = join(this.tempArchiveDir, `Drafts_${safeSubject}_${Date.now()}.zip`);

    await new Promise<void>((resolve, reject) => {
      const output = createWriteStream(zipPath);
      const archive = new ZipArchive({ zlib: { level: 9 } });

      output.on('close', () => resolve());
      archive.on('error', (err: Error) => reject(err));

      archive.pipe(output);

      if (existsSync(draftsDir)) {
        archive.glob('**/*', { cwd: draftsDir });
      }
      if (existsSync(manifestPath)) {
        archive.file(manifestPath, { name: basename(manifestPath) });
      }

      archive.finalize();
    });

    return zipPath;
  }

  /**
   * Распаковывает загруженный админом ZIP-архив с отредактированными `.md` и картинками в `drafts/`
   * и возвращает список номеров билетов, чьи `.md` файлы были обновлены.
   */
  public async importDraftsZip(subjectId: number, zipFilePath: string): Promise<number[]> {
    await this.ensureSubjectDirs(subjectId);
    const { draftsDir, imagesDir } = this.getSubjectDirs(subjectId);

    const zip = new AdmZip(zipFilePath);
    const entries = zip.getEntries();
    const updatedTicketNumbers: number[] = [];

    for (const entry of entries) {
      if (entry.isDirectory) continue;

      const normalizedName = entry.entryName.replace(/\\/g, '/');
      const fileName = basename(normalizedName);

      const mdMatch = fileName.match(/^ticket_(\d+)\.md$/i);
      if (mdMatch) {
        const ticketNum = parseInt(mdMatch[1], 10);
        const targetPath = join(draftsDir, `ticket_${ticketNum}.md`);
        await writeFile(targetPath, entry.getData());
        updatedTicketNumbers.push(ticketNum);
        continue;
      }

      if (normalizedName.includes('images/') && /\.(png|jpg|jpeg|gif|webp|svg)$/i.test(fileName)) {
        const targetImgPath = join(imagesDir, fileName);
        await writeFile(targetImgPath, entry.getData());
      }
    }

    return updatedTicketNumbers.sort((a, b) => a - b);
  }
}

export const compilationStorage = new CompilationStorage();

