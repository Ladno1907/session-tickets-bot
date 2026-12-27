import { Bot } from 'grammy';
import { config } from '../config.js';
import { MyContext } from '../types/context.js';
import { TicketStatus } from '../types/entities.js';
import { checkpointRepository } from '../database/repositories/CheckpointRepo.js';
import { subjectRepository } from '../database/repositories/SubjectRepo.js';
import { ticketRepository } from '../database/repositories/TicketRepo.js';
import { userRepository } from '../database/repositories/UserRepo.js';
import { processConfigRepository } from '../database/repositories/ProcessConfigRepo.js';
import { systemSettingsRepository } from '../database/repositories/SystemSettingsRepo.js';
import { deadlineViolationRepository } from '../database/repositories/DeadlineViolationRepo.js';
import { violationsStorage } from '../storage/ViolationsStorage.js';
import { escapeMarkdown } from '../utils/format.js';

export interface DebtorSubjectInfo {
  subjectName: string;
  submitted: number;
  required: number;
  total: number;
}

export interface CheckpointDebtor {
  telegramId: number;
  userName: string;
  missedDeadlinesCount: number;
  subjects: Array<DebtorSubjectInfo>;
}

export interface EditorDebtorSubjectInfo {
  subjectId: number;
  subjectName: string;
  checkedCount: number;
  quotaCount: number;
  pendingTicketNumbers: Array<number>;
}

export interface EditorCheckpointDebtor {
  telegramId: number;
  userName: string;
  editorMissedDeadlinesCount: number;
  subjects: Array<EditorDebtorSubjectInfo>;
}

export interface TimelinePoint {
  checkpointId: number;
  index: number;
  totalPoints: number;
  deadlineAt: Date;
  editorDeadlineAt: Date;
  isEnabled: boolean;
  remindedAt?: string | null;
  processedAt?: string | null;
  editorRemindedAt?: string | null;
  editorProcessedAt?: string | null;
}

export interface DeadlineAutomationSettings {
  studentCheckpointsEnabled: boolean;
  editorDeadlinesEnabled: boolean;
  reworkEnabled: boolean;
  reworkDays: number;
  editorCheckDays: number;
  studentRemind: boolean;
  reworkRemind: boolean;
  editorRemind: boolean;
}

/**
 * Сервис управления сроками сдачи и проверки билетов:
 * - промежуточные контрольные точки студентов с равномерной нормой;
 * - умные квоты и авто-сдвигаемые дедлайны проверки для редакторов;
 * - индивидуальные таймеры на доработку билетов (`ON_REWORK`);
 * - защита от дублирования штрафов (`deadline_violations`) и ведение `data/violations.md`.
 */
export class CheckpointService {
  constructor(
    private readonly checkpointRepo = checkpointRepository,
    private readonly subjectRepo = subjectRepository,
    private readonly ticketRepo = ticketRepository,
    private readonly userRepo = userRepository,
    private readonly processConfigRepo = processConfigRepository,
    private readonly violationRepo = deadlineViolationRepository,
  ) {}

  /**
   * Возвращает текущие настройки блоков дедлайнов, сроков и напоминаний из `system_settings`.
   */
  public async getAllSettings(): Promise<DeadlineAutomationSettings> {
    const [
      studentCheckpointsEnabled,
      editorDeadlinesEnabled,
      reworkEnabled,
      rawReworkDays,
      rawEditorCheckDays,
      studentRemind,
      reworkRemind,
      editorRemind,
    ] = await Promise.all([
      systemSettingsRepository.getBoolean('deadlines.student_checkpoints_enabled', true),
      systemSettingsRepository.getBoolean('deadlines.editor_deadlines_enabled', true),
      systemSettingsRepository.getBoolean('deadlines.rework_enabled', true),
      systemSettingsRepository.get('deadlines.rework_days'),
      systemSettingsRepository.get('deadlines.editor_check_days'),
      systemSettingsRepository.getBoolean('reminders.student_enabled', true),
      systemSettingsRepository.getBoolean('reminders.rework_enabled', true),
      systemSettingsRepository.getBoolean('reminders.editor_enabled', true),
    ]);

    return {
      studentCheckpointsEnabled,
      editorDeadlinesEnabled,
      reworkEnabled,
      reworkDays: Math.max(1, Number(rawReworkDays) || 4),
      editorCheckDays: Math.max(1, Number(rawEditorCheckDays) || 3),
      studentRemind,
      reworkRemind,
      editorRemind,
    };
  }

