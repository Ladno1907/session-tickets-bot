import { InlineKeyboard } from 'grammy';
import { BaseScreen, RenderResult } from '../../base.screen.js';
import { MyContext } from '../../../types/context.js';
import { TicketStatus } from '../../../types/entities.js';
import { studentService } from '../../../services/StudentService.js';
import { DeadlinesScheduleScreen } from '../../deadlines-schedule.screen.js';
import { StudentTicketSelectScreen } from './student-ticket-select.screen.js';
import { paginateItems, appendPaginationButtons, setPaginationPage, clearPaginationPage } from '../../pagination.js';
import { escapeMarkdown } from '../../../utils/format.js';
import { FeedbackScreen } from '../../feedback.screen.js';

/**
 * Главный экран Студента на этапах `TICKETING` и `FINISHED`.
 * Выводит назначенные билеты с их статусами (⚪/🟡/🔴/🟢), замечаниями редакторов и пагинацией.
 */
export class StudentTicketingScreen implements BaseScreen {
  readonly id = 'student_ticketing';

  async render(ctx: MyContext, notice?: string): Promise<RenderResult> {
    if (!ctx.from) throw new Error('Пользователь не найден');

    const [user, tickets] = await Promise.all([
      studentService.getUserById(ctx.from.id),
      studentService.getTicketsForStudent(ctx.from.id),
    ]);

    let text = `🎫 *Личный кабинет: Сдача билетов*\n\n`;

    const keyboard = new InlineKeyboard();

    if (tickets.length === 0) {
      text += `_У вас нет назначенных билетов._`;
    } else {
      const { pageItems, page, totalPages } = paginateItems(
        tickets,
        ctx,
        'st_tickets_page',
        (t) => `${t.ticketNumber}. ${t.question} ${t.editorComment || ''}`,
        10,
        3000
      );

      const grouped = new Map<string, typeof pageItems>();
      for (const t of pageItems) {
        const list = grouped.get(t.subjectName) || [];
        list.push(t);
        grouped.set(t.subjectName, list);
      }

      for (const [subjectName, subTickets] of grouped) {
        text += `📘 *${escapeMarkdown(subjectName)}*\n`;
        for (const t of subTickets) {
          text += `  ${this.getStatusEmoji(t.status)} *№${t.ticketNumber}.* ${escapeMarkdown(t.question)}\n`;
          if (t.status === TicketStatus.ON_REWORK) {
            if (t.reworkDeadlineAt) {
              const dlStr = new Date(t.reworkDeadlineAt).toLocaleString('ru-RU', {
                timeZone: 'Europe/Moscow',
                day: '2-digit',
                month: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
              });
              text += `     ↳ ⏰ *Срок доработки:* до *${dlStr} МСК*\n`;
            }
            if (t.editorComment) {
              text += `     ↳ _Замечание редактора:_ ${escapeMarkdown(t.editorComment)}\n`;
            }
          }
        }
        text += '\n';
      }

      text += `⚪ — не отправлен | 🟡 — на проверке\n🔴 — на доработке | 🟢 — принят`;
      appendPaginationButtons(keyboard, page, totalPages, 'st_page');
    }

    if (notice) text += `\n\n${notice}`;

    const remindLabel = user?.remindersEnabled !== 0 ? '🔔 Напоминания: ВКЛ' : '🔕 Напоминания: ВЫКЛ';

    if (tickets.length > 0) {
      keyboard.text('📤 Отправить решение', 'st_tick:select').row();
    }
    keyboard.text('🔄 Обновить список', 'st_tick:refresh').row()
            .text(remindLabel, 'st_tick:toggle_reminders').row()
            .text('📅 Все дедлайны', 'open_schedule').row()
            .text('💬 Обратная связь', 'open_feedback');

    return {
      displayType: 'main_menu',
      text,
      reply_markup: keyboard,
    };
  }

  async handle(ctx: MyContext): Promise<BaseScreen | null> {
    const data = ctx.callbackQuery?.data;
    if (!data) return null;

    await ctx.answerCallbackQuery();

    if (data === 'noop') return null;

    if (data.startsWith('st_page:')) {
      setPaginationPage(ctx, 'st_tickets_page', parseInt(data.split(':')[1], 10));
      return this;
    }

    if (data === 'st_tick:refresh') return this;

    if (data === 'st_tick:toggle_reminders') {
      const enabled = await studentService.toggleUserReminders(ctx.from!.id);
      ctx.session.meta.notice = enabled
        ? '🔔 Личные напоминания о дедлайнах включены.'
        : '🔕 Личные напоминания о дедлайнах отключены.';
      return this;
    }

    if (data === 'st_tick:select') {
      clearPaginationPage(ctx, 'st_sel_page');
      return new StudentTicketSelectScreen();
    }

    if (data === 'open_schedule') {
      ctx.session.meta.infoReturnScreenId = this.id;
      ctx.session.meta.infoRole = 'student';
      return new DeadlinesScheduleScreen();
    }

    if (data === 'open_feedback') {
      ctx.session.meta.fbReturnScreenId = this.id;
      ctx.session.meta.fbRoleLabel = 'Студент (/user)';
      return new FeedbackScreen();
    }

    return null;
  }

  private getStatusEmoji(status?: TicketStatus | null): string {
    switch (status) {
      case TicketStatus.APPROVED: return '🟢';
      case TicketStatus.ON_REWORK: return '🔴';
      case TicketStatus.ON_CHECK: return '🟡';
      default: return '⚪';
    }
  }
}

