import { db } from '../database/client.js';
import { config } from '../config.js';
import { bot } from '../bot.js';
import { ticketFileStorage } from '../storage/TicketFileStorage.js';

import { userRepository } from '../database/repositories/UserRepo.js';
import { registrationRepository } from '../database/repositories/RegistrationRepo.js';
import { editorRequestRepository } from '../database/repositories/EditorRequestRepo.js';
import { ticketRepository } from '../database/repositories/TicketRepo.js';
import { ticketViewRepository } from '../database/repositories/TicketViewRepo.js';
import { subjectRepository } from '../database/repositories/SubjectRepo.js';
import { stageManager } from '../managers/StageManager.js';
import { ticketSheetRepository } from '../database/sheetRepositories/TicketSheetRepository.js';
import { systemSettingsRepository } from '../database/repositories/SystemSettingsRepo.js';

import { ProcessStage, User, TicketStatus } from '../types/entities.js';
import type { TicketWithSubjectView } from '../database/repositories/TicketViewRepo.js';

/**
 * Сервис бизнес-логики Студента (участника подготовки билетов).
 * Управляет первичной регистрацией по ФИО, выбором предметов, подачей заявок в редакторы,
 * просмотром назначенных билетов и отправкой файлов решений.
 */
export class StudentService {
  constructor(
    private readonly userRepo = userRepository,
    private readonly registrationRepo = registrationRepository,
    private readonly editorRequestRepo = editorRequestRepository,
    private readonly ticketRepo = ticketRepository,
    private readonly ticketViewRepo = ticketViewRepository,
    private readonly subjectRepo = subjectRepository,
    private readonly ticketSheetRepo = ticketSheetRepository,
  ) {}

  // =========================================================================
  // ПРОФИЛЬ И ПЕРВИЧНАЯ РЕГИСТРАЦИЯ
  // =========================================================================

  /**
   * Возвращает список всех зарегистрированных пользователей.
   */
  async getAllUsers(): Promise<User[]> {
    return this.userRepo.findAll();
  }

  /**
   * Находит профиль пользователя по его Telegram ID.
   */
  async getUserById(telegramId: number): Promise<User | null> {
    const userRow = await this.userRepo.findById(telegramId);
    if (!userRow) return null;

    return {
      telegramId: userRow.telegramId,
      userName: userRow.userName,
      registeredAt: userRow.registeredAt,
      student: userRow.student,
      editor: userRow.editor,
      chiefEditor: userRow.chiefEditor,
      missedDeadlines: userRow.missedDeadlines ?? 0,
      editorMissedDeadlines: userRow.editorMissedDeadlines ?? 0,
      remindersEnabled: (userRow.remindersEnabled ?? 1) as 0 | 1,
    };
  }

  /**
   * Регистрирует нового пользователя по ФИО на этапе `REGISTRATION`
   * (изначально `student = 0` до выбора предметов).
   */
  async registerUser(telegramId: number, name: string): Promise<void> {
    const currentStage = await stageManager.getCurrentStageFast();
    if (currentStage !== ProcessStage.REGISTRATION) {
      throw new Error(`Регистрация возможна только на этапе '${ProcessStage.REGISTRATION}', текущий этап: '${currentStage}'`);
    }

    const existingUser = await this.userRepo.findById(telegramId);
    if (existingUser) {
      throw new Error('Пользователь уже зарегистрирован.');
    }

    const isChiefEditor = config.chiefEditorIds.includes(telegramId) ? 1 : 0;

    const newUser: User = {
      telegramId,
      userName: name,
      registeredAt: new Date().toISOString(),
      student: 0,
      editor: 0,
      chiefEditor: isChiefEditor,
      missedDeadlines: 0,
      editorMissedDeadlines: 0,
      remindersEnabled: 1,
    };

    await this.userRepo.insert(newUser);
  }

  // =========================================================================
  // ВЫБОР ПРЕДМЕТОВ И ЗАЯВКИ В РЕДАКТОРЫ (ЭТАП REGISTRATION)
  // =========================================================================

  /**
   * Возвращает список всех доступных учебных предметов.
   */
  async getAllSubjects(): Promise<{ subjectId: number; subjectName: string }[]> {
    return this.subjectRepo.findAll();
  }

  /**
   * Возвращает список предметов, выбранных студентом для подготовки билетов.
   */
  async getSelectedSubjectsForPreparation(telegramId: number): Promise<{ id: number; name: string }[]> {
    const currentStage = await stageManager.getCurrentStageFast();
    if (currentStage !== ProcessStage.REGISTRATION) {
      throw new Error(`Получение списка предметов возможно только на этапе '${ProcessStage.REGISTRATION}', текущий этап: '${currentStage}'`);
    }

    const user = await this.userRepo.findById(telegramId);
    if (!user) {
      throw new Error('Пользователь не найден.');
    }

    const registrationRecords = await this.registrationRepo.findByUserId(telegramId);
    const subjectIds = registrationRecords.map((reg) => reg.subjectId);
    if (subjectIds.length === 0) return [];

    const subjects = await this.subjectRepo.findByIds(subjectIds);
    return subjects.map((s) => ({ id: s.subjectId, name: s.subjectName }));
  }