  /**
   * Переключает булевый параметр в `system_settings`.
   */
  public async toggleBooleanSetting(key: string, defaultValue: boolean = true): Promise<boolean> {
    const current = await systemSettingsRepository.getBoolean(key, defaultValue);
    const next = !current;
    await systemSettingsRepository.setBoolean(key, next);
    return next;
  }

  /**
   * Устанавливает числовое значение дней (срок доработки или проверки редактором).
   */
  public async setDaysSetting(key: 'deadlines.rework_days' | 'deadlines.editor_check_days', days: number): Promise<void> {
    if (!Number.isInteger(days) || days < 1 || days > 60) {
      throw new Error('Укажите целое число дней от 1 до 60.');
    }
    await systemSettingsRepository.set(key, String(days));
  }

  /**
   * Формирует отсортированную шкалу промежуточных контрольных точек (студенты + редакторы).
   */
  public async getTimeline(): Promise<Array<TimelinePoint>> {
    const [checkpoints, settings] = await Promise.all([
      this.checkpointRepo.findAllSorted(),
      this.getAllSettings(),
    ]);

    const enabledPoints = checkpoints.filter((c) => c.isEnabled === 1);
    const totalEnabled = Math.max(1, enabledPoints.length);
    let enabledCounter = 0;

    return checkpoints.map((cp) => {
      const isEnabled = cp.isEnabled === 1;
      if (isEnabled) enabledCounter++;

      const stDate = new Date(cp.deadlineAt);
      const edDate = cp.editorDeadlineAt
        ? new Date(cp.editorDeadlineAt)
        : new Date(stDate.getTime() + settings.editorCheckDays * 24 * 60 * 60 * 1000);

      return {
        checkpointId: cp.checkpointId,
        index: isEnabled ? enabledCounter : 0,
        totalPoints: totalEnabled,
        deadlineAt: stDate,
        editorDeadlineAt: edDate,
        isEnabled,
        remindedAt: cp.remindedAt,
        processedAt: cp.processedAt,
        editorRemindedAt: cp.editorRemindedAt,
        editorProcessedAt: cp.editorProcessedAt,
      };
    });
  }

  /**
   * Вычисляет студентов, не выполнивших норму к контрольной точке `stepIndex` из `totalSteps`.
   */
  public async getDebtorsForStep(stepIndex: number, totalSteps: number): Promise<Array<CheckpointDebtor>> {
    const subjects = await this.subjectRepo.findAll();
    const users = await this.userRepo.findAll();
    const usersMap = new Map(users.map((u) => [u.telegramId, u]));
    const debtorsMap = new Map<number, CheckpointDebtor>();

    for (const sub of subjects) {
      const tickets = await this.ticketRepo.findBySubjectIdSorted(sub.subjectId);
      if (tickets.length === 0) continue;

      const byStudent = new Map<number, { total: number; submitted: number }>();

      for (const t of tickets) {
        if (!t.studentId) continue;
        const stat = byStudent.get(t.studentId) || { total: 0, submitted: 0 };
        stat.total++;

        if (
          t.status === TicketStatus.ON_CHECK ||
          t.status === TicketStatus.APPROVED ||
          t.status === TicketStatus.ON_REWORK
        ) {
          stat.submitted++;
        }

        byStudent.set(t.studentId, stat);
      }

      for (const [studentId, stat] of byStudent) {
        if (stat.total === 0) continue;
        const user = usersMap.get(studentId);
        if (!user || user.student !== 1) continue;

        const required = Math.ceil((stat.total * stepIndex) / totalSteps);
        if (stat.submitted < required) {
          const entry = debtorsMap.get(studentId) || {
            telegramId: studentId,
            userName: user.userName,
            missedDeadlinesCount: user.missedDeadlines ?? 0,
            subjects: [],
          };

          entry.subjects.push({
            subjectName: sub.subjectName,
            submitted: stat.submitted,
            required,
            total: stat.total,
          });

          debtorsMap.set(studentId, entry);
        }
      }
    }

    return Array.from(debtorsMap.values()).sort((a, b) => a.userName.localeCompare(b.userName));
  }

