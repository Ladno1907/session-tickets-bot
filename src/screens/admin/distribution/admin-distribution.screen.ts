import { InlineKeyboard } from 'grammy';
import { BaseScreen, RenderResult } from '../../base.screen.js';
import { MyContext } from '../../../types/context.js';
import { getDeadlinesText } from '../utils.js';
import { stageControlService } from '../../../services/StageControlService.js';
import { DeadlinesScheduleScreen } from '../../deadlines-schedule.screen.js';
import { AdminDistStatsScreen } from './admin-dist-stats.screen.js';
import { AdminDistSubjectsScreen } from './admin-dist-subjects.screen.js';
import { AdminTicketingScreen } from '../ticketing/admin-ticketing.screen.js';
import { AdminTickDeadlinesScreen } from '../ticketing/admin-tick-deadlines.screen.js';
import { FeedbackScreen } from '../../feedback.screen.js';
import { appendConfirmableButton, handleConfirmationCallback, clearPendingConfirmation } from '../../confirmation.js';

/**
 * Главный экран Администратора на этапе проверки распределения (`DISTRIBUTION`).
 */
export class AdminDistributionScreen implements BaseScreen {
  readonly id = 'admin_distribution';

  async render(ctx: MyContext, notice?: string): Promise<RenderResult> {
    if (!ctx.from) throw new Error('Пользователь не найден.');

    const deadlinesPart = await getDeadlinesText(ctx.from.id);

    let text = `⚙️ *Панель Администратора: Распределение ведомостей*\n\n` +
               `${deadlinesPart}\n` +
               `Регистрация участников успешно завершена. Сейчас вы можете проверить статистику распределения, ` +
               `выгрузить ведомости в Google Sheets или досрочно открыть этап активной сдачи билетов.`;

    if (notice) {
      text += `\n\n${notice}`;
    }

    const keyboard = new InlineKeyboard()
      .text('📊 Подробная статистика', 'dist_menu:stats').row()
      .text('📝 Синхронизация с таблицами', 'dist_menu:subjects').row()
      .text('⏱ Промежуточные дедлайны', 'open_deadlines').row();

      appendConfirmableButton(
      keyboard,
      ctx,
      'dist_menu:start_ticketing',
      '🚀 Запустить этап Сдачи (Ticketing)',
      '⚠️ Да, запустить сдачу'
    );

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

    if (data === 'dist_menu:stats') {
      return new AdminDistStatsScreen();
    }

    if (data === 'dist_menu:subjects') {
      return new AdminDistSubjectsScreen();
    }

    if (data === 'dist_menu:start_ticketing') {
      try {
        await stageControlService.startNextStage(ctx.from!.id);
        ctx.session.meta = {};
        ctx.session.meta.notice = '🚀 Этап подготовки и проверки билетов успешно запущен для всех участников!';
        return new AdminTicketingScreen();
      } catch (e: any) {
        ctx.session.meta.notice = `❌ Ошибка перехода: ${e.message || e}`;
        return this;
      }
    }

    if (data === 'open_deadlines') {
      ctx.session.meta.dlReturnScreenId = this.id;
      return new AdminTickDeadlinesScreen();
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

