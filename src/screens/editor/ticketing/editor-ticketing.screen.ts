import { InlineKeyboard } from 'grammy';
import { BaseScreen, RenderResult } from '../../base.screen.js';
import { MyContext } from '../../../types/context.js';
import { TicketStatus } from '../../../types/entities.js';
import { editorService } from '../../../services/EditorService.js';
import { studentService } from '../../../services/StudentService.js';
import { DeadlinesScheduleScreen } from '../../deadlines-schedule.screen.js';
import { EditorTicketReviewScreen } from './editor-ticket-review.screen.js';
import { paginateItems, appendPaginationButtons, setPaginationPage } from '../../pagination.js';
import { escapeMarkdown } from '../../../utils/format.js';
import { FeedbackScreen } from '../../feedback.screen.js';

/**
 * Главный экран очереди проверки Редактора на этапах `TICKETING` и `FINISHED`.
 * Отображает сводку по статусам, отсортированный список закреплённых билетов с пагинацией
 * и кнопки быстрого перехода к проверке сданных решений.
 */
export class EditorTicketingScreen implements BaseScreen {
  readonly id = 'editor_ticketing';

  async render(ctx: MyContext, notice?: string): Promise<RenderResult> {
    if (!ctx.from) throw new Error('Пользователь не найден');

    const [user, tickets] = await Promise.all([
      studentService.getUserById(ctx.from.id),
      editorService.getTicketsForEditor(ctx.from.id),
    ]);

    let text = `👑 *Панель Проверки Редактора*\n\n`;

    const keyboard = new InlineKeyboard();

    if (tickets.length === 0) {
      text += `_За вами не закреплено ни одного билета._`;
    } else {
      const onCheckCount = tickets.filter((t) => t.status === TicketStatus.ON_CHECK).length;
      const approvedCount = tickets.filter((t) => t.status === TicketStatus.APPROVED).length;
      const reworkCount = tickets.filter((t) => t.status === TicketStatus.ON_REWORK).length;
      const pendingCount = tickets.length - onCheckCount - approvedCount - reworkCount;

      text += `📊 *Сводка:* 🟡 На проверке: *${onCheckCount}* | 🟢 Принято: *${approvedCount}* из *${tickets.length}*\n` +
              `_(🔴 На доработке: ${reworkCount} | ⚪ Не сдано: ${pendingCount})_\n\n`;

      const priority: Record<string, number> = {
        [TicketStatus.ON_CHECK]: 0,
        [TicketStatus.ON_REWORK]: 1,
        [TicketStatus.IN_PROGRESS]: 2,
        [TicketStatus.APPROVED]: 3,
      };

      const sortedTickets = [...tickets].sort((a, b) => {
        const pA = priority[a.status || TicketStatus.IN_PROGRESS] ?? 2;
        const pB = priority[b.status || TicketStatus.IN_PROGRESS] ?? 2;
        if (pA !== pB) return pA - pB;
        if (a.subjectId !== b.subjectId) return a.subjectId - b.subjectId;
        return a.ticketNumber - b.ticketNumber;
      });

      const { pageItems, page, totalPages } = paginateItems(
        sortedTickets,
        ctx,
        'ed_tickets_page',
        (t) => `${t.ticketNumber}. ${t.question} ${t.studentName || ''}`,
        10,
        2900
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
          const safeQuestion = escapeMarkdown(t.question);
          const studentInfo = t.studentName ? ` _(${escapeMarkdown(t.studentName)})_` : '';
          let deadlineTag = '';
          if (t.status === TicketStatus.ON_CHECK && t.editorCheckDeadlineAt) {
            const dlStr = new Date(t.editorCheckDeadlineAt).toLocaleString('ru-RU', {
              timeZone: 'Europe/Moscow',
              day: '2-digit',
              month: '2-digit',
              hour: '2-digit',
              minute: '2-digit',
            });
            deadlineTag = ` — ⏰ до *${dlStr}*`;
          }
          text += `  ${this.getStatusEmoji(t.status)} *№${t.ticketNumber}.* ${safeQuestion}${studentInfo}${deadlineTag}\n`;
        }
        text += '\n';

        const reviewable = subTickets.filter(
          (t) => t.status === TicketStatus.ON_CHECK || t.status === TicketStatus.APPROVED
        );

        if (reviewable.length > 0) {
          keyboard.text(`📘 ${subjectName}`, 'noop').row();
          for (let i = 0; i < reviewable.length; i += 4) {
            const chunk = reviewable.slice(i, i + 4);
            for (const t of chunk) {
              keyboard.text(
                `${this.getStatusEmoji(t.status)} №${t.ticketNumber}`,
                `ed_review:${t.ticketId}`
              );
            }
            keyboard.row();
          }
        }
      }

      text += `⚪ — не сдан | 🟡 — на проверке | 🔴 — доработка | 🟢 — принят`;
      appendPaginationButtons(keyboard, page, totalPages, 'ed_page');
    }

    if (notice) text += `\n\n${notice}`;

    const remindLabel = user?.remindersEnabled !== 0 ? '🔔 Напоминания: ВКЛ' : '🔕 Напоминания: ВЫКЛ';

    keyboard.text('🔄 Обновить очередь', 'ed_tick:refresh').row()
            .text(remindLabel, 'ed_tick:toggle_reminders').row()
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

    if (data.startsWith('ed_page:')) {
      setPaginationPage(ctx, 'ed_tickets_page', parseInt(data.split(':')[1], 10));
      return this;
    }

    if (data === 'ed_tick:refresh') return this;

    if (data.startsWith('ed_review:')) {
      const ticketId = parseInt(data.split(':')[1], 10);
      ctx.session.meta.reviewTicketId = ticketId;
      delete ctx.session.meta.edActionMode;
      return new EditorTicketReviewScreen();
    }

    if (data === 'ed_tick:toggle_reminders') {
      const enabled = await studentService.toggleUserReminders(ctx.from!.id);
      ctx.session.meta.notice = enabled
        ? '🔔 Личные напоминания о проверке включены.'
        : '🔕 Личные напоминания о проверке отключены.';
      return this;
    }

    if (data === 'open_schedule') {
      ctx.session.meta.infoReturnScreenId = this.id;
      ctx.session.meta.infoRole = 'editor';
      return new DeadlinesScheduleScreen();
    }

    if (data === 'open_feedback') {
      ctx.session.meta.fbReturnScreenId = this.id;
      ctx.session.meta.fbRoleLabel = 'Редактор (/editor)';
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