  /**
   * Вычисляет редакторов, не закрывших квоту проверки к указанному сроку `targetDeadline`.
   * В квоту попадают все сданные студентами билеты по предмету, у которых индивидуальный
   * срок проверки (`editorCheckDeadlineAt`) не превышает `targetDeadline` (защита от поздних сдач).
   */
  public async getEditorDebtorsForDeadline(targetDeadline: Date): Promise<Array<EditorCheckpointDebtor>> {
    const [subjects, users] = await Promise.all([
      this.subjectRepo.findAll(),
      this.userRepo.findAll(),
    ]);
    const usersMap = new Map(users.map((u) => [u.telegramId, u]));
    const debtorsMap = new Map<number, EditorCheckpointDebtor>();
    const cutoffMs = targetDeadline.getTime();

    for (const sub of subjects) {
      const tickets = await this.ticketRepo.findBySubjectIdSorted(sub.subjectId);
      const byEditor = new Map<number, { quota: number; checked: number; pendingNums: Array<number> }>();

      for (const t of tickets) {
        if (!t.editorId) continue;

        const isSubmitted =
          t.status === TicketStatus.ON_CHECK ||
          t.status === TicketStatus.APPROVED ||
          t.status === TicketStatus.ON_REWORK;

        if (!isSubmitted) continue;

        if (t.editorCheckDeadlineAt) {
          const ticketEdMs = new Date(t.editorCheckDeadlineAt).getTime();
          if (!isNaN(ticketEdMs) && ticketEdMs > cutoffMs) {
            continue;
          }
        }

        const stat = byEditor.get(t.editorId) || { quota: 0, checked: 0, pendingNums: [] };
        stat.quota++;

        if (t.status === TicketStatus.APPROVED || t.status === TicketStatus.ON_REWORK) {
          stat.checked++;
        } else if (t.status === TicketStatus.ON_CHECK) {
          stat.pendingNums.push(t.ticketNumber);
        }

        byEditor.set(t.editorId, stat);
      }

      for (const [editorId, stat] of byEditor) {
        if (stat.pendingNums.length === 0) continue;
        const user = usersMap.get(editorId);
        if (!user || user.editor !== 1) continue;

        const entry = debtorsMap.get(editorId) || {
          telegramId: editorId,
          userName: user.userName,
          editorMissedDeadlinesCount: user.editorMissedDeadlines ?? 0,
          subjects: [],
        };

        entry.subjects.push({
          subjectId: sub.subjectId,
          subjectName: sub.subjectName,
          checkedCount: stat.checked,
          quotaCount: stat.quota,
          pendingTicketNumbers: stat.pendingNums.sort((a, b) => a - b),
        });

        debtorsMap.set(editorId, entry);
      }
    }

    return Array.from(debtorsMap.values()).sort((a, b) => a.userName.localeCompare(b.userName));
  }

  /**
   * Возвращает ближайшую активную (включённую и необработанную) контрольную точку и её должников.
   */
  public async getNextActiveCheckpointStatus(): Promise<{
    point: TimelinePoint | null;
    debtors: Array<CheckpointDebtor>;
  }> {
    const timeline = await this.getTimeline();
    const active = timeline.filter((p) => p.isEnabled);
    const nextPoint = active.find((p) => !p.processedAt) || active.at(-1) || null;

    if (!nextPoint) {
      return { point: null, debtors: [] };
    }

    const debtors = await this.getDebtorsForStep(nextPoint.index, nextPoint.totalPoints);
    return { point: nextPoint, debtors };
  }

  /**
   * Запускается из `StageManager` каждую минуту: проверяет дедлайны и напоминания
   * для промежуточных точек студентов, таймеров доработки (`ON_REWORK`) и квот редакторов.
   */
  public async processCheckpoints(bot: Bot<MyContext>): Promise<void> {
    const settings = await this.getAllSettings();
    const now = new Date();

    if (settings.studentCheckpointsEnabled) {
      await this.processStudentCheckpoints(bot, settings, now);
    }

    if (settings.reworkEnabled) {
      await this.processReworkDeadlines(bot, settings, now);
    }

    if (settings.editorDeadlinesEnabled) {
      await this.processEditorDeadlines(bot, settings, now);
    }
  }

