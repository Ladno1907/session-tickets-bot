import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { db } from '../database/client.js';
import { bot } from '../bot.js';
import { TicketStatus } from '../types/entities.js';
import { ParsedSubjectRow } from '../types/sheets.js';
import { messageManager } from '../managers/MessageManager.js';
import { stageControlService } from './StageControlService.js';

import { userRepository } from '../database/repositories/UserRepo.js';
import { editorRepository } from '../database/repositories/EditorRepo.js';
import { ticketRepository } from '../database/repositories/TicketRepo.js';
import { subjectRepository } from '../database/repositories/SubjectRepo.js';
import { ticketSheetRepository } from '../database/sheetRepositories/TicketSheetRepository.js';
import { registrationRepository } from '../database/repositories/RegistrationRepo.js';
import { ticketViewRepository, type TicketWithSubjectView } from '../database/repositories/TicketViewRepo.js';
import { ticketFileStorage } from '../storage/TicketFileStorage.js';

/**
 * Сервис Главного Редактора (Администратора сессии):
 * управление составом предметов, ручное управление билетами, выгрузка файлов
 * и двусторонняя синхронизация ведомостей с Google Sheets.
 */
export class ChiefEditorService {
  constructor(
    private readonly userRepo = userRepository,
    private readonly editorRepo = editorRepository,
    private readonly ticketRepo = ticketRepository,
    private readonly subjectRepo = subjectRepository,
    private readonly ticketSheetRepo = ticketSheetRepository,
    private readonly registrationRepo = registrationRepository,
  ) {}

  // =========================================================================
  // УПРАВЛЕНИЕ ПРЕДМЕТАМИ И СТАТИСТИКА ПОДГОТОВКИ
  // =========================================================================

  async getAllSubjects(chiefEditorTelegramId: number): Promise<Array<{ subjectId: number; subjectName: string }>> {
    stageControlService.assertAdmin(chiefEditorTelegramId);
    return this.subjectRepo.findAll();
  }

