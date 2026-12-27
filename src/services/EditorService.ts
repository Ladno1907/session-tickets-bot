import { InputFile } from 'grammy';
import { existsSync } from 'node:fs';
import { bot } from '../bot.js';
import { stageManager } from '../managers/StageManager.js';
import { ProcessStage, TicketStatus } from '../types/entities.js';
import type { TicketWithSubjectView } from '../database/repositories/TicketViewRepo.js';

import { userRepository } from '../database/repositories/UserRepo.js';
import { editorRepository } from '../database/repositories/EditorRepo.js';
import { ticketRepository } from '../database/repositories/TicketRepo.js';
import { ticketViewRepository } from '../database/repositories/TicketViewRepo.js';
import { ticketSheetRepository } from '../database/sheetRepositories/TicketSheetRepository.js';
import { systemSettingsRepository } from '../database/repositories/SystemSettingsRepo.js';
import { ticketFileStorage } from '../storage/TicketFileStorage.js';
import { escapeMarkdown } from '../utils/format.js';

import { compilationService } from './CompilationService.js';

/**
 * Сервис бизнес-логики Редактора (проверяющего).
 * Обеспечивает просмотр закреплённых билетов, проверку решений, отправку на доработку,
 * принятие билетов и замену файлов с цветовой синхронизацией в Google Sheets.
 */
export class EditorService {
  constructor(
    private readonly userRepo = userRepository,
    private readonly editorRepo = editorRepository,
    private readonly ticketRepo = ticketRepository,
    private readonly ticketViewRepo = ticketViewRepository,
    private readonly stageMgr = stageManager,
  ) {}

  // =========================================================================
  // ПРОСМОТР ОЧЕРЕДИ И КАРТОЧКИ БИЛЕТА
  // =========================================================================

  /**
   * Возвращает все билеты, закреплённые за редактором по его предметам
   * (на этапах `TICKETING` и `FINISHED`).
   */
  async getTicketsForEditor(editorTelegramId: number): Promise<TicketWithSubjectView[]> {
    const currentStage = await this.stageMgr.getCurrentStageFast();
    if (currentStage !== ProcessStage.TICKETING && currentStage !== ProcessStage.FINISHED) {
      throw new Error(`Просмотр билетов возможен только на этапах '${ProcessStage.TICKETING}' или '${ProcessStage.FINISHED}'`);
    }

    const user = await this.userRepo.findById(editorTelegramId);
    if (!user || user.editor !== 1) {
      throw new Error('Пользователь не является редактором.');
    }

    const edits = await this.editorRepo.findByUserId(editorTelegramId);
    const editedSubjectIds = edits.map((edit) => edit.subjectId);
    if (editedSubjectIds.length === 0) return [];

    return this.ticketViewRepo.findByEditorIdAndSubjectIds(editorTelegramId, editedSubjectIds);
  }

  /**
   * Возвращает детальную информацию о билете для проверки
   * (доступно только для статусов `ON_CHECK` и `APPROVED`).
   */
  async getTicket(editorTelegramId: number, ticketId: number): Promise<TicketWithSubjectView | null> {
    const currentStage = await this.stageMgr.getCurrentStageFast();
    if (currentStage !== ProcessStage.TICKETING && currentStage !== ProcessStage.FINISHED) {
      throw new Error('Получение билета недоступно на текущем этапе.');
    }

    const user = await this.userRepo.findById(editorTelegramId);
    if (!user || user.editor !== 1) {
      throw new Error('Пользователь не является редактором.');
    }

    const ticketToUpdate = await this.ticketRepo.findByTicketIdAndEditorId(ticketId, editorTelegramId);
    if (!ticketToUpdate) {
      throw new Error(`Билет ${ticketId} не назначен вам или не существует.`);
    }

    if (ticketToUpdate.status !== TicketStatus.ON_CHECK && ticketToUpdate.status !== TicketStatus.APPROVED) {
      throw new Error(`Билет ${ticketId} не находится на проверке и не одобрен.`);
    }

    return this.ticketViewRepo.findByTicketId(ticketId);
  }

  // =========================================================================
  // МОДЕРАЦИЯ РЕШЕНИЙ (ПРИНЯТИЕ / ДОРАБОТКА / ЗАМЕНА ФАЙЛА)
  // =========================================================================

  /**
   * Одобряет решение билета (`APPROVED`) и окрашивает ячейку студента
   * в Google Sheets в зелёный цвет.
   */
  async acceptTicket(editorTelegramId: number, ticketId: number): Promise<TicketWithSubjectView> {
    const ticketView = await this.getTicket(editorTelegramId, ticketId);
    if (!ticketView || ticketView.status !== TicketStatus.ON_CHECK) {
      throw new Error('Билет не находится на проверке.');
    }

    await this.ticketRepo.update(ticketId, {
      status: TicketStatus.APPROVED,
      updatedAt: new Date().toISOString(),
      reworkDeadlineAt: null,
      reworkRemindedAt: null,
      editorCheckDeadlineAt: null,
    });

    await ticketSheetRepository
      .updateTicketCellColor(ticketView.subjectName, ticketView.ticketNumber, TicketStatus.APPROVED)
      .catch((err) => console.error('Ошибка покраски ячейки в Sheets:', err));

    if (ticketView.studentId) {
      await bot.api
        .sendMessage(
          ticketView.studentId,
          `✅ Ваш билет *№${ticketView.ticketNumber}* по предмету *${escapeMarkdown(ticketView.subjectName)}* принят редактором!`,
          { parse_mode: 'Markdown' }
        )
        .catch(() => {});
    }

    compilationService.convertApprovedTicketsForSubject(ticketView.subjectId).catch((err) => {
      console.error('EditorService: Ошибка фоновой конвертации билета в .md:', err);
    });

    return ticketView;
  }

