import { existsSync } from 'node:fs';
import { db } from '../database/client.js';
import { bot } from '../bot.js';
import { config } from '../config.js';
import { ProcessConfig, ProcessStage } from '../types/entities.js';
import { stageManager } from '../managers/StageManager.js';
import { messageManager } from '../managers/MessageManager.js';
import { userRepository } from '../database/repositories/UserRepo.js';
import { processConfigRepository } from '../database/repositories/ProcessConfigRepo.js';
import { checkpointRepository } from '../database/repositories/CheckpointRepo.js';
import { violationsStorage } from '../storage/ViolationsStorage.js';
import {
  checkpointService,
  type TimelinePoint,
  type CheckpointDebtor,
  type DeadlineAutomationSettings,
} from './CheckpointService.js';

/**
 * Сервис управления правами администраторов, дедлайнами этапов,
 * переключением стадий жизненного цикла и промежуточными чекпоинтами.
 */
export class StageControlService {
  constructor(
    private readonly userRepo = userRepository,
    private readonly processConfigRepo = processConfigRepository,
  ) {}

  public isAdmin(telegramId: number): boolean {
    return config.chiefEditorIds.includes(telegramId);
  }

  public assertAdmin(telegramId: number): void {
    if (!this.isAdmin(telegramId)) {
      throw new Error('Доступ запрещен. Пользователь не является главным редактором.');
    }
  }

  async syncChiefEditors(configIds: number[]): Promise<void> {
    await db.transaction().execute(async (trx) => {
      const trxUserRepo = this.userRepo.withTransaction(trx);

      await trxUserRepo.updateAll({ chiefEditor: 1 }, { chiefEditor: 0 });

      if (configIds.length > 0) {
        await trxUserRepo.updateByIds(configIds, { chiefEditor: 1 });
      }
    });
  }

  async getDeadlines(
    chiefEditorTelegramId: number
  ): Promise<{ registrationEnd?: string; distributionEnd?: string; ticketingEnd?: string; editorEnd?: string | null } | null> {
    this.assertAdmin(chiefEditorTelegramId);

    const cfg = await this.processConfigRepo.findGlobalConfig();
    if (!cfg) return null;

    return {
      registrationEnd: cfg.registrationEnd,
      distributionEnd: cfg.distributionEnd,
      ticketingEnd: cfg.ticketingEnd,
      editorEnd: cfg.editorEnd,
    };
  }

  async setDeadlines(
    chiefEditorTelegramId: number,
    deadlines: Partial<Pick<ProcessConfig, 'registrationEnd' | 'distributionEnd' | 'ticketingEnd' | 'editorEnd'>>
  ): Promise<void> {
    this.assertAdmin(chiefEditorTelegramId);

    const currentConfig = await this.processConfigRepo.findGlobalConfig();
    const nextTicketingEnd = deadlines.ticketingEnd ?? currentConfig?.ticketingEnd;

    let nextEditorEnd = deadlines.editorEnd !== undefined ? deadlines.editorEnd : currentConfig?.editorEnd;
    if (deadlines.ticketingEnd && !nextEditorEnd) {
      const autoEd = new Date(new Date(deadlines.ticketingEnd).getTime() + 7 * 24 * 60 * 60 * 1000);
      autoEd.setUTCHours(20, 0, 0, 0);
      nextEditorEnd = autoEd.toISOString();
    }

    if (!currentConfig) {
      await this.processConfigRepo.insert({
        id: 'global',
        currentStage: ProcessStage.PREPARATION,
        ...deadlines,
        editorEnd: nextEditorEnd,
      });
      return;
    }

    await this.processConfigRepo.update({
      registrationEnd: deadlines.registrationEnd ?? currentConfig.registrationEnd,
      distributionEnd: deadlines.distributionEnd ?? currentConfig.distributionEnd,
      ticketingEnd: nextTicketingEnd,
      editorEnd: nextEditorEnd,
    });
  }