  /**
   * Возвращает список предметов, на которые пользователь подал заявку в редакторы.
   */
  async getRequestedEditorSubjects(telegramId: number): Promise<{ id: number; name: string }[]> {
    const currentStage = await stageManager.getCurrentStageFast();
    if (currentStage !== ProcessStage.REGISTRATION) {
      throw new Error(`Получение списка заявок возможно только на этапе '${ProcessStage.REGISTRATION}', текущий этап: '${currentStage}'`);
    }

    const user = await this.userRepo.findById(telegramId);
    if (!user) {
      throw new Error('Пользователь не найден.');
    }

    const requestRecords = await this.editorRequestRepo.findByUserId(telegramId);
    const subjectIds = requestRecords.map((req) => req.subjectId);
    if (subjectIds.length === 0) return [];

    const subjects = await this.subjectRepo.findByIds(subjectIds);
    return subjects.map((s) => ({ id: s.subjectId, name: s.subjectName }));
  }

  /**
   * Синхронизирует выбранные студентом предметы подготовки
   * и обновляет флаг `users.student` (`1` если > 0, иначе `0`).
   */
  async selectSubjectsForPreparation(telegramId: number, subjectIds: number[]): Promise<void> {
    const currentStage = await stageManager.getCurrentStageFast();
    if (currentStage !== ProcessStage.REGISTRATION) {
      throw new Error(`Выбор предметов возможен только на этапе '${ProcessStage.REGISTRATION}', текущий этап: '${currentStage}'`);
    }

    const user = await this.userRepo.findById(telegramId);
    if (!user) {
      throw new Error('Пользователь не найден.');
    }

    const currentRegistrations = await this.registrationRepo.findByUserId(telegramId);
    const currentSubjectIds = new Set(currentRegistrations.map((reg) => reg.subjectId));

    const idsToDelete = currentSubjectIds.size > 0
      ? Array.from(currentSubjectIds).filter((id) => !subjectIds.includes(id))
      : [];
    const idsToInsert = subjectIds.filter((id) => !currentSubjectIds.has(id));

    const finalSubjectsCount = currentSubjectIds.size - idsToDelete.length + idsToInsert.length;
    const isStudentStatus: 0 | 1 = finalSubjectsCount > 0 ? 1 : 0;

    await db.transaction().execute(async (trx) => {
      const trxRegistrationRepo = this.registrationRepo.withTransaction(trx);
      const trxUserRepo = this.userRepo.withTransaction(trx);
      const trxSubjectRepo = this.subjectRepo.withTransaction(trx);

      if (idsToDelete.length > 0) {
        await trxRegistrationRepo.removeAllByUserIdAndSubjectIds(telegramId, idsToDelete);
      }

      for (const subjectId of idsToInsert) {
        const subject = await trxSubjectRepo.findById(subjectId);
        if (!subject) {
          throw new Error(`Предмет с ID ${subjectId} не найден.`);
        }
        await trxRegistrationRepo.insert({ telegramId, subjectId });
      }

      await trxUserRepo.update(telegramId, { student: isStudentStatus });
    });
  }

  /**
   * Синхронизирует список предметов, по которым пользователь хочет стать редактором.
   */
  async expressDesireToBeEditor(telegramId: number, subjectIds: number[]): Promise<void> {
    const currentStage = await stageManager.getCurrentStageFast();
    if (currentStage !== ProcessStage.REGISTRATION) {
      throw new Error(`Желание стать редактором возможно только на этапе '${ProcessStage.REGISTRATION}', текущий этап: '${currentStage}'`);
    }

    const user = await this.userRepo.findById(telegramId);
    if (!user) {
      throw new Error('Пользователь не найден.');
    }

    const currentRequests = await this.editorRequestRepo.findByUserId(telegramId);
    const currentSubjectIds = new Set(currentRequests.map((req) => req.subjectId));

    const idsToDelete = currentSubjectIds.size > 0
      ? Array.from(currentSubjectIds).filter((id) => !subjectIds.includes(id))
      : [];
    const idsToInsert = subjectIds.filter((id) => !currentSubjectIds.has(id));

    await db.transaction().execute(async (trx) => {
      const trxEditorRequestRepo = this.editorRequestRepo.withTransaction(trx);
      const trxSubjectRepo = this.subjectRepo.withTransaction(trx);

      if (idsToDelete.length > 0) {
        await trxEditorRequestRepo.removeAllByUserIdAndSubjectIds(telegramId, idsToDelete);
      }

      for (const subjectId of idsToInsert) {
        const subject = await trxSubjectRepo.findById(subjectId);
        if (!subject) {
          throw new Error(`Предмет с ID ${subjectId} не найден.`);
        }
        await trxEditorRequestRepo.insert({ telegramId, subjectId });
      }
    });
  }