  /**
   * Возвращает билет студенту на доработку (`ON_REWORK`) с комментарием редактора,
   * отправляет уведомление (с прикреплением файла решения) и окрашивает ячейку в Google Sheets в жёлтый.
   */
  async sendTicketForRework(
    editorTelegramId: number,
    ticketId: number,
    comment: string
  ): Promise<TicketWithSubjectView> {
    const ticketView = await this.getTicket(editorTelegramId, ticketId);
    if (!ticketView || ticketView.status !== TicketStatus.ON_CHECK) {
      throw new Error('Билет не находится на проверке.');
    }

    const [reworkEnabled, rawReworkDays] = await Promise.all([
      systemSettingsRepository.getBoolean('deadlines.rework_enabled', true),
      systemSettingsRepository.get('deadlines.rework_days'),
    ]);
    const reworkDays = Math.max(1, Number(rawReworkDays) || 4);

    let reworkDeadlineIso: string | null = null;
    let deadlineLine = '';
    if (reworkEnabled) {
      const target = new Date(Date.now() + reworkDays * 24 * 60 * 60 * 1000);
      target.setUTCHours(20, 0, 0, 0); // 23:00 МСК
      reworkDeadlineIso = target.toISOString();

      const dateStr = target.toLocaleString('ru-RU', {
        timeZone: 'Europe/Moscow',
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
      deadlineLine = `\n⏰ *Срок доработки:* до *${dateStr} МСК* (${reworkDays} дн.)`;
    }

    await this.ticketRepo.update(ticketId, {
      status: TicketStatus.ON_REWORK,
      updatedAt: new Date().toISOString(),
      editorComment: comment,
      reworkDeadlineAt: reworkDeadlineIso,
      reworkRemindedAt: null,
      editorCheckDeadlineAt: null,
    });

    await ticketSheetRepository
      .updateTicketCellColor(ticketView.subjectName, ticketView.ticketNumber, TicketStatus.ON_REWORK)
      .catch((err) => console.error('Ошибка покраски ячейки в Sheets:', err));

    if (ticketView.studentId) {
      const msgText =
        `🔄 Ваш билет *№${ticketView.ticketNumber}* по предмету *${escapeMarkdown(ticketView.subjectName)}* отправлен на доработку.\n\n` +
        `💬 *Комментарий редактора:* ${escapeMarkdown(comment)}` +
        deadlineLine;

      const filePath = this.getTicketFilePathIfExists(ticketView);

      if (filePath) {
        if (msgText.length <= 1024) {
          await bot.api
            .sendDocument(ticketView.studentId, new InputFile(filePath), {
              caption: msgText,
              parse_mode: 'Markdown',
            })
            .catch(() => {});
        } else {
          await bot.api.sendDocument(ticketView.studentId, new InputFile(filePath)).catch(() => {});
          await bot.api.sendMessage(ticketView.studentId, msgText, { parse_mode: 'Markdown' }).catch(() => {});
        }
      } else {
        await bot.api.sendMessage(ticketView.studentId, msgText, { parse_mode: 'Markdown' }).catch(() => {});
      }
    }

    return ticketView;
  }

  /**
   * Валидирует и сохраняет новый файл решения от редактора, увеличивая `fileVersion`.
   */
  async replaceTicketWithTelegramDocument(
    editorTelegramId: number,
    ticketId: number,
    fileId: string,
    fileName?: string
  ): Promise<number> {
    const ext = ticketFileStorage.validateFileExtension(fileName);
    const ticketView = await this.getTicket(editorTelegramId, ticketId);
    if (!ticketView) {
      throw new Error('Билет не найден или недоступен.');
    }

    const newFileVersion = (ticketView.fileVersion ?? 0) + 1;

    await ticketFileStorage.saveTelegramDocument(
      bot.api,
      fileId,
      ticketView.subjectName,
      ticketView.ticketNumber,
      newFileVersion
    );

    await this.ticketRepo.update(ticketId, {
      updatedAt: new Date().toISOString(),
      fileVersion: newFileVersion,
      fileExtension: ext,
    });

    return newFileVersion;
  }

  /**
   * Возвращает путь к файлу решения на диске, если он существует, иначе `undefined`.
   */
  public getTicketFilePathIfExists(ticket: Pick<TicketWithSubjectView, 'subjectName' | 'ticketNumber' | 'fileVersion' | 'fileExtension'>): string | undefined {
    if (!ticket.fileVersion || !ticket.fileExtension) return undefined;
    const candidatePath = ticketFileStorage.getFilePath(
      ticket.subjectName,
      ticket.ticketNumber,
      ticket.fileVersion,
      ticket.fileExtension
    );
    return existsSync(candidatePath) ? candidatePath : undefined;
  }
}

export const editorService = new EditorService();