  private async processStudentCheckpoints(
    bot: Bot<MyContext>,
    settings: DeadlineAutomationSettings,
    now: Date
  ): Promise<void> {
    const timeline = await this.getTimeline();
    const activePoints = timeline.filter((p) => p.isEnabled);
    if (activePoints.length === 0) return;

    for (const point of activePoints) {
      const timeLeftMs = point.deadlineAt.getTime() - now.getTime();
      const dateStr = this.formatMsk(point.deadlineAt);

      if (timeLeftMs <= 0 && !point.processedAt) {
        const debtors = await this.getDebtorsForStep(point.index, point.totalPoints);
        await this.checkpointRepo.update(point.checkpointId, {
          processedAt: now.toISOString(),
          ...(point.remindedAt ? {} : { remindedAt: now.toISOString() }),
        });

        for (const d of debtors) {
          const isNew = await this.violationRepo.recordOnce({
            userId: d.telegramId,
            violationKey: `st_cp:${point.checkpointId}`,
            role: 'student',
            reason: `Пропущен промежуточный дедлайн №${point.index} (${dateStr} МСК)`,
          });

          if (!isNew) continue;

          await this.userRepo.incrementMissedDeadlines([d.telegramId]);
          const newMisses = d.missedDeadlinesCount + 1;
          const details = d.subjects
            .map((s) => `• *${escapeMarkdown(s.subjectName)}*: сдано *${s.submitted}* из *${s.required}* (всего ${s.total})`)
            .join('\n');

          await violationsStorage.appendViolation({
            telegramId: d.telegramId,
            userName: d.userName,
            role: 'student',
            reason: `Пропущен промежуточный дедлайн №${point.index} (${dateStr} МСК)`,
            details,
            totalViolationsCount: newMisses,
          });

          const msg =
            `🚨 *Пропущен промежуточный дедлайн №${point.index} (${dateStr} МСК)!*\n\n` +
            `Вы не успели сдать необходимый минимум билетов:\n${details}\n\n` +
            `⚠️ Всего срывов дедлайнов: *${newMisses}*.\n` +
            `_Напоминаем: за второй срыв следует отчисление._`;

          await bot.api.sendMessage(d.telegramId, msg, { parse_mode: 'Markdown' }).catch(() => {});
          await new Promise((r) => setTimeout(r, config.delayMs));
        }

        const adminReport =
          debtors.length === 0
            ? `✅ *Студенческий дедлайн №${point.index} (${dateStr} МСК) завершён!*\nВсе студенты выполнили норму.`
            : `📊 *Итоги студенческого дедлайна №${point.index} (${dateStr} МСК):*\n` +
              `Начислен срыв (*${debtors.length}* чел.):\n\n` +
              debtors
                .map((d, i) => {
                  const subStr = d.subjects.map((s) => `${s.subjectName}: ${s.submitted}/${s.required}`).join(', ');
                  return `${i + 1}. *${escapeMarkdown(d.userName)}* (срывов: *${d.missedDeadlinesCount + 1}*) — _${escapeMarkdown(subStr)}_`;
                })
                .join('\n');

        for (const adminId of config.chiefEditorIds) {
          await bot.api.sendMessage(adminId, adminReport, { parse_mode: 'Markdown' }).catch(() => {});
          await new Promise((r) => setTimeout(r, config.delayMs));
        }
      } else if (settings.studentRemind && timeLeftMs > 0) {
        const triggeredHour = this.getTriggeredReminderHour(point.remindedAt, timeLeftMs, config.studentReminderHoursList);
        if (triggeredHour !== null) {
          const updatedHours = this.mergeReminderHours(point.remindedAt, timeLeftMs, config.studentReminderHoursList);
          await this.checkpointRepo.update(point.checkpointId, { remindedAt: updatedHours });

          const [debtors, allUsers] = await Promise.all([
            this.getDebtorsForStep(point.index, point.totalPoints),
            this.userRepo.findAll(),
          ]);
          const mutedSet = new Set(allUsers.filter((u) => u.remindersEnabled === 0).map((u) => u.telegramId));
          const isUrgent = triggeredHour <= 6;

          for (const d of debtors) {
            if (mutedSet.has(d.telegramId)) continue;
            const details = d.subjects
              .map((s) => `• *${escapeMarkdown(s.subjectName)}*: сдано *${s.submitted}*, нужно к дедлайну — *${s.required}*`)
              .join('\n');

            const header = isUrgent
              ? `🔥 *СРОЧНО! До дедлайна №${point.index} (${dateStr} МСК) осталось меньше ${triggeredHour} ч.!*\n\n`
              : `⏰ *Напоминание о дедлайне №${point.index} (${dateStr} МСК)!*\n\n`;

            const msg =
              header +
              `У вас ещё не закрыта норма по следующим предметам:\n${details}\n\n` +
              `📤 Загрузите решения в меню /user, чтобы не получить срыв дедлайна.`;

            await bot.api.sendMessage(d.telegramId, msg, { parse_mode: 'Markdown' }).catch(() => {});
            await new Promise((r) => setTimeout(r, config.delayMs));
          }
        }
      }
    }
  }

