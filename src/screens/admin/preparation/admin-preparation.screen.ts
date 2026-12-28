import { InlineKeyboard } from 'grammy';
import { BaseScreen, RenderResult } from '../../base.screen.js';
import { MyContext } from '../../../types/context.js';
import { getDeadlinesText, getPreparationStatusText } from '../utils.js';
import { DeadlinesScheduleScreen } from '../../deadlines-schedule.screen.js';
import { AdminPrepDateInputScreen } from './admin-prep-date-input.screen.js';
import { AdminPrepLoadSubjectsScreen } from './admin-prep-load-subjects.screen.js';
import { AdminPrepDeleteSubjectScreen } from './admin-prep-delete-subject.screen.js';
import { AdminRegistrationScreen } from '../registration/admin-registration.screen.js';
import { AdminTickDeadlinesScreen } from '../ticketing/admin-tick-deadlines.screen.js';
import { stageControlService } from '../../../services/StageControlService.js';
import { FeedbackScreen } from '../../feedback.screen.js';
import { appendConfirmableButton, handleConfirmationCallback, clearPendingConfirmation } from '../../confirmation.js';

/**
 * Главный экран Администратора на подготовительном этапе (`PREPARATION`).
 * Позволяет задать дедлайны, загрузить или удалить предметы из Google Sheets и запустить регистрацию.
 */
export class AdminPreparationScreen implements BaseScreen {
  readonly id = 'admin_preparation';

  async render(ctx: MyContext, notice?: string): Promise<RenderResult> {
    if (!ctx.from) {
      throw new Error('Критическая ошибка: не удалось определить пользователя в контексте grammY.');
    }

    const deadlinesPart = await getDeadlinesText(ctx.from.id);
    const subjectsPart = await getPreparationStatusText(ctx.from.id);

    let text = `🛠 *Настройка подготовительного этапа*\n\n` +
               `${deadlinesPart}\n` +
               `${subjectsPart}\n` +
               `Выберите действие:`;

    if (notice) {
      text += `\n\n${notice}`;
    }

    const keyboard = new InlineKeyboard()
      .text('📅 Дедлайн регистрации', 'set_reg_end').row()
      .text('📅 Дедлайн распределения', 'set_dist_end').row()
      .text('📅 Дедлайн подготовки', 'set_tick_end').row()
      .text('⏱ Промежуточные дедлайны', 'open_deadlines').row()
      .text('📚 Загрузить предметы', 'load_subjects').row()
      .text('🗑 Удалить предмет', 'go_to_delete_subject').row();

    appendConfirmableButton(keyboard, ctx, 'start_reg', '🚀 Запустить регистрацию', '⚠️ Да, запустить');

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

    if (data === 'set_reg_end') {
      ctx.session.meta.targetField = 'registrationEnd';
      return new AdminPrepDateInputScreen();
    }
    if (data === 'set_dist_end') {
      ctx.session.meta.targetField = 'distributionEnd';
      return new AdminPrepDateInputScreen();
    }
    if (data === 'set_tick_end') {
      ctx.session.meta.targetField = 'ticketingEnd';
      return new AdminPrepDateInputScreen();
    }
    if (data === 'load_subjects') return new AdminPrepLoadSubjectsScreen();
    if (data === 'go_to_delete_subject') return new AdminPrepDeleteSubjectScreen();

    if (data === 'start_reg') {
      try {
      await stageControlService.startRegistrationStage(ctx.from!.id);
        ctx.session.meta = {};
        ctx.session.meta.notice = '🚀 Этап регистрации успешно запущен!';
        return new AdminRegistrationScreen();
      } catch (error: any) {
        ctx.session.meta.notice = `❌ Ошибка: ${error.message || error}`;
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