  async startRegistrationStage(chiefEditorTelegramId: number): Promise<void> {
    this.assertAdmin(chiefEditorTelegramId);

    const currentConfig = await this.processConfigRepo.findGlobalConfig();
    if (!currentConfig) {
      throw new Error('Конфигурация процесса не найдена.');
    }

    if (currentConfig.currentStage !== ProcessStage.PREPARATION) {
      throw new Error(`Запуск этапа регистрации возможен только из этапа '${ProcessStage.PREPARATION}', текущий этап: '${currentConfig.currentStage}'`);
    }

    const requiredDeadlines: (keyof Pick<ProcessConfig, 'registrationEnd' | 'distributionEnd' | 'ticketingEnd'>)[] = [
      'registrationEnd',
      'distributionEnd',
      'ticketingEnd',
    ];

    const missingDeadlines = requiredDeadlines.filter((dl) => !currentConfig[dl]);
    if (missingDeadlines.length > 0) {
      throw new Error(`Невозможно запустить этап регистрации. Не установлены следующие дедлайны: ${missingDeadlines.join(', ')}.`);
    }

    await stageManager.executeTransitionEffects(
      ProcessStage.PREPARATION,
      ProcessStage.REGISTRATION,
      bot
    );

    await this.processConfigRepo.update({ currentStage: ProcessStage.REGISTRATION });
  }

  async startNextStage(chiefEditorTelegramId: number): Promise<void> {
    this.assertAdmin(chiefEditorTelegramId);

    const currentStage = await stageManager.getCurrentStageFast();
    if (currentStage === ProcessStage.PREPARATION) {
      throw new Error(`Невозможно выполнить переход на следующий этап из '${ProcessStage.PREPARATION}'.`);
    }
    if (currentStage === ProcessStage.FINISHED) {
      throw new Error(`Невозможно выполнить переход на следующий этап из '${ProcessStage.FINISHED}'. Процесс завершен.`);
    }

    const nextStage = stageManager.getNextStage(currentStage);
    if (nextStage === null) {
      throw new Error(`Невозможно перейти к следующему этапу из '${currentStage}'. Процесс завершен или этап неизвестен.`);
    }

    await stageManager.executeTransitionEffects(currentStage, nextStage, bot);

    const nowIsoString = new Date().toISOString();
    const updatePatch: Partial<ProcessConfig> = {
      currentStage: nextStage,
    };

    switch (currentStage) {
      case ProcessStage.REGISTRATION:
        updatePatch.registrationEnd = nowIsoString;
        break;
      case ProcessStage.DISTRIBUTION:
        updatePatch.distributionEnd = nowIsoString;
        break;
      case ProcessStage.TICKETING:
        updatePatch.ticketingEnd = nowIsoString;
        break;
      default:
        throw new Error(`Неизвестный текущий этап для обновления дедлайна: ${currentStage}`);
    }

    await this.processConfigRepo.update(updatePatch);
  }

  /**
   * Возвращает полную сводку для панели управления дедлайнами администратора.
   */
  async getCheckpointsOverview(chiefEditorTelegramId: number): Promise<{
    timeline: Array<TimelinePoint>;
    settings: { autoRemind: boolean; autoPenalize: boolean };
    fullSettings: DeadlineAutomationSettings;
    editorEnd?: string | null;
    nextPoint: TimelinePoint | null;
    currentDebtors: Array<CheckpointDebtor>;
  }> {
    this.assertAdmin(chiefEditorTelegramId);

    const [timeline, settings, fullSettings, cfg, nextStatus] = await Promise.all([
      checkpointService.getTimeline(),
      checkpointService.getSettings(),
      checkpointService.getAllSettings(),
      this.processConfigRepo.findGlobalConfig(),
      checkpointService.getNextActiveCheckpointStatus(),
    ]);

    return {
      timeline,
      settings,
      fullSettings,
      editorEnd: cfg?.editorEnd,
      nextPoint: nextStatus.point,
      currentDebtors: nextStatus.debtors,
    };
  }

