import { existsSync } from 'node:fs';
import { readdir, stat, unlink } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { join, basename, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { ZipArchive } from 'archiver';
import { bot } from '../bot.js';
import { config } from '../config.js';
import { messageManager } from '../managers/MessageManager.js';
import { feedbackStorage } from '../storage/FeedbackStorage.js';
import { systemSettingsRepository } from '../database/repositories/SystemSettingsRepo.js';
import { escapeMarkdown } from '../utils/format.js';

const MAX_PART_BYTES = 45 * 1024 * 1024;
const ALLOWED_INTERVALS = [12, 24, 48] as const;

export interface BackupSettings {
  enabled: boolean;
  intervalHours: number;
  lastBackupAt: string | null;
}

interface BackupFileEntry {
  absPath: string;
  zipEntryPath: string;
  sizeBytes: number;
}

interface BuiltBackupResult {
  volumePaths: Array<string>;
  skippedOversized: Array<string>;
}

/**
 * Сервис резервного копирования (`storage.db` + `data/`) с разбивкой на тома <= 45 МБ
 * и планировщиком автобэкапов на базе SQLite (`system_settings`).
 */
export class BackupService {
  private assertAdmin(telegramId: number): void {
    if (!config.chiefEditorIds.includes(telegramId)) {
      throw new Error('Доступ запрещен. Пользователь не является главным редактором.');
    }
  }

  public getFeedbackFilePath(chiefEditorTelegramId: number): string {
    this.assertAdmin(chiefEditorTelegramId);

    const filePath = feedbackStorage.getFilePath();
    if (!existsSync(filePath)) {
      throw new Error('Журнал обратной связи пока пуст (обращений ещё не было).');
    }

    return filePath;
  }

  public async sendFeedbackLogToAdmin(chiefEditorTelegramId: number): Promise<void> {
    this.assertAdmin(chiefEditorTelegramId);
    const filePath = this.getFeedbackFilePath(chiefEditorTelegramId);
    await messageManager.sendMediaToOne(bot, chiefEditorTelegramId, filePath);
  }

  public async getBackupSettings(): Promise<BackupSettings> {
    const [enabled, rawInterval, lastBackupAt] = await Promise.all([
      systemSettingsRepository.getBoolean('backup.enabled', true),
      systemSettingsRepository.get('backup.interval_hours'),
      systemSettingsRepository.get('backup.last_backup_at'),
    ]);

    const parsedInterval = Number(rawInterval);
    const intervalHours = ALLOWED_INTERVALS.includes(parsedInterval as any) ? parsedInterval : 24;

    return { enabled, intervalHours, lastBackupAt };
  }

  public async toggleAutoBackup(chiefEditorTelegramId: number): Promise<BackupSettings> {
    this.assertAdmin(chiefEditorTelegramId);
    const current = await this.getBackupSettings();
    const nextEnabled = !current.enabled;
    await systemSettingsRepository.setBoolean('backup.enabled', nextEnabled);
    return { ...current, enabled: nextEnabled };
  }

  public async cycleBackupInterval(chiefEditorTelegramId: number): Promise<BackupSettings> {
    this.assertAdmin(chiefEditorTelegramId);
    const current = await this.getBackupSettings();
    const idx = ALLOWED_INTERVALS.indexOf(current.intervalHours as any);
    const nextInterval = ALLOWED_INTERVALS[(idx + 1) % ALLOWED_INTERVALS.length] ?? 24;
    await systemSettingsRepository.set('backup.interval_hours', String(nextInterval));
    return { ...current, intervalHours: nextInterval };
  }

  public async createBackupVolumes(): Promise<BuiltBackupResult> {
    const dataDir = join(process.cwd(), 'data');
    const dateTag = new Date().toISOString().slice(0, 10);
    const stamp = Date.now();

    const coreFiles = new Array<BackupFileEntry>();
    if (existsSync(config.db.path)) {
      const st = await stat(config.db.path);
      coreFiles.push({
        absPath: config.db.path,
        zipEntryPath: basename(config.db.path),
        sizeBytes: st.size,
      });
    }

    const feedbackFile = join(dataDir, 'feedback.md');
    if (existsSync(feedbackFile)) {
      const st = await stat(feedbackFile);
      coreFiles.push({
        absPath: feedbackFile,
        zipEntryPath: 'data/feedback.md',
        sizeBytes: st.size,
      });
    }

    const broadcastsDir = join(dataDir, 'broadcasts');
    if (existsSync(broadcastsDir)) {
      coreFiles.push(...(await this.collectFilesRecursive(broadcastsDir, dataDir, 'data')));
    }

    const ticketsDir = join(dataDir, 'tickets');
    const ticketFiles = existsSync(ticketsDir)
      ? await this.collectFilesRecursive(ticketsDir, dataDir, 'data')
      : new Array<BackupFileEntry>();

    const compiledDir = join(dataDir, 'compiled');
    const compiledFiles = existsSync(compiledDir)
      ? await this.collectFilesRecursive(compiledDir, dataDir, 'data')
      : new Array<BackupFileEntry>();

    const groups: Array<{ name: string; files: Array<BackupFileEntry> }> = [
      { name: 'db_core', files: coreFiles },
      { name: 'tickets', files: ticketFiles },
      { name: 'compiled', files: compiledFiles },
    ];

    const volumePaths = new Array<string>();
    const skippedOversized = new Array<string>();

    try {
      for (const group of groups) {
        if (group.files.length === 0) continue;

        const validFiles = new Array<BackupFileEntry>();
        for (const f of group.files) {
          if (f.sizeBytes > MAX_PART_BYTES) {
            skippedOversized.push(`${f.zipEntryPath} (${(f.sizeBytes / (1024 * 1024)).toFixed(1)} МБ)`);
          } else {
            validFiles.push(f);
          }
        }

        if (validFiles.length === 0) continue;

        const buckets = this.splitEntriesIntoBuckets(validFiles, MAX_PART_BYTES);
        for (let i = 0; i < buckets.length; i++) {
          const partSuffix = buckets.length > 1 ? `_part${i + 1}` : '';
          const zipName = `stb_backup_${dateTag}_${group.name}${partSuffix}_${stamp}.zip`;
          const zipPath = join(tmpdir(), zipName);
          await this.writeZipFromEntries(zipPath, buckets.at(i)!);
          volumePaths.push(zipPath);
        }
      }

      return { volumePaths, skippedOversized };
    } catch (err) {
      for (const p of volumePaths) {
        await unlink(p).catch(() => {});
      }
      throw err;
    }
  }

  public async sendFullBackupToAdmin(chiefEditorTelegramId: number): Promise<{ volumesCount: number }> {
    this.assertAdmin(chiefEditorTelegramId);
    const { volumePaths, skippedOversized } = await this.createBackupVolumes();

    if (volumePaths.length === 0) {
      throw new Error('Нет данных для резервного копирования.');
    }

    try {
      let caption = `💾 *Резервная копия системы* (томов: *${volumePaths.length}*)`;
      if (skippedOversized.length > 0) {
        caption += `\n\n⚠️ *Пропущены файлы > 45 МБ:*\n` +
          skippedOversized.map((s) => `• \`${escapeMarkdown(s)}\``).join('\n');
      }

      await messageManager.sendMediaToOne(bot, chiefEditorTelegramId, volumePaths, caption);
      return { volumesCount: volumePaths.length };
    } finally {
      for (const p of volumePaths) {
        await unlink(p).catch(() => {});
      }
    }
  }

  public async processScheduledBackup(): Promise<void> {
    const settings = await this.getBackupSettings();
    if (!settings.enabled) return;

    const now = new Date();
    if (settings.lastBackupAt) {
      const lastMs = new Date(settings.lastBackupAt).getTime();
      const intervalMs = settings.intervalHours * 60 * 60 * 1000;
      if (!isNaN(lastMs) && now.getTime() - lastMs < intervalMs) {
        return;
      }
    }

    const { volumePaths, skippedOversized } = await this.createBackupVolumes();
    if (volumePaths.length === 0) return;

    try {
      let caption =
        `🤖 *Плановый автобэкап системы* (интервал: ${settings.intervalHours} ч., томов: *${volumePaths.length}*)`;
      if (skippedOversized.length > 0) {
        caption += `\n\n⚠️ *Пропущены файлы > 45 МБ:*\n` +
          skippedOversized.map((s) => `• \`${escapeMarkdown(s)}\``).join('\n');
      }

      for (const adminId of config.chiefEditorIds) {
        await messageManager.sendMediaToOne(bot, adminId, volumePaths, caption);
      }

      await systemSettingsRepository.set('backup.last_backup_at', now.toISOString());
    } finally {
      for (const p of volumePaths) {
        await unlink(p).catch(() => {});
      }
    }
  }

  private async collectFilesRecursive(
    currentDir: string,
    baseDir: string,
    zipPrefix: string
  ): Promise<Array<BackupFileEntry>> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    const out = new Array<BackupFileEntry>();

    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        out.push(...(await this.collectFilesRecursive(fullPath, baseDir, zipPrefix)));
      } else if (entry.isFile()) {
        const st = await stat(fullPath);
        const rel = relative(baseDir, fullPath).replace(/\\/g, '/');
        out.push({
          absPath: fullPath,
          zipEntryPath: `${zipPrefix}/${rel}`,
          sizeBytes: st.size,
        });
      }
    }

    return out;
  }

  private splitEntriesIntoBuckets(
    entries: Array<BackupFileEntry>,
    maxBytes: number
  ): Array<Array<BackupFileEntry>> {
    const buckets = new Array<Array<BackupFileEntry>>();
    let currentBucket = new Array<BackupFileEntry>();
    let currentBytes = 0;

    for (const entry of entries) {
      const entryCost = entry.sizeBytes + 128;
      if (currentBucket.length > 0 && currentBytes + entryCost > maxBytes) {
        buckets.push(currentBucket);
        currentBucket = new Array<BackupFileEntry>();
        currentBytes = 0;
      }
      currentBucket.push(entry);
      currentBytes += entryCost;
    }

    if (currentBucket.length > 0) {
      buckets.push(currentBucket);
    }

    return buckets;
  }

  private async writeZipFromEntries(zipPath: string, entries: Array<BackupFileEntry>): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const output = createWriteStream(zipPath);
      const archive = new ZipArchive({ zlib: { level: 6 } });

      output.on('close', () => resolve());
      archive.on('error', (err: Error) => reject(err));

      archive.pipe(output);

      for (const entry of entries) {
        archive.file(entry.absPath, { name: entry.zipEntryPath });
      }

      archive.finalize();
    });
  }
}

export const backupService = new BackupService();

