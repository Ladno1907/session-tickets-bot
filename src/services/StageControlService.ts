import { db } from '../database/client.js';
import { bot } from '../bot.js';
import { config } from '../config.js';
import { ProcessConfig, ProcessStage } from '../types/entities.js';
import { stageManager } from '../managers/StageManager.js';
import { userRepository } from '../database/repositories/UserRepo.js';
import { processConfigRepository } from '../database/repositories/ProcessConfigRepo.js';
import { checkpointRepository } from '../database/repositories/CheckpointRepo.js';
import { checkpointService, type TimelinePoint, type CheckpointDebtor } from './CheckpointService.js';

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
  ): Promise<{ registrationEnd?: string; distributionEnd?: string; ticketingEnd?: string } | null> {
    this.assertAdmin(chiefEditorTelegramId);

    const cfg = await this.processConfigRepo.findGlobalConfig();
    if (!cfg) return null;

    return {
      registrationEnd: cfg.registrationEnd,
      distributionEnd: cfg.distributionEnd,
      ticketingEnd: cfg.ticketingEnd,
    };
  }

  async setDeadlines(
    chiefEditorTelegramId: number,
    deadlines: Partial<Pick<ProcessConfig, 'registrationEnd' | 'distributionEnd' | 'ticketingEnd'>>
  ): Promise<void> {
    this.assertAdmin(chiefEditorTelegramId);

    const currentStage = await stageManager.getCurrentStageFast();
    if (currentStage !== ProcessStage.PREPARATION) {
      throw new Error(`Изменение дедлайнов невозможно. Текущий этап: '${currentStage}', а должен быть: '${ProcessStage.PREPARATION}'`);
    }

    const currentConfig = await this.processConfigRepo.findGlobalConfig();

    if (!currentConfig) {
      await this.processConfigRepo.insert({ id: 'global', currentStage: ProcessStage.PREPARATION, ...deadlines });
      return;
    }

    const updatedConfig: Partial<ProcessConfig> = {
      registrationEnd: deadlines.registrationEnd ?? currentConfig.registrationEnd,
      distributionEnd: deadlines.distributionEnd ?? currentConfig.distributionEnd,
      ticketingEnd: deadlines.ticketingEnd ?? currentConfig.ticketingEnd,
    };

    await this.processConfigRepo.update(updatedConfig);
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

  async getCheckpointsOverview(chiefEditorTelegramId: number): Promise<{
    timeline: TimelinePoint[];
    settings: { autoRemind: boolean; autoPenalize: boolean };
    nextPoint: TimelinePoint | null;
    currentDebtors: CheckpointDebtor[];
  }> {
    this.assertAdmin(chiefEditorTelegramId);

    const timeline = await checkpointService.getTimeline();
    const settings = await checkpointService.getSettings();
    const { point: nextPoint, debtors: currentDebtors } = await checkpointService.getNextActiveCheckpointStatus();

    return { timeline, settings, nextPoint, currentDebtors };
  }

  async addCheckpoint(chiefEditorTelegramId: number, isoDeadline: string): Promise<void> {
    this.assertAdmin(chiefEditorTelegramId);
    await checkpointRepository.insert({ deadlineAt: isoDeadline });
  }

  async removeCheckpoint(chiefEditorTelegramId: number, checkpointId: number): Promise<void> {
    this.assertAdmin(chiefEditorTelegramId);
    await checkpointRepository.remove(checkpointId);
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

