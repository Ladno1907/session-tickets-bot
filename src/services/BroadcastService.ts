import { mkdir, appendFile, readdir, stat, unlink } from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import { join, basename, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { ZipArchive } from 'archiver';
import { bot } from '../bot.js';
import { config } from '../config.js';
import { messageManager } from '../managers/MessageManager.js';
import { userRepository } from '../database/repositories/UserRepo.js';
import { registrationRepository } from '../database/repositories/RegistrationRepo.js';
import { editorRepository } from '../database/repositories/EditorRepo.js';

export interface BroadcastAttachmentInput {
  fileId: string;
  fileName: string;
  kind?: 'document' | 'photo';
}

export interface ExecuteBroadcastInput {
  adminTelegramId: number;
  recipientIds: number[];
  rawText?: string;
  attachments?: BroadcastAttachmentInput[];
  audienceLabel?: string;
}

/**
 * Сервис массовых рассылок администратора.
 * Выполняет выборку аудитории, отправку текста/вложений, физическое сохранение
 * всех рассылаемых файлов в `data/broadcasts/files/` и ведение журнала `data/broadcasts/broadcasts.md`.
 */
export class BroadcastService {
  private readonly rootDir = join(process.cwd(), 'data', 'broadcasts');
  private readonly logPath = join(this.rootDir, 'broadcasts.md');

  constructor(
    private readonly userRepo = userRepository,
    private readonly registrationRepo = registrationRepository,
    private readonly editorRepo = editorRepository,
  ) {}

  private assertAdmin(telegramId: number): void {
    if (!config.chiefEditorIds.includes(telegramId)) {
      throw new Error('Доступ запрещен. Пользователь не является главным редактором.');
    }
  }

  public getLogFilePath(): string {
    return this.logPath;
  }

  /**
   * Отправляет администратору журнал массовых рассылок (`broadcasts.md`)
   * и при наличии сохранённых вложений — ZIP-архив папки `data/broadcasts/files/` (если он ≤ 45 МБ).
   */
  public async sendBroadcastLogToAdmin(adminTelegramId: number): Promise<{ hasArchive: boolean }> {
    this.assertAdmin(adminTelegramId);

    if (!existsSync(this.logPath)) {
      throw new Error('Журнал массовых рассылок пока пуст.');
    }

    const filesDir = join(this.rootDir, 'files');
    const hasFiles = existsSync(filesDir) && (await readdir(filesDir)).length > 0;

    if (!hasFiles) {
      await messageManager.sendMediaToOne(bot, adminTelegramId, this.logPath, '📢 *Журнал массовых рассылок*');
      return { hasArchive: false };
    }

    const zipPath = join(tmpdir(), `stb_broadcast_files_${Date.now()}.zip`);
    try {
      await new Promise<void>((resolve, reject) => {
        const output = createWriteStream(zipPath);
        const archive = new ZipArchive({ zlib: { level: 6 } });
        output.on('close', () => resolve());
        archive.on('error', (err: Error) => reject(err));
        archive.pipe(output);
        archive.glob('**/*', { cwd: filesDir }, { prefix: 'files' });
        archive.finalize();
      });

      const zipStat = await stat(zipPath);
      if (zipStat.size <= 45 * 1024 * 1024) {
        await messageManager.sendMediaToOne(
          bot,
          adminTelegramId,
          [this.logPath, zipPath],
          '📢 *Журнал массовых рассылок и архив вложений*'
        );
        return { hasArchive: true };
      }

      await messageManager.sendMediaToOne(
        bot,
        adminTelegramId,
        this.logPath,
        '📢 *Журнал массовых рассылок*\n_(Папка вложений превышает 45 МБ — доступна в плановом бэкапе)_'
      );
      return { hasArchive: false };
    } finally {
      await unlink(zipPath).catch(() => {});
    }
  }

  // =========================================================================
  // ВЫБОРКА ПОЛУЧАТЕЛЕЙ
  // =========================================================================

  async getRecipientIds(
    adminTelegramId: number,
    audience: 'all' | 'students' | 'editors'
  ): Promise<number[]> {
    this.assertAdmin(adminTelegramId);
    const allUsers = await this.userRepo.findAll();

    switch (audience) {
      case 'students':
        return allUsers.filter((u) => u.student === 1).map((u) => u.telegramId);
      case 'editors':
        return allUsers.filter((u) => u.editor === 1).map((u) => u.telegramId);
      case 'all':
      default:
        return allUsers.map((u) => u.telegramId);
    }
  }

  async getRecipientsBySubjects(
    adminTelegramId: number,
    role: 'students' | 'editors',
    subjectIds: number[]
  ): Promise<number[]> {
    this.assertAdmin(adminTelegramId);
    if (subjectIds.length === 0) return [];

    const idSet = new Set<number>();
    for (const subId of subjectIds) {
      if (role === 'students') {
        const users = await this.registrationRepo.findUsersBySubjectId(subId);
        users.forEach((u) => idSet.add(u.telegramId));
      } else {
        const editors = await this.editorRepo.findBySubjectId(subId);
        editors.forEach((e) => idSet.add(e.telegramId));
      }
    }

    return Array.from(idSet);
  }

  async resolveUsersByQuery(
    adminTelegramId: number,
    rawInput: string
  ): Promise<{ matched: { telegramId: number; name: string }[]; missed: string[] }> {
    this.assertAdmin(adminTelegramId);

    const allUsers = await this.userRepo.findAll();
    const tokens = rawInput
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t.length > 0);

    const matchedMap = new Map<number, { telegramId: number; name: string }>();
    const missed: string[] = [];

    for (const token of tokens) {
      if (/^\d+$/.test(token)) {
        const idx = parseInt(token, 10) - 1;
        if (idx >= 0 && idx < allUsers.length) {
          const u = allUsers[idx];
          matchedMap.set(u.telegramId, { telegramId: u.telegramId, name: u.userName });
        } else {
          missed.push(`№${token}`);
        }
        continue;
      }

      const lower = token.toLowerCase();
      const foundUsers = allUsers.filter((u) => u.userName.toLowerCase().includes(lower));
      if (foundUsers.length > 0) {
        for (const u of foundUsers) {
          matchedMap.set(u.telegramId, { telegramId: u.telegramId, name: u.userName });
        }
      } else {
        missed.push(token);
      }
    }

    return {
      matched: Array.from(matchedMap.values()),
      missed,
    };
  }

  // =========================================================================
  // ВЫПОЛНЕНИЕ РАССЫЛКИ, СОХРАНЕНИЕ ФАЙЛОВ И ЗАПИСЬ В ЖУРНАЛ `.md`
  // =========================================================================

  async executeBroadcast(input: ExecuteBroadcastInput): Promise<{ sentCount: number; savedFilesCount: number }> {
    this.assertAdmin(input.adminTelegramId);

    const attachments = input.attachments ?? [];
    const formattedText = input.rawText?.trim()
      ? `📢 *Объявление от администратора:*\n\n${input.rawText.trim()}`
      : undefined;

    if (!formattedText && attachments.length === 0) {
      throw new Error('Нельзя отправить пустую рассылку без текста и файлов.');
    }

    // 1. Физически скачиваем и сохраняем все вложения на диск (никогда не удаляем)
    const savedRelativePaths: string[] = [];
    if (attachments.length > 0) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const batchFolderName = `${stamp}_${input.adminTelegramId}`;
      const batchDir = join(this.rootDir, 'files', batchFolderName);
      await mkdir(batchDir, { recursive: true });

      for (let i = 0; i < attachments.length; i++) {
        const att = attachments[i]!;
        const safeName = basename(att.fileName).replace(/[\/\\:*?"<>|]/g, '_');
        const prefixedName = `${String(i + 1).padStart(2, '0')}_${safeName}`;
        const destPath = join(batchDir, prefixedName);

        const tgFile = await bot.api.getFile(att.fileId);
        await tgFile.download(destPath);
        savedRelativePaths.push(`files/${batchFolderName}/${prefixedName}`);
      }
    }

    // 2. Отправляем сообщения/вложения получателям
    if (attachments.length > 0) {
      const fileIds = attachments.map((d) => d.fileId);
      const mediaTypes: ('document' | 'photo')[] = attachments.map((d) => d.kind ?? 'document');
      if (formattedText && formattedText.length <= 1024) {
        await messageManager.broadcastTelegramDocsWithCaption(bot, input.recipientIds, fileIds, formattedText, mediaTypes);
      } else {
        await messageManager.broadcastTelegramDocsWithCaption(bot, input.recipientIds, fileIds, undefined, mediaTypes);
        if (formattedText) {
          await messageManager.broadcastTextToUsers(bot, input.recipientIds, formattedText);
        }
      }
    } else if (formattedText) {
      await messageManager.broadcastTextToUsers(bot, input.recipientIds, formattedText);
    }

    // 3. Записываем событие в журнал `data/broadcasts/broadcasts.md`
    await this.appendBroadcastLog({
      adminTelegramId: input.adminTelegramId,
      recipientIds: input.recipientIds,
      audienceLabel: input.audienceLabel,
      rawText: input.rawText?.trim(),
      savedFiles: savedRelativePaths,
    });

    return {
      sentCount: input.recipientIds.length,
      savedFilesCount: savedRelativePaths.length,
    };
  }

  private async appendBroadcastLog(entry: {
    adminTelegramId: number;
    recipientIds: number[];
    audienceLabel?: string;
    rawText?: string;
    savedFiles: string[];
  }): Promise<void> {
    await mkdir(this.rootDir, { recursive: true });

    if (!existsSync(this.logPath)) {
      await appendFile(
        this.logPath,
        `# 📢 Журнал массовых рассылок\n\n---\n\n`,
        'utf-8'
      );
    }

    const [adminUser, allUsers] = await Promise.all([
      this.userRepo.findById(entry.adminTelegramId),
      this.userRepo.findAll(),
    ]);
    const usersMap = new Map(allUsers.map((u) => [u.telegramId, u.userName]));
    const adminLabel = adminUser ? `${adminUser.userName} (\`${entry.adminTelegramId}\`)` : `\`${entry.adminTelegramId}\``;
    const now = new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });

    const recipientsPreview = entry.recipientIds
      .map((id) => `${usersMap.get(id) || 'Неизвестно'} (\`${id}\`)`)
      .join(', ');

    let block =
      `### 📨 Рассылка от ${now} (МСК)\n` +
      `- **Инициатор:** ${adminLabel}\n` +
      (entry.audienceLabel ? `- **Аудитория:** ${entry.audienceLabel}\n` : '') +
      `- **Получателей (${entry.recipientIds.length}):** ${recipientsPreview || '_нет_'}\n`;

    if (entry.savedFiles.length > 0) {
      block += `- **Сохранённые вложения (${entry.savedFiles.length}):**\n`;
      for (const relPath of entry.savedFiles) {
        block += `  - \`${relPath}\`\n`;
      }
    }

    if (entry.rawText) {
      block += `\n> ${entry.rawText.replace(/\n/g, '\n> ')}\n`;
    }

    block += `\n---\n\n`;
    await appendFile(this.logPath, block, 'utf-8');
  }
}

export const broadcastService = new BroadcastService();

