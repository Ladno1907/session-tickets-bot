import { InlineKeyboard } from 'grammy';
import { BaseScreen, RenderResult } from '../../base.screen.js';
import { MyContext } from '../../../types/context.js';
import { ProcessStage } from '../../../types/entities.js';
import { getDeadlinesText } from '../utils.js';
import { stageManager } from '../../../managers/StageManager.js';
import { chiefEditorService } from '../../../services/ChiefEditorService.js';
import { backupService } from '../../../services/BackupService.js';
import { stageControlService } from '../../../services/StageControlService.js';
import { broadcastService } from '../../../services/BroadcastService.js';
import { escapeMarkdown } from '../../../utils/format.js';
import { DeadlinesScheduleScreen } from '../../deadlines-schedule.screen.js';
import { AdminTickFilesScreen } from './admin-tick-files.screen.js';
import { AdminTickBroadcastScreen } from './admin-tick-broadcast.screen.js';
import { AdminTickSheetsScreen } from './admin-tick-sheets.screen.js';
import { AdminTickAddUserScreen } from './admin-tick-add-user.screen.js';
import { AdminTickDeadlinesScreen } from './admin-tick-deadlines.screen.js';
import { AdminTickTicketsScreen } from './admin-tick-tickets.screen.js';
import { AdminTickCompilationScreen } from './admin-tick-compilation.screen.js';
import { FeedbackScreen } from '../../feedback.screen.js';
import {
  appendConfirmableButton,
  handleConfirmationCallback,
  clearPendingConfirmation,
} from '../../confirmation.js';

/**
 * Главный экран Администратора на этапах активной подготовки (`TICKETING`) и завершения (`FINISHED`).
 */
export class AdminTicketingScreen implements BaseScreen {
  readonly id = 'admin_ticketing';

  async render(ctx: MyContext, notice?: string): Promise<RenderResult> {
    if (!ctx.from) throw new Error('Пользователь не найден.');

    const stage = await stageManager.getCurrentStageFast();
    const isFinished = stage === ProcessStage.FINISHED;

    const [deadlinesPart, progressStats, backupSettings] = await Promise.all([
      getDeadlinesText(ctx.from.id),
      chiefEditorService.getTicketingProgressStats(ctx.from.id),
      backupService.getBackupSettings(),
    ]);

    let text = `🎫 *Панель Администратора: Подготовка и проверка билетов*\n\n`;

    text += `${deadlinesPart}\n📊 *Прогресс по предметам:*\n`;

    if (progressStats.length === 0) {
      text += `_Предметы отсутствуют._\n`;
    } else {
      for (const s of progressStats) {
        text += `📘 *${escapeMarkdown(s.subjectName)}* (всего ${s.total}):\n` +
                `   🟢 Принято: *${s.approved}* | 🟡 На проверке: *${s.onCheck}*\n` +
                `   🔴 Доработка: *${s.onRework}* | ⚪ Не сдано: *${s.inProgress}*\n`;
      }
    }

    if (notice) {
      text += `\n${notice}`;
    }

    const backupToggleLabel = backupSettings.enabled ? '🤖 Автобэкап: ВКЛ' : '⏸ Автобэкап: ВЫКЛ';
    const backupIntervalLabel = `⏱ Интервал: ${backupSettings.intervalHours} ч.`;

    const keyboard = new InlineKeyboard()
      .text('🔄 Обновить статистику', 'tick_adm:refresh').row()
      .text('📚 Сборка конспекта и шпор', 'tick_adm:compilation').row()
      .text('📥 Скачать файлы билетов', 'tick_adm:files').row()
      .text('💾 Скачать бэкап (БД + data)', 'admin_dl_backup').row()
      .text(backupToggleLabel, 'admin_toggle_autobackup')
      .text(backupIntervalLabel, 'admin_cycle_autobackup').row()
      .text('📢 Массовая рассылка (Спам)', 'tick_adm:broadcast').row()
      .text('📝 Синхронизация с таблицами', 'tick_adm:sheets').row()
      .text('🎫 Управление билетами', 'tick_adm:tickets').row()
      .text('➕ Добавить участника', 'tick_adm:add_user').row()
      .text('⏱ Промежуточные дедлайны', 'tick_adm:deadlines').row()
      .text('📥 Скачать журнал фидбека', 'admin_dl_feedback')
      .text('📥 Скачать журнал спама', 'admin_dl_broadcast_log').row();

    if (!isFinished) {
      appendConfirmableButton(
        keyboard,
        ctx,
        'tick_adm:finish',
        '🏁 Зафиксировать основной дедлайн',
        '⚠️ Да, зафиксировать дедлайн'
      );
    }

    keyboard
      .text('📅 Все дедлайны', 'open_schedule').row()
      .text('💬 Обратная связь', 'open_feedback');

    return {
      displayType: 'main_menu',
      text,
      reply_markup: keyboard,
    };
  }