  async getPreparationStats(
    chiefEditorTelegramId: number
  ): Promise<Array<{ subjectId: number; name: string; ticketsCount: number }>> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    return db.transaction().execute(async (trx) => {
      const txSubjectRepo = this.subjectRepo.withTransaction(trx);
      const txTicketRepo = this.ticketRepo.withTransaction(trx);

      const allSubjects = await txSubjectRepo.findAll();
      const ticketCounts = await txTicketRepo.countGroupBySubject();
      const countsMap = new Map(ticketCounts.map((item) => [item.subjectId, item.count]));

      return allSubjects.map((subject) => ({
        subjectId: subject.subjectId,
        name: subject.subjectName,
        ticketsCount: countsMap.get(subject.subjectId) || 0,
      }));
    });
  }

  async loadSubjectsAndTicketsFromSheets(chiefEditorTelegramId: number, subjectNames: Array<string>): Promise<void> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const downloadedData: Record<string, Array<ParsedSubjectRow>> = {};
    for (const name of subjectNames) {
      downloadedData[name] = await this.ticketSheetRepo.getSubjectData(name);
    }

    await db.transaction().execute(async (trx) => {
      const txSubjectRepo = this.subjectRepo.withTransaction(trx);
      const txTicketRepo = this.ticketRepo.withTransaction(trx);

      for (const name of subjectNames) {
        const sheetRows = downloadedData[name];

        let subject = await txSubjectRepo.findByName(name);
        if (!subject) {
          await txSubjectRepo.insert({ subjectName: name });
          subject = await txSubjectRepo.findByName(name);
        }

        const subjectId = subject!.subjectId;
        const maxTicketNumberInSheet = sheetRows.length > 0
          ? Math.max(...sheetRows.map((r) => r.ticketNumber))
          : 0;

        await txTicketRepo.removeTicketsExceedingNumber(subjectId, maxTicketNumberInSheet);

        const nowIsoString = new Date().toISOString();

        for (const row of sheetRows) {
          const existingTicket = await txTicketRepo.findBySubjectAndNumber(subjectId, row.ticketNumber);

          if (!existingTicket) {
            await txTicketRepo.insert({
              subjectId,
              ticketNumber: row.ticketNumber,
              question: row.question,
              updatedAt: nowIsoString,
            });
          } else if (existingTicket.question !== row.question) {
            await txTicketRepo.update(existingTicket.ticketId, {
              question: row.question,
              updatedAt: nowIsoString,
            });
          }
        }
      }
    });
  }

  async deleteSubjectByIdWithAllData(chiefEditorTelegramId: number, subjectId: number): Promise<void> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const subject = await this.subjectRepo.findById(subjectId);
    if (!subject) {
      throw new Error(`Предмет с ID ${subjectId} не найден в базе данных.`);
    }

    await db.transaction().execute(async (trx) => {
      const txSubjectRepo = this.subjectRepo.withTransaction(trx);
      await txSubjectRepo.removeSubjectCompletely(subjectId);
    });
  }

  // =========================================================================
  // СИНХРОНИЗАЦИЯ ВЕДОМОСТЕЙ С GOOGLE SHEETS
  // =========================================================================

  async exportLocalDataToSheet(chiefEditorTelegramId: number, subjectId: number): Promise<void> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const subject = await this.subjectRepo.findById(subjectId);
    if (!subject) throw new Error('Предмет не найден.');

    const tickets = await this.ticketRepo.findBySubjectIdSorted(subjectId);

    const ticketsList = tickets.map((t) => ({
      ticketNumber: t.ticketNumber,
      question: t.question,
    }));

    const studentAssignments: Array<{ ticketNumber: number; studentFio: string }> = [];
    const editorAssignments: Array<{ ticketNumber: number; editorFio: string }> = [];

    for (const t of tickets) {
      if (t.studentId) {
        const u = await this.userRepo.findById(t.studentId);
        if (u) studentAssignments.push({ ticketNumber: t.ticketNumber, studentFio: u.userName });
      }
      if (t.editorId) {
        const u = await this.userRepo.findById(t.editorId);
        if (u) editorAssignments.push({ ticketNumber: t.ticketNumber, editorFio: u.userName });
      }
    }

    await this.ticketSheetRepo.saveTicketsList(subject.subjectName, ticketsList);
    await this.ticketSheetRepo.saveAssignedStudents(subject.subjectName, studentAssignments);
    await this.ticketSheetRepo.saveAssignedEditors(subject.subjectName, editorAssignments);
  }

  async syncQuestionsOnlyFromSheet(chiefEditorTelegramId: number, subjectId: number): Promise<void> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const subject = await this.subjectRepo.findById(subjectId);
    if (!subject) throw new Error('Предмет не найден.');

    const sheetRows = await this.ticketSheetRepo.getSubjectData(subject.subjectName);

    await db.transaction().execute(async (trx) => {
      const txTicketRepo = this.ticketRepo.withTransaction(trx);

      const maxTicketNumber = sheetRows.length > 0
        ? Math.max(...sheetRows.map((r) => r.ticketNumber))
        : 0;
      await txTicketRepo.removeTicketsExceedingNumber(subjectId, maxTicketNumber);

      for (const row of sheetRows) {
        const existingTicket = await txTicketRepo.findBySubjectAndNumber(subjectId, row.ticketNumber);
        if (existingTicket) {
          await txTicketRepo.update(existingTicket.ticketId, {
            question: row.question,
            updatedAt: new Date().toISOString(),
          });
        } else {
          await txTicketRepo.insert({
            subjectId,
            ticketNumber: row.ticketNumber,
            question: row.question,
            updatedAt: new Date().toISOString(),
          });
        }
      }
    });
  }

  async importDataAsIsFromSheet(chiefEditorTelegramId: number, subjectId: number): Promise<void> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const subject = await this.subjectRepo.findById(subjectId);
    if (!subject) throw new Error('Предмет не найден.');

    const sheetRows = await this.ticketSheetRepo.getSubjectData(subject.subjectName);
    const allUsers = await this.userRepo.findAll();
    const nameToIdMap = new Map<string, number>(
      allUsers.map((u) => [u.userName.toLowerCase().trim(), u.telegramId])
    );

    await db.transaction().execute(async (trx) => {
      const txTicketRepo = this.ticketRepo.withTransaction(trx);
      const txRegRepo = this.registrationRepo.withTransaction(trx);
      const txEditorRepo = this.editorRepo.withTransaction(trx);
      const txUserRepo = this.userRepo.withTransaction(trx);

      const existingTickets = await txTicketRepo.findBySubjectIdSorted(subjectId);
      const oldTicketsMap = new Map(existingTickets.map((t) => [t.ticketNumber, t]));

      const oldRegs = await txRegRepo.findBySubjectId(subjectId);
      for (const reg of oldRegs) {
        await txRegRepo.remove(reg.telegramId, subjectId);
      }

      const oldEditors = await txEditorRepo.findBySubjectId(subjectId);
      for (const ed of oldEditors) {
        await txEditorRepo.remove(ed.telegramId, subjectId);
      }

      const maxTicketNumber = sheetRows.length > 0
        ? Math.max(...sheetRows.map((r) => r.ticketNumber))
        : 0;
      await txTicketRepo.removeTicketsExceedingNumber(subjectId, maxTicketNumber);

      const activeStudentIds = new Set<number>();
      const activeEditorIds = new Set<number>();
      const processedNumbers = new Set<number>();

      for (const row of sheetRows) {
        processedNumbers.add(row.ticketNumber);

        const studentId = row.studentFio ? nameToIdMap.get(row.studentFio.toLowerCase().trim()) : undefined;
        const editorId = row.editorFio ? nameToIdMap.get(row.editorFio.toLowerCase().trim()) : undefined;

        const oldTicket = oldTicketsMap.get(row.ticketNumber);

        let nextStatus: TicketStatus | null | undefined = oldTicket?.status;
        if (!nextStatus && studentId) {
          nextStatus = TicketStatus.IN_PROGRESS;
        }

        const patch = {
          question: row.question,
          studentId: studentId ?? null,
          editorId: editorId ?? null,
          status: nextStatus ?? null,
          updatedAt: new Date().toISOString(),
        };

        if (oldTicket) {
          await txTicketRepo.update(oldTicket.ticketId, patch);
        } else {
          await txTicketRepo.insert({ subjectId, ticketNumber: row.ticketNumber, ...patch });
        }

        if (studentId) activeStudentIds.add(studentId);
        if (editorId) activeEditorIds.add(editorId);
      }

      for (const oldTicket of existingTickets) {
        if (!processedNumbers.has(oldTicket.ticketNumber)) {
          await txTicketRepo.update(oldTicket.ticketId, {
            studentId: null,
            editorId: null,
            updatedAt: new Date().toISOString(),
          });
        }
      }

      for (const sId of activeStudentIds) {
        await txRegRepo.insert({ telegramId: sId, subjectId });
      }
      for (const eId of activeEditorIds) {
        await txEditorRepo.insert({ telegramId: eId, subjectId });
      }

      const affectedUserIds = new Set<number>([
        ...oldRegs.map((r) => r.telegramId),
        ...oldEditors.map((e) => e.telegramId),
        ...activeStudentIds,
        ...activeEditorIds,
      ]);

      for (const uId of affectedUserIds) {
        const userRegs = await txRegRepo.findByUserId(uId);
        const userEdits = await txEditorRepo.findByUserId(uId);
        await txUserRepo.update(uId, {
          student: userRegs.length > 0 ? 1 : 0,
          editor: userEdits.length > 0 ? 1 : 0,
        });
      }
    });
  }

  async importWithStudentRedistribution(chiefEditorTelegramId: number, subjectId: number): Promise<void> {
    stageControlService.assertAdmin(chiefEditorTelegramId);
    await this.syncQuestionsOnlyFromSheet(chiefEditorTelegramId, subjectId);

    const { distributionService } = await import('./DistributionService.js');
    await distributionService.distributeTicketsToStudents(subjectId);
  }

  async importWithEditorRedistribution(chiefEditorTelegramId: number, subjectId: number): Promise<void> {
    stageControlService.assertAdmin(chiefEditorTelegramId);
    await this.syncQuestionsOnlyFromSheet(chiefEditorTelegramId, subjectId);

    const { distributionService } = await import('./DistributionService.js');
    await distributionService.distributeTicketsToEditors(subjectId);
  }

  async importWithFullRedistribution(chiefEditorTelegramId: number, subjectId: number): Promise<void> {
    stageControlService.assertAdmin(chiefEditorTelegramId);
    await this.syncQuestionsOnlyFromSheet(chiefEditorTelegramId, subjectId);

    const { distributionService } = await import('./DistributionService.js');
    await distributionService.distributeTicketsToStudents(subjectId);
    await distributionService.distributeTicketsToEditors(subjectId);
  }

  // =========================================================================
  // МОНИТОРИНГ СДАЧИ И ВЫГРУЗКА ФАЙЛОВ ПО ПРЕДМЕТАМ
  // =========================================================================

  async getTicketingProgressStats(chiefEditorTelegramId: number): Promise<Array<{
    subjectId: number;
    subjectName: string;
    total: number;
    approved: number;
    onCheck: number;
    onRework: number;
    inProgress: number;
  }>> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const subjects = await this.subjectRepo.findAll();
    const result = [];

    for (const sub of subjects) {
      const tickets = await this.ticketRepo.findBySubjectIdSorted(sub.subjectId);
      let approved = 0;
      let onCheck = 0;
      let onRework = 0;
      let inProgress = 0;

      for (const t of tickets) {
        switch (t.status) {
          case TicketStatus.APPROVED:
            approved++;
            break;
          case TicketStatus.ON_CHECK:
            onCheck++;
            break;
          case TicketStatus.ON_REWORK:
            onRework++;
            break;
          default:
            inProgress++;
            break;
        }
      }

      result.push({
        subjectId: sub.subjectId,
        subjectName: sub.subjectName,
        total: tickets.length,
        approved,
        onCheck,
        onRework,
        inProgress,
      });
    }

    return result;
  }

  async getTicketFilesForSubject(
    chiefEditorTelegramId: number,
    subjectId: number,
    onlyApproved: boolean = true
  ): Promise<{ subjectName: string; files: Array<{ ticketNumber: number; filePath: string }> }> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const subject = await this.subjectRepo.findById(subjectId);
    if (!subject) {
      throw new Error('Предмет не найден.');
    }

    const tickets = await this.ticketRepo.findBySubjectIdSorted(subjectId);
    const files: Array<{ ticketNumber: number; filePath: string }> = [];

    for (const t of tickets) {
      if (!t.fileVersion || !t.fileExtension) continue;
      if (onlyApproved && t.status !== TicketStatus.APPROVED) continue;

      const filePath = ticketFileStorage.getFilePath(
        subject.subjectName,
        t.ticketNumber,
        t.fileVersion,
        t.fileExtension
      );

      if (existsSync(filePath)) {
        files.push({ ticketNumber: t.ticketNumber, filePath });
      }
    }

    return { subjectName: subject.subjectName, files };
  }

  async sendTicketFilesToAdmin(
    chiefEditorTelegramId: number,
    subjectId: number,
    mode: 'approved' | 'all' | 'zip_approved'
  ): Promise<{ subjectName: string; filesCount: number }> {
    stageControlService.assertAdmin(chiefEditorTelegramId);
    const onlyApproved = mode !== 'all';
    const { subjectName, files } = await this.getTicketFilesForSubject(
      chiefEditorTelegramId,
      subjectId,
      onlyApproved
    );

    if (files.length === 0) {
      throw new Error(`По предмету «${subjectName}» подходящих файлов на диске не найдено.`);
    }

    if (mode === 'zip_approved') {
      const zipPath = await ticketFileStorage.createSubjectZipArchive(subjectName, files, 'Принятые');
      try {
        await messageManager.sendMediaToOne(bot, chiefEditorTelegramId, zipPath);
      } finally {
        await unlink(zipPath).catch(() => {});
      }
    } else {
      await messageManager.sendMediaToOne(bot, chiefEditorTelegramId, files.map((f) => f.filePath));
    }

    return { subjectName, filesCount: files.length };
  }

  // =========================================================================
  // РУЧНОЕ УПРАВЛЕНИЕ БИЛЕТАМИ И НАЗНАЧЕНИЯМИ
  // =========================================================================

  async getSubjectTicketsForAdmin(
    chiefEditorTelegramId: number,
    subjectId: number
  ): Promise<Array<{
    ticketId: number;
    ticketNumber: number;
    question: string;
    studentName: string | null;
    status?: TicketStatus | null;
  }>> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const tickets = await this.ticketRepo.findBySubjectIdSorted(subjectId);
    const allUsers = await this.userRepo.findAll();
    const usersMap = new Map(allUsers.map((u) => [u.telegramId, u.userName]));

    return tickets.map((t) => ({
      ticketId: t.ticketId,
      ticketNumber: t.ticketNumber,
      question: t.question,
      studentName: t.studentId ? (usersMap.get(t.studentId) || `ID ${t.studentId}`) : null,
      status: t.status,
    }));
  }

  async getTicketDetailsForAdmin(
    chiefEditorTelegramId: number,
    ticketId: number
  ): Promise<(TicketWithSubjectView & { editorName?: string | null }) | null> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const ticket = await ticketViewRepository.findByTicketId(ticketId);
    if (!ticket) return null;

    let editorName: string | null = null;
    if (ticket.editorId) {
      const editorUser = await this.userRepo.findById(ticket.editorId);
      editorName = editorUser ? editorUser.userName : `ID ${ticket.editorId}`;
    }

    return { ...ticket, editorName };
  }

  async reassignTicketStudent(
    chiefEditorTelegramId: number,
    ticketId: number,
    newStudentId: number | null
  ): Promise<void> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const ticket = await this.ticketRepo.findById(ticketId);
    if (!ticket) throw new Error('Билет не найден.');

    await db.transaction().execute(async (trx) => {
      const txTicketRepo = this.ticketRepo.withTransaction(trx);
      const txRegRepo = this.registrationRepo.withTransaction(trx);
      const txUserRepo = this.userRepo.withTransaction(trx);

      if (newStudentId === null) {
        await txTicketRepo.update(ticketId, {
          studentId: null,
          updatedAt: new Date().toISOString(),
        });
        return;
      }

      const targetUser = await txUserRepo.findById(newStudentId);
      if (!targetUser) throw new Error('Выбранный пользователь не найден в БД.');

      await txTicketRepo.update(ticketId, {
        studentId: newStudentId,
        status: ticket.status ?? TicketStatus.IN_PROGRESS,
        updatedAt: new Date().toISOString(),
      });

      const existingReg = await txRegRepo.findByUserAndSubject(newStudentId, ticket.subjectId);
      if (!existingReg) {
        await txRegRepo.insert({ telegramId: newStudentId, subjectId: ticket.subjectId });
      }
      await txUserRepo.update(newStudentId, { student: 1 });
    });

    await this.syncSubjectAssignmentsToSheet(ticket.subjectId);
  }

  async reassignTicketEditor(
    chiefEditorTelegramId: number,
    ticketId: number,
    newEditorId: number | null
  ): Promise<void> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const ticket = await this.ticketRepo.findById(ticketId);
    if (!ticket) throw new Error('Билет не найден.');

    await db.transaction().execute(async (trx) => {
      const txTicketRepo = this.ticketRepo.withTransaction(trx);
      const txEditorRepo = this.editorRepo.withTransaction(trx);
      const txUserRepo = this.userRepo.withTransaction(trx);

      if (newEditorId === null) {
        await txTicketRepo.update(ticketId, {
          editorId: null,
          updatedAt: new Date().toISOString(),
        });
        return;
      }

      const targetUser = await txUserRepo.findById(newEditorId);
      if (!targetUser) throw new Error('Выбранный пользователь не найден в БД.');

      await txTicketRepo.update(ticketId, {
        editorId: newEditorId,
        updatedAt: new Date().toISOString(),
      });

      const existingEd = await txEditorRepo.findByUserAndSubject(newEditorId, ticket.subjectId);
      if (!existingEd) {
        await txEditorRepo.insert({ telegramId: newEditorId, subjectId: ticket.subjectId });
      }
      await txUserRepo.update(newEditorId, { editor: 1 });
    });

    await this.syncSubjectAssignmentsToSheet(ticket.subjectId);
  }

  async forceSetTicketStatus(
    chiefEditorTelegramId: number,
    ticketId: number,
    status: TicketStatus.APPROVED | TicketStatus.IN_PROGRESS
  ): Promise<void> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const ticketView = await ticketViewRepository.findByTicketId(ticketId);
    if (!ticketView) throw new Error('Билет не найден.');

    await this.ticketRepo.update(ticketId, {
      status,
      updatedAt: new Date().toISOString(),
    });

    await this.ticketSheetRepo
      .updateTicketCellColor(ticketView.subjectName, ticketView.ticketNumber, status)
      .catch((err) => console.error('Ошибка покраски ячейки в Sheets:', err));
  }

  private async syncSubjectAssignmentsToSheet(subjectId: number): Promise<void> {
    const subject = await this.subjectRepo.findById(subjectId);
    if (!subject) return;

    const tickets = await this.ticketRepo.findBySubjectIdSorted(subjectId);
    const allUsers = await this.userRepo.findAll();
    const usersMap = new Map(allUsers.map((u) => [u.telegramId, u.userName]));

    const studentAssignments: Array<{ ticketNumber: number; studentFio: string }> = [];
    const editorAssignments: Array<{ ticketNumber: number; editorFio: string }> = [];

    for (const t of tickets) {
      if (t.studentId && usersMap.has(t.studentId)) {
        studentAssignments.push({ ticketNumber: t.ticketNumber, studentFio: usersMap.get(t.studentId)! });
      }
      if (t.editorId && usersMap.has(t.editorId)) {
        editorAssignments.push({ ticketNumber: t.ticketNumber, editorFio: usersMap.get(t.editorId)! });
      }
    }

    await this.ticketSheetRepo
      .saveAssignedStudents(subject.subjectName, studentAssignments)
      .catch((err) => console.error('Ошибка синхронизации студентов в Sheets:', err));

    await this.ticketSheetRepo
      .saveAssignedEditors(subject.subjectName, editorAssignments)
      .catch((err) => console.error('Ошибка синхронизации редакторов в Sheets:', err));
  }
}

export const chiefEditorService = new ChiefEditorService();