  private async processReworkDeadlines(
    bot: Bot<MyContext>,
    settings: DeadlineAutomationSettings,
    now: Date
  ): Promise<void> {
    const [subjects, users] = await Promise.all([
      this.subjectRepo.findAll(),
      this.userRepo.findAll(),
    ]);
    const usersMap = new Map(users.map((u) => [u.telegramId, u]));

    for (const sub of subjects) {
      const tickets = await this.ticketRepo.findBySubjectIdSorted(sub.subjectId);
      for (const t of tickets) {
        if (t.status !== TicketStatus.ON_REWORK || !t.reworkDeadlineAt || !t.studentId) continue;

        const deadline = new Date(t.reworkDeadlineAt);
        const timeLeftMs = deadline.getTime() - now.getTime();
        const dateStr = this.formatMsk(deadline);
        const student = usersMap.get(t.studentId);
        if (!student || student.student !== 1) continue;

        if (timeLeftMs <= 0) {
          const vKey = `st_rework:${t.ticketId}:v${t.fileVersion ?? 1}`;
          const isNew = await this.violationRepo.recordOnce({
            userId: student.telegramId,
            violationKey: vKey,
            role: 'student',
            reason: `Просрочена доработка билета №${t.ticketNumber} (${sub.subjectName}) до ${dateStr} МСК`,
          });

          if (!isNew) continue;

          await this.userRepo.incrementMissedDeadlines([student.telegramId]);
          const newMisses = (student.missedDeadlines ?? 0) + 1;

          await violationsStorage.appendViolation({
            telegramId: student.telegramId,
            userName: student.userName,
            role: 'student',
            reason: `Просрочена доработка билета №${t.ticketNumber} (${sub.subjectName})`,
            details: `- **Предмет:** ${sub.subjectName}\n- **Билет:** №${t.ticketNumber} (срок доработки был до ${dateStr} МСК)`,
            totalViolationsCount: newMisses,
          });

          const msg =
            `🚨 *Просрочен срок доработки по билету №${t.ticketNumber} (${escapeMarkdown(sub.subjectName)})!*\n\n` +
            `Срок сдачи исправления истёк *${dateStr} МСК*.\n` +
            `Билет остаётся закреплённым за вами — пожалуйста, доделайте и загрузите его в /user.\n\n` +
            `⚠️ Всего срывов дедлайнов: *${newMisses}* (за второй срыв — отчисление).`;

          await bot.api.sendMessage(student.telegramId, msg, { parse_mode: 'Markdown' }).catch(() => {});

          for (const adminId of config.chiefEditorIds) {
            await bot.api
              .sendMessage(
                adminId,
                `⚠️ *Срыв доработки:* студент *${escapeMarkdown(student.userName)}* просрочил билет *№${t.ticketNumber}* (${escapeMarkdown(sub.subjectName)}). Срывов: *${newMisses}*.`,
                { parse_mode: 'Markdown' }
              )
              .catch(() => {});
          }
        } else if (settings.reworkRemind && student.remindersEnabled !== 0) {
          const triggeredHour = this.getTriggeredReminderHour(t.reworkRemindedAt, timeLeftMs, config.reworkReminderHoursList);
          if (triggeredHour !== null) {
            const updatedHours = this.mergeReminderHours(t.reworkRemindedAt, timeLeftMs, config.reworkReminderHoursList);
            await this.ticketRepo.update(t.ticketId, { reworkRemindedAt: updatedHours });

            const msg =
              `⏰ *Напоминание о доработке!*\n\n` +
              `До истечения срока исправления билета *№${t.ticketNumber}* (${escapeMarkdown(sub.subjectName)}) осталось меньше *${triggeredHour} ч.* (дедлайн: *${dateStr} МСК*).\n` +
              `📤 Загрузите исправленный файл в меню /user.`;

            await bot.api.sendMessage(student.telegramId, msg, { parse_mode: 'Markdown' }).catch(() => {});
          }
        }
      }
    }
  }

