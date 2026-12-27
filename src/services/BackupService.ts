import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { bot } from '../bot.js';
import { config } from '../config.js';
import { messageManager } from '../managers/MessageManager.js';
import { ticketFileStorage } from '../storage/TicketFileStorage.js';
import { feedbackStorage } from '../storage/FeedbackStorage.js';

/**
 * Сервис резервного копирования (`storage.db` + `data/`) и выгрузки журнала обратной связи.
 */
export class BackupService {
  private assertAdmin(telegramId: number): void {
    if (!config.chiefEditorIds.includes(telegramId)) {
      throw new Error('Доступ запрещен. Пользователь не является главным редактором.');
    }
  }

  /**
   * Возвращает путь к файлу журнала обратной связи (`./data/feedback.md`), если он существует.
   */
  public getFeedbackFilePath(chiefEditorTelegramId: number): string {
    this.assertAdmin(chiefEditorTelegramId);

    const filePath = feedbackStorage.getFilePath();
    if (!existsSync(filePath)) {
      throw new Error('Журнал обратной связи пока пуст (обращений ещё не было).');
    }

    return filePath;
  }

  /**
   * Формирует полный ZIP-бэкап базы данных и директории `data/`.
   */
  public async createFullBackup(chiefEditorTelegramId: number): Promise<string> {
    this.assertAdmin(chiefEditorTelegramId);
    return ticketFileStorage.createFullBackupArchive();
  }

  /**
   * Отправляет полный бэкап (БД + data/) в личный чат администратора и удаляет временный архив.
   */
  public async sendFullBackupToAdmin(chiefEditorTelegramId: number): Promise<void> {
    this.assertAdmin(chiefEditorTelegramId);
    const zipPath = await ticketFileStorage.createFullBackupArchive();
    try {
      await messageManager.sendMediaToOne(bot, chiefEditorTelegramId, zipPath);
    } finally {
      await unlink(zipPath).catch(() => {});
    }
  }

  /**
   * Отправляет файл журнала обратной связи (`feedback.md`) в личный чат администратора.
   */
  public async sendFeedbackLogToAdmin(chiefEditorTelegramId: number): Promise<void> {
    this.assertAdmin(chiefEditorTelegramId);
    const filePath = this.getFeedbackFilePath(chiefEditorTelegramId);
    await messageManager.sendMediaToOne(bot, chiefEditorTelegramId, filePath);
  }
}

export const backupService = new BackupService();

