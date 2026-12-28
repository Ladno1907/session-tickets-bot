import { InlineKeyboard } from 'grammy';
import { BaseScreen, RenderResult } from '../../base.screen.js';
import { MyContext } from '../../../types/context.js';
import { getDeadlinesText, getRegistrationStatusText } from '../utils.js';
import { stageControlService } from '../../../services/StageControlService.js';
import { userManagementService } from '../../../services/UserManagementService.js';
import { DeadlinesScheduleScreen } from '../../deadlines-schedule.screen.js';
import { AdminRegSelectSubjectScreen } from './admin-reg-select-subject.screen.js';
import { AdminTickDeadlinesScreen } from '../ticketing/admin-tick-deadlines.screen.js';
import { AdminDistributionScreen } from '../distribution/admin-distribution.screen.js';
import { escapeMarkdown } from '../../../utils/format.js';
import { FeedbackScreen } from '../../feedback.screen.js';
import { appendConfirmableButton, handleConfirmationCallback, clearPendingConfirmation } from '../../confirmation.js';

/**
 * Главный экран Администратора на этапе регистрации (`REGISTRATION`).
 * Позволяет просматривать списки участников и редакторов, управлять составом предметов
 * и редакторов, а также досрочно закрыть регистрацию и запустить распределение билетов.
 */
export class AdminRegistrationScreen implements BaseScreen {
  readonly id = 'admin_registration';

  async render(ctx: MyContext, notice?: string): Promise<RenderResult> {
    if (!ctx.from) {
      throw new Error('Критическая ошибка: не удалось определить пользователя в контексте grammY.');
    }

    const deadlinesPart = await getDeadlinesText(ctx.from.id);
    const registrationPart = await getRegistrationStatusText(ctx.from.id);

    let fullText = `🛠 *Панель Администратора*\n\n` +
                   `${deadlinesPart}\n` +
                   `${registrationPart}\n` +
                   `Вы можете досрочно завершить этот этап и перейти к распределению билетов.`;

    if (notice) {
      fullText += `\n\n${notice}`;
    }

    const keyboard = new InlineKeyboard()
      .text('🔄 Обновить статистику', 'refresh_stats').row()
      .text('📋 Список пользователей', 'reg_view_all_users')
      .text('📚 Пользователи по предмету', 'reg_sub_action:view_students').row()
      .text('👑 Список редакторов', 'reg_view_all_editors')
      .text('🔑 Изменить редакторов', 'reg_sub_action:manage_editors').row()
      .text('📝 Изменить предметы', 'reg_sub_action:manage_subjects').row()
      .text('⏱ Промежуточные дедлайны', 'open_deadlines').row();
    
    appendConfirmableButton(
      keyboard,
      ctx,
      'stop_registration',
      '🛑 Закрыть регистрацию и начать распределение',
      '⚠️ Да, закрыть регистрацию'
    );

    keyboard
      .text('📅 Все дедлайны', 'open_schedule').row()
      .text('💬 Обратная связь', 'open_feedback');

    return {
      displayType: 'main_menu',
      text: fullText,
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

    if (data === 'refresh_stats') {
      return this;
    }

    if (data === 'reg_view_all_users') {
      if (!ctx.from) {
        throw new Error('Критическая ошибка: не удалось определить пользователя в контексте grammY.');
      }

      const users = await userManagementService.getAllRegisteredUsers(ctx.from.id);
      let text = `📋 *Все зарегистрированные пользователи*:\n\n`;
      if (users.length === 0) {
        text += `❌ В системе пока нет пользователей.`;
      } else {
        users.forEach((u, i) => {
          text += `${i + 1}. ${escapeMarkdown(u.name)} (\`ID: ${u.telegramId}\`)\n`;
        });
      }
      ctx.session.meta.notice = text;
      return this;
    }

    if (data === 'reg_view_all_editors') {
      if (!ctx.from) {
        throw new Error('Критическая ошибка: не удалось определить пользователя в контексте grammY.');
      }

      const grouped = await userManagementService.getAllEditorsGroupedBySubject(ctx.from.id);
      let text = `👑 *Список назначенных редакторов*:\n\n`;
      let hasEditors = false;
      grouped.forEach((g) => {
        if (g.editors.length > 0) {
          hasEditors = true;
          text += `📘 *${escapeMarkdown(g.subjectName)}*:\n` +
                  g.editors.map((name) => `  • ${escapeMarkdown(name)}`).join('\n') +
                  '\n\n';
        }
      });
      if (!hasEditors) text += `❌ Ни один редактор еще не назначен.`;
      ctx.session.meta.notice = text;
      return this;
    }

    if (data.startsWith('reg_sub_action:')) {
      ctx.session.meta.subjectAction = data.split(':')[1] as 'view_students' | 'manage_editors' | 'manage_subjects';
      return new AdminRegSelectSubjectScreen();
    }

    if (data === 'open_deadlines') {
      ctx.session.meta.dlReturnScreenId = this.id;
      return new AdminTickDeadlinesScreen();
    }

    if (data === 'stop_registration') {
      try {
        await stageControlService.startNextStage(ctx.from!.id);

        ctx.session.meta = {};
        ctx.session.meta.notice = '✅ Этап регистрации успешно закрыт! Процесс переведен на этап распределения билетов.';

        return new AdminDistributionScreen();
      } catch (error: any) {
        ctx.session.meta.notice = `❌ Ошибка перехода: ${error.message || error}`;
        return this;
      }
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