  async handle(ctx: MyContext): Promise<BaseScreen | null> {
    const confirmRes = await handleConfirmationCallback(ctx);
    if (confirmRes.state === 'pending' || confirmRes.state === 'cancelled') return this;

    const data = confirmRes.state === 'confirmed' ? confirmRes.actionKey : ctx.callbackQuery?.data;
    if (!data) return null;

    if (confirmRes.state === 'none') {
      await ctx.answerCallbackQuery();
      clearPendingConfirmation(ctx);
    }

    if (data === 'tick_adm:refresh') return this;
    if (data === 'tick_adm:files') return new AdminTickFilesScreen();
    if (data === 'tick_adm:broadcast') return new AdminTickBroadcastScreen();
    if (data === 'tick_adm:sheets') return new AdminTickSheetsScreen();
    if (data === 'tick_adm:add_user') return new AdminTickAddUserScreen();
    if (data === 'tick_adm:deadlines') return new AdminTickDeadlinesScreen();
    if (data === 'tick_adm:tickets') return new AdminTickTicketsScreen();
    if (data === 'tick_adm:compilation') return new AdminTickCompilationScreen();

    if (data === 'admin_dl_backup') {
      try {
        const res = await backupService.sendFullBackupToAdmin(ctx.from!.id);
        ctx.session.meta.notice = `✅ Полный бэкап отправлен в чат (томов: *${res.volumesCount}*, каждый ≤ 45 МБ)!`;
      } catch (e: any) {
        ctx.session.meta.notice = `❌ Ошибка создания бэкапа: ${e.message || e}`;
      }
      return this;
    }

    if (data === 'admin_toggle_autobackup') {
      try {
        const next = await backupService.toggleAutoBackup(ctx.from!.id);
        ctx.session.meta.notice = next.enabled
          ? `✅ Автобэкапы включены (раз в *${next.intervalHours} ч.*).`
          : '⏸ Автобэкапы приостановлены.';
      } catch (e: any) {
        ctx.session.meta.notice = `❌ Ошибка: ${e.message || e}`;
      }
      return this;
    }

    if (data === 'admin_cycle_autobackup') {
      try {
        const next = await backupService.cycleBackupInterval(ctx.from!.id);
        ctx.session.meta.notice = `⏱ Интервал автобэкапов изменён на *${next.intervalHours} ч.*`;
      } catch (e: any) {
        ctx.session.meta.notice = `❌ Ошибка: ${e.message || e}`;
      }
      return this;
    }

    if (data === 'tick_adm:finish') {
      try {
        await stageControlService.startNextStage(ctx.from!.id);
        ctx.session.meta = {};
        ctx.session.meta.notice = '🏁 Основной срок сдачи зафиксирован (этап FINISHED). Сдача и проверка билетов остаются открытыми.';
        return this;
      } catch (e: any) {
        ctx.session.meta.notice = `❌ Ошибка перехода этапа: ${e.message || e}`;
        return this;
      }
    }

    if (data === 'admin_dl_feedback') {
      try {
        await backupService.sendFeedbackLogToAdmin(ctx.from!.id);
        ctx.session.meta.notice = '✅ Журнал обратной связи (`feedback.md`) отправлен в чат!';
      } catch (e: any) {
        ctx.session.meta.notice = `⚠️ ${e.message || e}`;
      }
      return this;
    }

    if (data === 'admin_dl_broadcast_log') {
      try {
        const res = await broadcastService.sendBroadcastLogToAdmin(ctx.from!.id);
        ctx.session.meta.notice = res.hasArchive
          ? '✅ Журнал рассылок (`broadcasts.md`) и архив вложений отправлены в чат!'
          : '✅ Журнал рассылок (`broadcasts.md`) отправлен в чат!';
      } catch (e: any) {
        ctx.session.meta.notice = `⚠️ ${e.message || e}`;
      }
      return this;
    }

    if (data === 'open_schedule') {
      ctx.session.meta.infoReturnScreenId = this.id;
      ctx.session.meta.infoRole = 'admin';
      return new DeadlinesScheduleScreen();
    }

    if (data === 'open_feedback') {
      ctx.session.meta.fbReturnScreenId = this.id;
      ctx.session.meta.fbRoleLabel = 'Администратор (/admin)';
      return new FeedbackScreen();
    }

    return null;
  }
}

