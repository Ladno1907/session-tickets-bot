import { db } from '../database/client.js';
import { bot } from '../bot.js';
import { ProcessStage, TicketStatus } from '../types/entities.js';
import { stageManager } from '../managers/StageManager.js';
import { stageControlService } from './StageControlService.js';
import { userRepository } from '../database/repositories/UserRepo.js';
import { editorRepository } from '../database/repositories/EditorRepo.js';
import { ticketRepository } from '../database/repositories/TicketRepo.js';
import { processConfigRepository } from '../database/repositories/ProcessConfigRepo.js';
import { subjectRepository } from '../database/repositories/SubjectRepo.js';
import { editorRequestRepository } from '../database/repositories/EditorRequestRepo.js';
import { registrationRepository } from '../database/repositories/RegistrationRepo.js';
import { ticketSheetRepository } from '../database/sheetRepositories/TicketSheetRepository.js';

/**
 * Сервис управления участниками, редакторами, статистикой регистрации,
 * метками просрочек и процедурой отчисления.
 */
export class UserManagementService {
  constructor(
    private readonly userRepo = userRepository,
    private readonly editorRepo = editorRepository,
    private readonly ticketRepo = ticketRepository,
    private readonly processConfigRepo = processConfigRepository,
    private readonly subjectRepo = subjectRepository,
    private readonly editorRequestRepo = editorRequestRepository,
    private readonly registrationRepo = registrationRepository,
    private readonly ticketSheetRepo = ticketSheetRepository,
  ) {}

  async getEditorsForSubject(
    chiefEditorTelegramId: number,
    subjectId: number
  ): Promise<{ telegramId: number; name: string }[]> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const currentStage = await stageManager.getCurrentStageFast();
    if (currentStage === ProcessStage.PREPARATION) {
      throw new Error(`Действие недоступно на этапе '${ProcessStage.PREPARATION}'.`);
    }

    const subject = await this.subjectRepo.findById(subjectId);
    if (!subject) {
      throw new Error(`Предмет с ID ${subjectId} не найден.`);
    }

    const editorRecords = await this.editorRepo.findBySubjectId(subjectId);
    const editorIds = editorRecords.map((record) => record.telegramId);

    if (editorIds.length === 0) return [];