  private async processEditorDeadlines(
    bot: Bot<MyContext>,
    settings: DeadlineAutomationSettings,
    now: Date
  ): Promise<void> {
    const timeline = await this.getTimeline();
    const activePoints = timeline.filter((p) => p.isEnabled);

    for (const point of activePoints) {
      const timeLeftMs = point.editorDeadlineAt.getTime() - now.getTime();
      const dateStr = this.formatMsk(point.editorDeadlineAt);

      if (timeLeftMs <= 0 && !point.editorProcessedAt) {
        const debtors = await this.getEditorDebtorsForDeadline(point.editorDeadlineAt);
        await this.checkpointRepo.update(point.checkpointId, {
          editorProcessedAt: now.toISOString(),
          ...(point.editorRemindedAt ? {} : { editorRemindedAt: now.toISOString() }),
        });

        await this.applyEditorViolations(
          bot,
          debtors,
          `ed_cp:${point.checkpointId}`,
          `Не закрыта квота проверки к промежуточному дедлайну №${point.index} (${dateStr} МСК)`,
          dateStr
        );
      } else if (settings.editorRemind && timeLeftMs > 0) {
        const triggeredHour = this.getTriggeredReminderHour(point.editorRemindedAt, timeLeftMs, config.editorReminderHoursList);
        if (triggeredHour !== null) {
          const updatedHours = this.mergeReminderHours(point.editorRemindedAt, timeLeftMs, config.editorReminderHoursList);
          await this.checkpointRepo.update(point.checkpointId, { editorRemindedAt: updatedHours });

          const [debtors, allUsers] = await Promise.all([
            this.getEditorDebtorsForDeadline(point.editorDeadlineAt),
            this.userRepo.findAll(),
          ]);
          const mutedSet = new Set(allUsers.filter((u) => u.remindersEnabled === 0).map((u) => u.telegramId));
          for (const d of debtors) {
            if (mutedSet.has(d.telegramId)) continue;
            const details = d.subjects
              .map((s) => `• *${escapeMarkdown(s.subjectName)}*: проверено *${s.checkedCount}* из *${s.quotaCount}* (ожидают: № ${s.pendingTicketNumbers.join(', ')})`)
              .join('\n');

            const msg =
              `⏰ *Напоминание редактору о проверке (Этап №${point.index})!*\n\n` +
              `До дедлайна проверки (*${dateStr} МСК*) осталось меньше *${triggeredHour} ч.*:\n${details}\n\n` +
              `👑 Проверьте билеты в меню /editor.`;

            await bot.api.sendMessage(d.telegramId, msg, { parse_mode: 'Markdown' }).catch(() => {});
          }
        }
      }
    }

    // Финальный дедлайн редакторов (editorEnd)
    const cfg = await this.processConfigRepo.findGlobalConfig();
    if (cfg?.editorEnd) {
      const finalEdDate = new Date(cfg.editorEnd);
      const timeLeftMs = finalEdDate.getTime() - now.getTime();
      const dateStr = this.formatMsk(finalEdDate);

      if (timeLeftMs <= 0) {
        const debtors = await this.getEditorDebtorsForDeadline(finalEdDate);
        await this.applyEditorViolations(
          bot,
          debtors,
          `ed_final:${cfg.editorEnd.slice(0, 10)}`,
          `Не завершена финальная проверка билетов к ${dateStr} МСК`,
          dateStr
        );
      } else if (settings.editorRemind) {
        const remindedRaw = await systemSettingsRepository.get('deadlines.editor_final_reminded');
        const triggeredHour = this.getTriggeredReminderHour(remindedRaw, timeLeftMs, config.editorReminderHoursList);
        if (triggeredHour !== null) {
          const updatedHours = this.mergeReminderHours(remindedRaw, timeLeftMs, config.editorReminderHoursList);
          await systemSettingsRepository.set('deadlines.editor_final_reminded', updatedHours);

          const [debtors, allUsers] = await Promise.all([
            this.getEditorDebtorsForDeadline(finalEdDate),
            this.userRepo.findAll(),
          ]);
          const mutedSet = new Set(allUsers.filter((u) => u.remindersEnabled === 0).map((u) => u.telegramId));
          for (const d of debtors) {
            if (mutedSet.has(d.telegramId)) continue;
            const details = d.subjects
              .map((s) => `• *${escapeMarkdown(s.subjectName)}*: проверено *${s.checkedCount}* из *${s.quotaCount}* (ожидают: № ${s.pendingTicketNumbers.join(', ')})`)
              .join('\n');

            const msg =
              `🔥 *Напоминание о финальном дедлайне редактора (${dateStr} МСК)!*\n\n` +
              `Осталось меньше *${triggeredHour} ч.*, непроверенные билеты:\n${details}\n\n` +
              `👑 Завершите проверку в меню /editor.`;

            await bot.api.sendMessage(d.telegramId, msg, { parse_mode: 'Markdown' }).catch(() => {});
          }
        }
      }
    }
  }