  // =========================================================================
  // СДАЧА И ПРОСМОТР БИЛЕТОВ (ЭТАПЫ TICKETING И FINISHED)
  // =========================================================================

  /**
   * Возвращает все билеты, назначенные студенту по его зарегистрированным предметам.
   */
  async getTicketsForStudent(telegramId: number): Promise<TicketWithSubjectView[]> {
    const currentStage = await stageManager.getCurrentStageFast();
    if (currentStage !== ProcessStage.TICKETING && currentStage !== ProcessStage.FINISHED) {
      throw new Error(`Просмотр билетов возможен только на этапах '${ProcessStage.TICKETING}' или '${ProcessStage.FINISHED}', текущий этап: '${currentStage}'`);
    }

    const user = await this.userRepo.findById(telegramId);
    if (!user) {
      throw new Error('Пользователь не найден.');
    }

    if (user.student !== 1) {
      throw new Error('Пользователь не является студентом.');
    }

    const registrations = await this.registrationRepo.findByUserId(telegramId);
    const registeredSubjectIds = registrations.map((reg) => reg.subjectId);
    if (registeredSubjectIds.length === 0) return [];

    return this.ticketViewRepo.findByStudentIdAndSubjectIds(telegramId, registeredSubjectIds);
  }

  /**
   * Валидирует файл решения студента, скачивает его с серверов Telegram на диск,
   * переводит билет в статус `ON_CHECK` и окрашивает ячейку в Google Sheets в серый цвет.
   */
  async submitTicketWithTelegramDocument(params: {
    studentTelegramId: number;
    ticketId: number;
    fileId: string;
    fileName?: string;
    fileSize?: number;
    comment?: string;
  }): Promise<{ version: number; subjectName: string; ticketNumber: number }> {
    if (params.fileSize && params.fileSize > 20 * 1024 * 1024) {
      throw new Error('Файл слишком большой (максимум 20 МБ). Сожмите его и отправьте снова.');
    }

    const ext = ticketFileStorage.validateFileExtension(params.fileName);

    const currentStage = await stageManager.getCurrentStageFast();
    if (currentStage !== ProcessStage.TICKETING && currentStage !== ProcessStage.FINISHED) {
      throw new Error('Отправка билета возможна только на этапе подготовки.');
    }

    const ticket = await this.ticketRepo.findById(params.ticketId);
    if (!ticket || ticket.studentId !== params.studentTelegramId) {
      throw new Error('Билет не найден или не назначен вам.');
    }

    const subject = await this.subjectRepo.findById(ticket.subjectId);
    const subjectName = subject?.subjectName || '';
    const newFileVersion = (ticket.fileVersion ?? 0) + 1;

    await ticketFileStorage.saveTelegramDocument(
      bot.api,
      params.fileId,
      subjectName,
      ticket.ticketNumber,
      newFileVersion
    );

    const rawCheckDays = await systemSettingsRepository.get('deadlines.editor_check_days');
    const editorCheckDays = Math.max(1, Number(rawCheckDays) || 3);
    const checkDeadline = new Date(Date.now() + editorCheckDays * 24 * 60 * 60 * 1000);
    checkDeadline.setUTCHours(20, 0, 0, 0); // 23:00 МСК

    await this.ticketRepo.update(params.ticketId, {
      status: TicketStatus.ON_CHECK,
      updatedAt: new Date().toISOString(),
      ...(params.comment !== undefined && { studentComment: params.comment }),
      fileVersion: newFileVersion,
      fileExtension: ext,
      reworkDeadlineAt: null,
      reworkRemindedAt: null,
      editorCheckDeadlineAt: checkDeadline.toISOString(),
    });

    if (subject) {
      await this.ticketSheetRepo
        .updateTicketCellColor(subject.subjectName, ticket.ticketNumber, TicketStatus.ON_CHECK)
        .catch((err) => console.error('Ошибка покраски ячейки в Sheets:', err));
    }

    return {
      version: newFileVersion,
      subjectName,
      ticketNumber: ticket.ticketNumber,
    };
  }

  /**
   * Переключает личный тумблер напоминаний о дедлайнах (`reminders_enabled`) для пользователя.
   */
  async toggleUserReminders(telegramId: number): Promise<boolean> {
    const user = await this.userRepo.findById(telegramId);
    if (!user) throw new Error('Пользователь не найден.');
    const nextVal: 0 | 1 = (user.remindersEnabled ?? 1) === 1 ? 0 : 1;
    await this.userRepo.update(telegramId, { remindersEnabled: nextVal });
    return nextVal === 1;
  }
}

export const studentService = new StudentService();