  /**
   * Возвращает публичный график всех этапов, контрольных точек и настроек сроков (для любого пользователя).
   */
  async getPublicDeadlinesSchedule(): Promise<{
    config: ProcessConfig | null;
    timeline: Array<TimelinePoint>;
    settings: DeadlineAutomationSettings;
  }> {
    const [cfg, timeline, settings] = await Promise.all([
      this.processConfigRepo.findGlobalConfig(),
      checkpointService.getTimeline(),
      checkpointService.getAllSettings(),
    ]);

    return { config: cfg, timeline, settings };
  }

  /**
   * Добавляет промежуточную контрольную точку (студенческий дедлайн + автоматический редакторский дедлайн).
   */
  async addCheckpoint(chiefEditorTelegramId: number, isoDeadline: string): Promise<void> {
    this.assertAdmin(chiefEditorTelegramId);
    const fullSettings = await checkpointService.getAllSettings();
    const edDate = new Date(new Date(isoDeadline).getTime() + fullSettings.editorCheckDays * 24 * 60 * 60 * 1000);
    edDate.setUTCHours(20, 0, 0, 0);

    await checkpointRepository.insert({
      deadlineAt: isoDeadline,
      editorDeadlineAt: edDate.toISOString(),
      isEnabled: 1,
    });
  }

  /**
   * Включает или отключает конкретную промежуточную контрольную точку.
   */
  async toggleCheckpointEnabled(chiefEditorTelegramId: number, checkpointId: number): Promise<void> {
    this.assertAdmin(chiefEditorTelegramId);
    const cp = await checkpointRepository.findById(checkpointId);
    if (!cp) throw new Error('Контрольная точка не найдена.');
    await checkpointRepository.update(checkpointId, { isEnabled: cp.isEnabled === 1 ? 0 : 1 });
  }

  async removeCheckpoint(chiefEditorTelegramId: number, checkpointId: number): Promise<void> {
    this.assertAdmin(chiefEditorTelegramId);
    await checkpointRepository.remove(checkpointId);
  }

  /**
   * Переключает любой булевый тумблер системы дедлайнов и напоминаний.
   */
  async toggleDeadlineSettingKey(
    chiefEditorTelegramId: number,
    settingKey: string,
    defaultValue: boolean = true
  ): Promise<boolean> {
    this.assertAdmin(chiefEditorTelegramId);
    return checkpointService.toggleBooleanSetting(settingKey, defaultValue);
  }

  /**
   * Устанавливает число дней на доработку или на проверку редактором.
   */
  async setDeadlineDays(
    chiefEditorTelegramId: number,
    key: 'deadlines.rework_days' | 'deadlines.editor_check_days',
    days: number
  ): Promise<void> {
    this.assertAdmin(chiefEditorTelegramId);
    await checkpointService.setDaysSetting(key, days);
  }

  /**
   * Отправляет файл журнала срывов дедлайнов (`data/violations.md`) в личный чат администратора.
   */
  async sendViolationsLogToAdmin(chiefEditorTelegramId: number): Promise<void> {
    this.assertAdmin(chiefEditorTelegramId);
    const filePath = violationsStorage.getFilePath();
    if (!existsSync(filePath)) {
      throw new Error('Журнал срывов дедлайнов пока пуст (нарушений ещё не зафиксировано).');
    }
    await messageManager.sendMediaToOne(bot, chiefEditorTelegramId, filePath);
  }

  async toggleCheckpointSetting(
    chiefEditorTelegramId: number,
    key: 'autoRemind' | 'autoPenalize'
  ): Promise<{ autoRemind: boolean; autoPenalize: boolean }> {
    this.assertAdmin(chiefEditorTelegramId);
    return checkpointService.toggleSetting(key);
  }
}

export const stageControlService = new StageControlService();