  private async applyEditorViolations(
    bot: Bot<MyContext>,
    debtors: Array<EditorCheckpointDebtor>,
    keyPrefix: string,
    reason: string,
    dateStr: string
  ): Promise<void> {
    for (const d of debtors) {
      const isNew = await this.violationRepo.recordOnce({
        userId: d.telegramId,
        violationKey: keyPrefix,
        role: 'editor',
        reason,
      });

      if (!isNew) continue;

      await this.userRepo.incrementEditorMissedDeadlines(d.telegramId);
      const newMisses = d.editorMissedDeadlinesCount + 1;
      const details = d.subjects
        .map((s) => `• *${escapeMarkdown(s.subjectName)}*: проверено *${s.checkedCount}* из *${s.quotaCount}* (не проверены № ${s.pendingTicketNumbers.join(', ')})`)
        .join('\n');

      await violationsStorage.appendViolation({
        telegramId: d.telegramId,
        userName: d.userName,
        role: 'editor',
        reason,
        details,
        totalViolationsCount: newMisses,
      });

      const msg =
        `🚨 *Срыв дедлайна проверки редактора (${dateStr} МСК)!*\n\n` +
        `${reason}:\n${details}\n\n` +
        `⚠️ Всего редакторских срывов: *${newMisses}*. Пожалуйста, проверьте зависшие билеты в /editor.`;

      await bot.api.sendMessage(d.telegramId, msg, { parse_mode: 'Markdown' }).catch(() => {});

      for (const adminId of config.chiefEditorIds) {
        await bot.api
          .sendMessage(
            adminId,
            `🚨 *Срыв дедлайна редактора:* *${escapeMarkdown(d.userName)}* (срывов: *${newMisses}*)\n${details}`,
            { parse_mode: 'Markdown' }
          )
          .catch(() => {});
      }
    }
  }

  private getTriggeredReminderHour(
    remindedAtRaw: string | null | undefined,
    timeLeftMs: number,
    hoursList: Array<number>
  ): number | null {
    const sentHours = new Set(
      (remindedAtRaw || '')
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => !isNaN(n) && n > 0)
    );

    const passed = hoursList.filter((h) => timeLeftMs <= h * 60 * 60 * 1000);
    const triggered = passed.at(-1);
    if (triggered === undefined || sentHours.has(triggered)) return null;
    return triggered;
  }

  private mergeReminderHours(
    remindedAtRaw: string | null | undefined,
    timeLeftMs: number,
    hoursList: Array<number>
  ): string {
    const sentHours = new Set(
      (remindedAtRaw || '')
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => !isNaN(n) && n > 0)
    );
    hoursList
      .filter((h) => timeLeftMs <= h * 60 * 60 * 1000)
      .forEach((h) => sentHours.add(h));
    return Array.from(sentHours).join(',');
  }

  private formatMsk(d: Date): string {
    return d.toLocaleString('ru-RU', {
      timeZone: 'Europe/Moscow',
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  /**
   * Совместимый хелпер настроек чекпоинтов для экранов и StageControlService.
   */
  public async getSettings(): Promise<{ autoRemind: boolean; autoPenalize: boolean }> {
    const all = await this.getAllSettings();
    return {
      autoRemind: all.studentRemind,
      autoPenalize: all.studentCheckpointsEnabled,
    };
  }

  /**
   * Переключает базовые настройки чекпоинтов.
   */
  public async toggleSetting(key: 'autoRemind' | 'autoPenalize'): Promise<{ autoRemind: boolean; autoPenalize: boolean }> {
    if (key === 'autoRemind') {
      await this.toggleBooleanSetting('reminders.student_enabled', true);
    } else {
      await this.toggleBooleanSetting('deadlines.student_checkpoints_enabled', true);
    }
    return this.getSettings();
  }
}

export const checkpointService = new CheckpointService();

