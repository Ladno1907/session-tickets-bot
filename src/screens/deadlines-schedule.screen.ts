import { InlineKeyboard } from 'grammy';
import { BaseScreen, RenderResult } from './base.screen.js';
import { MyContext } from '../types/context.js';
import { TicketStatus } from '../types/entities.js';
import { stageControlService } from '../services/StageControlService.js';
import { studentService } from '../services/StudentService.js';
import { screenFactory } from './screenFactory.js';
import { escapeMarkdown } from '../utils/format.js';

/**
 * Единый экран графика всех дедлайнов (основные этапы, промежуточные контрольные точки
 * студентов и редакторов, сроки доработки и персональные таймеры).
 */
export class DeadlinesScheduleScreen implements BaseScreen {
  readonly id = 'deadlines_schedule';

  async render(ctx: MyContext, notice?: string): Promise<RenderResult> {
    const { config, timeline, settings } = await stageControlService.getPublicDeadlinesSchedule();
    const role = ctx.session.meta?.infoRole || 'student';

    const fmtDate = (iso?: string | null) => {
      if (!iso) return '—';
      return (
        new Date(iso).toLocaleString('ru-RU', {
          timeZone: 'Europe/Moscow',
          day: '2-digit',
          month: '2-digit',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        }) + ' МСК'
      );
    };

    const fmtShort = (d: Date) =>
      d.toLocaleString('ru-RU', {
        timeZone: 'Europe/Moscow',
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });

    let text = `📅 *График всех дедлайнов*\n\n` +
               `🏁 *Основные этапы:*\n` +
               `• Окончание регистрации: *${fmtDate(config?.registrationEnd)}*\n` +
               `• Окончание распределения: *${fmtDate(config?.distributionEnd)}*\n` +
               `• Основной срок сдачи билетов: *${fmtDate(config?.ticketingEnd)}*\n` +
               `• Финальная проверка редакторов: *${config?.editorEnd ? fmtDate(config.editorEnd) : 'Отключён'}*\n\n` +
               `⏱ *Правила сроков:*\n` +
               `• На доработку после замечания: *${settings.reworkEnabled ? `${settings.reworkDays} дн.` : 'Отключено'}*\n` +
               `• На проверку билета редактору: *${settings.editorDeadlinesEnabled ? `${settings.editorCheckDays} дн.` : 'Отключено'}*\n\n`;

    const activePoints = timeline.filter((p) => p.isEnabled);
    text += `📌 *Промежуточные контрольные точки:*\n`;
    if (activePoints.length === 0) {
      text += `_Промежуточные точки не заданы._\n`;
    } else {
      for (const p of activePoints) {
        const icon = p.processedAt ? '✅' : '⏳';
        const stPart = settings.studentCheckpointsEnabled ? `🎓 сдача до *${fmtShort(p.deadlineAt)}*` : '🎓 откл.';
        const edPart = settings.editorDeadlinesEnabled ? `👑 проверка до *${fmtShort(p.editorDeadlineAt)}*` : '👑 откл.';
        text += `${icon} *Этап №${p.index}/${p.totalPoints}:* ${stPart} | ${edPart}\n`;
      }
    }

    if (role === 'student' && ctx.from) {
      try {
        const tickets = await studentService.getTicketsForStudent(ctx.from.id);
        const reworkTickets = tickets.filter(
          (t) => t.status === TicketStatus.ON_REWORK && t.reworkDeadlineAt
        );
        if (reworkTickets.length > 0) {
          text += `\n🔄 *Ваши активные сроки доработки:*\n`;
          for (const t of reworkTickets) {
            text += `• *${escapeMarkdown(t.subjectName)}* — билет *№${t.ticketNumber}*: до *${fmtDate(t.reworkDeadlineAt)}*\n`;
          }
        }
      } catch {}
    }

    if (notice) text += `\n${notice}`;

    return {
      displayType: 'main_menu',
      text,
      reply_markup: new InlineKeyboard().text('⬅️ Назад', 'dl_sched:back'),
    };
  }

  async handle(ctx: MyContext): Promise<BaseScreen | null> {
    if (ctx.callbackQuery?.data === 'dl_sched:back') {
      await ctx.answerCallbackQuery();
      const returnId = ctx.session.meta?.infoReturnScreenId || 'student_ticketing';
      delete ctx.session.meta.infoMode;
      delete ctx.session.meta.infoReturnScreenId;
      delete ctx.session.meta.infoRole;
      return screenFactory.create(returnId);
    }

    return null;
  }
}