    const users = await this.userRepo.findByIds(editorIds);
    return users.map((user) => ({ telegramId: user.telegramId, name: user.userName }));
  }

  async getEditorRequestsForSubject(
    chiefEditorTelegramId: number,
    subjectId: number
  ): Promise<{ telegramId: number; name: string }[]> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const currentStage = await stageManager.getCurrentStageFast();
    if (currentStage === ProcessStage.PREPARATION) {
      throw new Error(`Действие недоступно на этапе '${ProcessStage.PREPARATION}'.`);
    }

    const subject = await this.subjectRepo.findById(subjectId);
    if (!subject) {
      throw new Error(`Предмет с ID ${subjectId} не найден.`);
    }

    const requestRecords = await this.editorRequestRepo.findBySubjectId(subjectId);
    const requesterIds = requestRecords.map((record) => record.telegramId);

    if (requesterIds.length === 0) return [];

    const users = await this.userRepo.findByIds(requesterIds);
    return users.map((user) => ({ telegramId: user.telegramId, name: user.userName }));
  }

  async getAllEditorsGroupedBySubject(
    chiefEditorTelegramId: number
  ): Promise<{ subjectName: string; editors: string[] }[]> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const currentStage = await stageManager.getCurrentStageFast();
    if (currentStage === ProcessStage.PREPARATION) {
      throw new Error(`Действие недоступно на этапе '${ProcessStage.PREPARATION}'.`);
    }

    const subjects = await this.subjectRepo.findAll();
    const result: { subjectName: string; editors: string[] }[] = [];

    for (const sub of subjects) {
      const editors = await this.getEditorsForSubject(chiefEditorTelegramId, sub.subjectId);
      result.push({
        subjectName: sub.subjectName,
        editors: editors.map((e) => e.name),
      });
    }

    return result;
  }

  async manageEditor(
    chiefEditorTelegramId: number,
    editorTelegramId: number,
    subjectId: number,
    action: 'assign' | 'unassign'
  ): Promise<void> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const currentStage = await stageManager.getCurrentStageFast();
    if (currentStage === ProcessStage.PREPARATION) {
      throw new Error(`Действие недоступно на этапе '${ProcessStage.PREPARATION}'.`);
    }

    const editorUser = await this.userRepo.findById(editorTelegramId);
    if (!editorUser) {
      throw new Error('Пользователь (редактор) не найден.');
    }

    const subject = await this.subjectRepo.findById(subjectId);
    if (!subject) {
      throw new Error(`Предмет с ID ${subjectId} не найден.`);
    }

    if (action === 'assign') {
      try {
        await this.editorRepo.insert({ telegramId: editorTelegramId, subjectId });
      } catch (error: any) {
        if (!error.message.includes('UNIQUE constraint failed')) {
          throw error;
        }
      }
    } else if (action === 'unassign') {
      await this.editorRepo.remove(editorTelegramId, subjectId);
    } else {
      throw new Error("Недопустимое действие. Используйте 'assign' или 'unassign'.");
    }

    const remainingEdits = await this.editorRepo.findByUserId(editorTelegramId);
    const newEditorFlag = remainingEdits.length > 0 ? 1 : 0;
    await this.userRepo.update(editorTelegramId, { editor: newEditorFlag });

    try {
      if (action === 'assign') {
        await bot.api.sendMessage(
          editorTelegramId,
          `👑 *Вы утверждены редактором!*\n\nАдминистратор назначил вас проверять билеты по предмету: *${subject.subjectName}*.\n` +
          `Когда начнется этап подготовки ответов, используйте команду /editor для доступа к панели проверки.`,
          { parse_mode: 'Markdown' }
        );
      } else {
        await bot.api.sendMessage(
          editorTelegramId,
          `➖ *Изменение статуса редактора*\n\nВы были отстранены от проверки билетов по предмету: *${subject.subjectName}*.\n` +
          `Если у вас больше не осталось активных предметов для проверки, команда /editor станет недоступной.`,
          { parse_mode: 'Markdown' }
        );
      }
    } catch (pushError) {
      console.warn(`Не удалось доставить фоновое уведомление пользователю ${editorTelegramId}:`, pushError);
    }
  }

  async getRegistrationStats(
    chiefEditorTelegramId: number
  ): Promise<{ totalStudents: number; totalEditors: number }> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const totalStudents = await this.userRepo.countActiveStudents();
    const totalEditors = await this.userRepo.countActiveEditors();

    return { totalStudents, totalEditors };
  }

  async getSubjectsDetailedStats(
    chiefEditorTelegramId: number
  ): Promise<{ subjectId: number; name: string; studentsCount: number }[]> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const currentConfig = await this.processConfigRepo.findGlobalConfig();
    if (currentConfig?.currentStage === ProcessStage.PREPARATION) {
      throw new Error(`Получить статистику по количеству студентов невозможно на этапе '${ProcessStage.PREPARATION}'`);
    }

    const allSubjects = await this.subjectRepo.findAll();
    const counts = await this.registrationRepo.countStudentsGroupBySubject();
    const countsMap = new Map(counts.map((c) => [c.subjectId, c.count]));

    return allSubjects.map((s) => ({
      subjectId: s.subjectId,
      name: s.subjectName,
      studentsCount: countsMap.get(s.subjectId) || 0,
    }));
  }

  async getAllRegisteredUsers(
    chiefEditorTelegramId: number
  ): Promise<{ telegramId: number; name: string }[]> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const currentConfig = await this.processConfigRepo.findGlobalConfig();
    if (currentConfig?.currentStage === ProcessStage.PREPARATION) {
      throw new Error(`Получить список пользователей невозможно на этапе '${ProcessStage.PREPARATION}'`);
    }

    const rows = await this.userRepo.findAll();
    return rows.map((r) => ({ telegramId: r.telegramId, name: r.userName }));
  }

  async getUsersOnSubject(
    chiefEditorTelegramId: number,
    subjectId: number
  ): Promise<{ telegramId: number; userName: string }[]> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const currentConfig = await this.processConfigRepo.findGlobalConfig();
    if (currentConfig?.currentStage === ProcessStage.PREPARATION) {
      throw new Error(`Получить список пользователей невозможно на этапе '${ProcessStage.PREPARATION}'`);
    }

    const subject = await this.subjectRepo.findById(subjectId);
    if (!subject) {
      throw new Error(`Предмет с ID ${subjectId} не существует.`);
    }

    return this.registrationRepo.findUsersBySubjectId(subjectId);
  }

  async addManualUser(
    chiefEditorTelegramId: number,
    targetTelegramId: number,
    fullName: string
  ): Promise<void> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const existing = await this.userRepo.findById(targetTelegramId);
    if (existing) {
      throw new Error(`Пользователь с ID ${targetTelegramId} уже есть в базе (${existing.userName}).`);
    }

    await this.userRepo.insert({
      telegramId: targetTelegramId,
      userName: fullName.trim(),
      registeredAt: new Date().toISOString(),
      student: 0,
      editor: 0,
      chiefEditor: stageControlService.isAdmin(targetTelegramId) ? 1 : 0,
      missedDeadlines: 0,
    });
  }

  /**
   * Корректирует счётчик срывов дедлайнов студента (`missedDeadlines`) или редактора (`editorMissedDeadlines`).
   */
  async adjustUserMissedDeadlines(
    chiefEditorTelegramId: number,
    targetTelegramId: number,
    delta: number,
    role: 'student' | 'editor' = 'student'
  ): Promise<number> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const user = await this.userRepo.findById(targetTelegramId);
    if (!user) throw new Error('Пользователь не найден.');

    if (role === 'editor') {
      const nextEd = Math.max(0, (user.editorMissedDeadlines ?? 0) + delta);
      await this.userRepo.update(targetTelegramId, { editorMissedDeadlines: nextEd });
      return nextEd;
    }

    const nextValue = Math.max(0, (user.missedDeadlines ?? 0) + delta);
    await this.userRepo.update(targetTelegramId, { missedDeadlines: nextValue });
    return nextValue;
  }

  /**
   * Возвращает список студентов и редакторов с их счётчиками срывов дедлайнов.
   */
  async getStudentsMissesList(chiefEditorTelegramId: number): Promise<Array<{
    telegramId: number;
    userName: string;
    isStudent: boolean;
    isEditor: boolean;
    missedDeadlines: number;
    editorMissedDeadlines: number;
  }>> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const users = await this.userRepo.findAll();
    return users
      .filter((u) => u.student === 1 || u.editor === 1)
      .map((u) => ({
        telegramId: u.telegramId,
        userName: u.userName,
        isStudent: u.student === 1,
        isEditor: u.editor === 1,
        missedDeadlines: u.missedDeadlines ?? 0,
        editorMissedDeadlines: u.editorMissedDeadlines ?? 0,
      }))
      .sort(
        (a, b) =>
          b.missedDeadlines + b.editorMissedDeadlines - (a.missedDeadlines + a.editorMissedDeadlines) ||
          a.userName.localeCompare(b.userName)
      );
  }

  async expelStudent(
    chiefEditorTelegramId: number,
    targetTelegramId: number
  ): Promise<{ userName: string; transferredCount: number }> {
    stageControlService.assertAdmin(chiefEditorTelegramId);

    const targetUser = await this.userRepo.findById(targetTelegramId);
    if (!targetUser) {
      throw new Error('Пользователь не найден.');
    }

    const result = await db.transaction().execute(async (trx) => {
      const txTicketRepo = this.ticketRepo.withTransaction(trx);
      const txRegRepo = this.registrationRepo.withTransaction(trx);
      const txEditorRepo = this.editorRepo.withTransaction(trx);
      const txUserRepo = this.userRepo.withTransaction(trx);
      const txSubjectRepo = this.subjectRepo.withTransaction(trx);

      const allSubjects = await txSubjectRepo.findAll();
      let transferredCount = 0;
      const editorsToActivate = new Set<string>();
      const affectedSubjectIds = new Set<number>();

      for (const sub of allSubjects) {
        const tickets = await txTicketRepo.findBySubjectIdSorted(sub.subjectId);
        const subjectEditors = await txEditorRepo.findBySubjectId(sub.subjectId);
        const fallbackEditor = subjectEditors.find((e) => e.telegramId !== targetTelegramId);

        for (const t of tickets) {
          if (t.studentId !== targetTelegramId) continue;

          affectedSubjectIds.add(sub.subjectId);

          const receiverEditorId =
            t.editorId && t.editorId !== targetTelegramId
              ? t.editorId
              : fallbackEditor?.telegramId;

          if (receiverEditorId) {
            await txTicketRepo.update(t.ticketId, {
              studentId: receiverEditorId,
              status: t.status ?? TicketStatus.IN_PROGRESS,
              updatedAt: new Date().toISOString(),
            });
            editorsToActivate.add(`${receiverEditorId}:${sub.subjectId}`);
          } else {
            await txTicketRepo.update(t.ticketId, {
              studentId: null,
              updatedAt: new Date().toISOString(),
            });
          }
          transferredCount++;
        }
      }

      const oldRegs = await txRegRepo.findByUserId(targetTelegramId);
      for (const r of oldRegs) {
        await txRegRepo.remove(targetTelegramId, r.subjectId);
      }
      await txUserRepo.update(targetTelegramId, { student: 0 });

      for (const pair of editorsToActivate) {
        const [edIdStr, subIdStr] = pair.split(':');
        const edId = parseInt(edIdStr, 10);
        const subId = parseInt(subIdStr, 10);

        const existingReg = await txRegRepo.findByUserAndSubject(edId, subId);
        if (!existingReg) {
          await txRegRepo.insert({ telegramId: edId, subjectId: subId });
        }
        await txUserRepo.update(edId, { student: 1 });
      }

      const uniqueEditorIds = Array.from(
        new Set(Array.from(editorsToActivate).map((p) => parseInt(p.split(':').at(0)!, 10)))
      );

      return {
        userName: targetUser.userName,
        transferredCount,
        editorIds: uniqueEditorIds,
        affectedSubjectIds: Array.from(affectedSubjectIds),
      };
    });

    for (const subId of result.affectedSubjectIds) {
      await this.syncSubjectAssignmentsToSheet(subId);
    }

    await bot.api
      .sendMessage(
        targetTelegramId,
        `⛔ *Вы отчислены (дисквалифицированы) из подготовки билетов* решением администратора.\n\n` +
        `Все ваши билеты (${result.transferredCount} шт.) переданы редакторам. Доступ к разделу /user закрыт.`,
        { parse_mode: 'Markdown' }
      )
      .catch(() => {});

    for (const edId of result.editorIds) {
      if (edId === targetTelegramId) continue;
      await bot.api
        .sendMessage(
          edId,
          `📥 *Временное назначение билетов:*\n\n` +
          `Участник *${result.userName}* был дисквалифицирован. Его билеты по вашему предмету временно переведены на вас (доступны в меню /user) до переназначения администратором.`,
          { parse_mode: 'Markdown' }
        )
        .catch(() => {});
    }

    return {
      userName: result.userName,
      transferredCount: result.transferredCount,
    };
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

export const userManagementService = new UserManagementService();

