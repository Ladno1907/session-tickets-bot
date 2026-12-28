import { InlineKeyboard } from 'grammy';
import { BaseScreen, RenderResult } from '../../base.screen.js';
import { MyContext } from '../../../types/context.js';
import { stageControlService } from '../../../services/StageControlService.js';
import { userManagementService } from '../../../services/UserManagementService.js';
import { screenFactory } from '../../screenFactory.js';
import { escapeMarkdown } from '../../../utils/format.js';
import { paginateItems, appendPaginationButtons, setPaginationPage, clearPaginationPage } from '../../pagination.js';
import {
  handleConfirmationCallback,
  clearPendingConfirmation,
} from '../../confirmation.js';

type DeadlinesMode =
  | 'overview'
  | 'add_date'
  | 'set_editor_end'
  | 'set_rework_days'
  | 'set_check_days'
  | 'misses'
  | 'confirm_expel';

/**
 * Экран управления всеми сроками и дедлайнами (доступен с этапа `PREPARATION`).
 */
export class AdminTickDeadlinesScreen implements BaseScreen {
  readonly id = 'admin_tick_deadlines';

  async render(ctx: MyContext, notice?: string): Promise<RenderResult> {
    if (!ctx.from) throw new Error('Пользователь не найден.');

    const mode = (ctx.session.meta?.dlMode as DeadlinesMode) || 'overview';
    const keyboard = new InlineKeyboard();
    let text = '';

    // -----------------------------------------------------------------------
    // РЕЖИМ 1: ПОДТВЕРЖДЕНИЕ ОТЧИСЛЕНИЯ УЧАСТНИКА
    // -----------------------------------------------------------------------
    if (mode === 'confirm_expel') {
      const targetUid = ctx.session.meta?.expelTargetUid;
      const targetName = ctx.session.meta?.expelTargetName || `ID ${targetUid}`;

      text = `⛔ *Подтверждение отчисления (дисквалификации)*\n\n` +
             `Вы уверены, что хотите дисквалифицировать участника *${escapeMarkdown(targetName)}*?\n\n` +
             `• Все его билеты (включая уже сданные) будут временно переданы соответствующим редакторам.\n` +
             `• Доступ к личному кабинету /user для участника закроется.`;

      return {
        displayType: 'main_menu',
        text,
        reply_markup: new InlineKeyboard()
          .text('⛔ Да, отчислить участника', `dl_expel_confirm:${targetUid}`).row()
          .text('❌ Отмена', 'dl:mode_misses'),
      };
    }

    // -----------------------------------------------------------------------
    // РЕЖИМ 2: ВВОД ДАТЫ (ПРОМЕЖУТОЧНЫЙ ДЕДЛАЙН ИЛИ ДЕДЛАЙН РЕДАКТОРА)
    // -----------------------------------------------------------------------
    if (mode === 'add_date' || mode === 'set_editor_end') {
      const isEditorEnd = mode === 'set_editor_end';
      text = isEditorEnd
        ? `👑 *Финальный дедлайн проверки для редакторов*\n\n` +
          `Введите дату в формате \`YYYY-MM-DD\` (время установится на *23:00 МСК*), либо нажмите «Отключить дедлайн редактора»:`
        : `📅 *Новый промежуточный дедлайн*\n\n` +
          `Введите дату сдачи для студентов в формате \`YYYY-MM-DD\` (время установится на *23:00 МСК*):`;

      if (notice) text += `\n\n${notice}`;

      const kb = new InlineKeyboard();
      if (isEditorEnd) {
        kb.text('🚫 Отключить дедлайн редактора', 'dl:clear_editor_end').row();
      }
      kb.text('❌ Отмена', 'dl:mode_overview');

      return {
        displayType: 'main_menu',
        text,
        reply_markup: kb,
      };
    }

    // -----------------------------------------------------------------------
    // РЕЖИМ 3: ВВОД КОЛИЧЕСТВА ДНЕЙ (ДОРАБОТКА ИЛИ ПРОВЕРКА РЕДАКТОРОМ)
    // -----------------------------------------------------------------------
    if (mode === 'set_rework_days' || mode === 'set_check_days') {
      const isRework = mode === 'set_rework_days';
      text = isRework
        ? `🔄 *Срок на доработку билета*\n\nВведите целое количество дней (от 1 до 60), которое даётся студенту после возврата билета на доработку:`
        : `👑 *Срок проверки билета редактором*\n\nВведите целое количество дней (от 1 до 60), которое даётся редактору на проверку после сдачи/пересдачи билета:`;

      if (notice) text += `\n\n${notice}`;

      return {
        displayType: 'main_menu',
        text,
        reply_markup: new InlineKeyboard().text('❌ Отмена', 'dl:mode_overview'),
      };
    }

    // -----------------------------------------------------------------------
    // РЕЖИМ 4: УПРАВЛЕНИЕ СРЫВАМИ (СТУДЕНТЫ + РЕДАКТОРЫ) И ОТЧИСЛЕНИЕ
    // -----------------------------------------------------------------------
    if (mode === 'misses') {
      const participants = await userManagementService.getStudentsMissesList(ctx.from.id);
      const expulsionCandidates = participants.filter((s) => s.isStudent && s.missedDeadlines >= 2);

      text = `🚨 *Срывы дедлайнов и кандидаты на отчисление*\n\n`;

      if (expulsionCandidates.length > 0) {
        text += `⛔ *На отчисление (2+ срыва студента):*\n` +
                expulsionCandidates
                  .map((s) => `  • *${escapeMarkdown(s.userName)}* — ${s.missedDeadlines} срыв.`)
                  .join('\n') +
                `\n\n`;
      } else {
        text += `✅ Кандидатов на отчисление (2+ срыва) пока нет.\n\n`;
      }

      text += `📋 *Участники (🎓 ст. / 👑 ред. — счётчики срывов):*\n`;

      const { pageItems, page, totalPages } = paginateItems(
        participants,
        ctx,
        'dl_misses_page',
        (s) => `${s.userName} (${s.missedDeadlines}/${s.editorMissedDeadlines})`,
        7,
        2700
      );

      for (const s of pageItems) {
        const badge = s.missedDeadlines >= 2 ? '🚨' : s.missedDeadlines >= 1 || s.editorMissedDeadlines >= 1 ? '⚠️' : '✅';
        const counters = new Array<string>();
        if (s.isStudent) counters.push(`🎓 ${s.missedDeadlines}`);
        if (s.isEditor) counters.push(`👑 ${s.editorMissedDeadlines}`);

        text += `${badge} *${escapeMarkdown(s.userName)}* — ${counters.join(' | ')}\n`;

        const shortName = s.userName.split(' ')[0] || s.userName;
        keyboard.text(`${badge} ${shortName}`, 'noop');
        if (s.isStudent) {
          keyboard
            .text(`🎓-${s.missedDeadlines}`, `dl_miss_adj:${s.telegramId}:-1:student`)
            .text(`🎓+`, `dl_miss_adj:${s.telegramId}:1:student`);
        }
        if (s.isEditor) {
          keyboard
            .text(`👑-${s.editorMissedDeadlines}`, `dl_miss_adj:${s.telegramId}:-1:editor`)
            .text(`👑+`, `dl_miss_adj:${s.telegramId}:1:editor`);
        }
        if (s.isStudent) {
          keyboard.text('⛔', `dl_expel_ask:${s.telegramId}`);
        }
        keyboard.row();
      }

      appendPaginationButtons(keyboard, page, totalPages, 'dl_misses_pg');
      keyboard
        .text('📥 Скачать журнал срывов (.md)', 'dl:download_violations').row()
        .text('⬅️ Назад к дедлайнам', 'dl:mode_overview');

      if (notice) text += `\n${notice}`;

      return {
        displayType: 'main_menu',
        text,
        reply_markup: keyboard,
      };
    }

    // -----------------------------------------------------------------------
    // РЕЖИМ 5: ОБЗОР ВСЕХ ДЕДЛАЙНОВ, НАСТРОЕК И ТЕКУЩИХ ДОЛЖНИКОВ
    // -----------------------------------------------------------------------
    const { timeline, fullSettings, editorEnd, nextPoint, currentDebtors } =
      await stageControlService.getCheckpointsOverview(ctx.from.id);

    const edEndText = editorEnd
      ? new Date(editorEnd).toLocaleString('ru-RU', {
          timeZone: 'Europe/Moscow',
          day: '2-digit',
          month: '2-digit',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        }) + ' МСК'
      : '🔴 Отключён';

    text = `⏱ *Управление дедлайнами и сроками*\n\n` +
           `👑 *Финальный дедлайн редакторов:* ${edEndText}\n` +
           `🔄 *На доработку студенту:* *${fullSettings.reworkDays} дн.* (${fullSettings.reworkEnabled ? '🟢 ВКЛ' : '🔴 ВЫКЛ'})\n` +
           `⏳ *На проверку редактору:* *${fullSettings.editorCheckDays} дн.*\n\n` +
           `📅 *Промежуточные контрольные точки:*\n`;

    if (timeline.length === 0) {
      text += `_Промежуточные точки не заданы._\n`;
    } else {
      for (const p of timeline) {
        const stStr = p.deadlineAt.toLocaleString('ru-RU', {
          timeZone: 'Europe/Moscow',
          day: '2-digit',
          month: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        });
        const edStr = p.editorDeadlineAt.toLocaleString('ru-RU', {
          timeZone: 'Europe/Moscow',
          day: '2-digit',
          month: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        });
        const stateIcon = !p.isEnabled ? '⏸' : p.processedAt ? '✅' : '⏳';
        const titlePrefix = p.isEnabled ? `Этап №${p.index}` : 'Отключён';
        text += `${stateIcon} *${titlePrefix}:* 🎓 ${stStr} | 👑 ${edStr}\n`;

        const delKey = `dl:del:${p.checkpointId}`;
        if (ctx.session.meta?.pendingConfirmKey === delKey) {
          keyboard
            .text('⚠️ Точно удалить?', `confirm_yes:${delKey}`)
            .text('❌ Отмена', 'confirm_cancel')
            .row();
        } else {
          keyboard
            .text(`${p.isEnabled ? '🟢' : '⏸'} ${stStr.split(',')[0]}`, `dl:toggle_cp:${p.checkpointId}`)
            .text('🗑 Удалить', `confirm_ask:${delKey}`)
            .row();
        }
      }
    }

    if (nextPoint) {
      text += `\n📉 *Отстают от графика к Этапу №${nextPoint.index} из ${nextPoint.totalPoints} (${currentDebtors.length} чел.):*\n`;
      if (currentDebtors.length === 0) {
        text += `_Все студенты укладываются в норму!_\n`;
      } else {
        const preview = currentDebtors.slice(0, 10).map((d, i) => {
          const subStr = d.subjects.map((s) => `${s.subjectName}: ${s.submitted}/${s.required}`).join(', ');
          return `${i + 1}. *${escapeMarkdown(d.userName)}* — _${escapeMarkdown(subStr)}_`;
        });
        text += preview.join('\n') + '\n';
        if (currentDebtors.length > 10) {
          text += `_...и ещё ${currentDebtors.length - 10} чел._\n`;
        }
      }
    }

    if (notice) text += `\n${notice}`;

    keyboard
      .text('➕ Добавить контрольную точку', 'dl:add').row()
      .text('👑 Дедлайн редакторов', 'dl:set_editor_end')
      .text(`🔄 Доработка: ${fullSettings.reworkDays} дн.`, 'dl:set_rework_days').row()
      .text(`⏳ Проверка: ${fullSettings.editorCheckDays} дн.`, 'dl:set_check_days')
      .text(`${fullSettings.reworkEnabled ? '🟢 Таймер доработки' : '🔴 Таймер доработки'}`, 'dl:tog:deadlines.rework_enabled').row()
      .text(`${fullSettings.studentCheckpointsEnabled ? '🟢 Точки студентов' : '🔴 Точки студентов'}`, 'dl:tog:deadlines.student_checkpoints_enabled')
      .text(`${fullSettings.editorDeadlinesEnabled ? '🟢 Квоты редакторов' : '🔴 Квоты редакторов'}`, 'dl:tog:deadlines.editor_deadlines_enabled').row()
      .text(`${fullSettings.studentRemind ? '🔔 Напом. ст.' : '🔕 Напом. ст.'}`, 'dl:tog:reminders.student_enabled')
      .text(`${fullSettings.reworkRemind ? '🔔 Напом. дор.' : '🔕 Напом. дор.'}`, 'dl:tog:reminders.rework_enabled')
      .text(`${fullSettings.editorRemind ? '🔔 Напом. ред.' : '🔕 Напом. ред.'}`, 'dl:tog:reminders.editor_enabled').row()
      .text('🚨 Срывы и отчисления', 'dl:mode_misses')
      .text('📥 Журнал срывов', 'dl:download_violations').row()
      .text('⬅️ Назад', 'dl:back');

    return {
      displayType: 'main_menu',
      text,
      reply_markup: keyboard,
    };
  }

  async handle(ctx: MyContext): Promise<BaseScreen | null> {
    if (!ctx.from) return null;

    const mode = (ctx.session.meta?.dlMode as DeadlinesMode) || 'overview';

    if (ctx.callbackQuery?.data) {
      const confirmRes = await handleConfirmationCallback(ctx);
      if (confirmRes.state === 'pending' || confirmRes.state === 'cancelled') return this;

      const data = confirmRes.state === 'confirmed' ? confirmRes.actionKey : ctx.callbackQuery?.data;
      if (!data) return null;

      if (confirmRes.state === 'none') {
        await ctx.answerCallbackQuery();
        clearPendingConfirmation(ctx);
      }

      if (data === 'noop') return null;

      if (data === 'dl:back') {
        const returnId = ctx.session.meta?.dlReturnScreenId || 'admin_ticketing';
        delete ctx.session.meta.dlMode;
        delete ctx.session.meta.dlReturnScreenId;
        clearPaginationPage(ctx, 'dl_misses_page');
        return screenFactory.create(returnId);
      }

      if (data === 'dl:mode_overview') {
        ctx.session.meta.dlMode = 'overview';
        return this;
      }

      if (data === 'dl:mode_misses') {
        delete ctx.session.meta.expelTargetUid;
        delete ctx.session.meta.expelTargetName;
        ctx.session.meta.dlMode = 'misses';
        setPaginationPage(ctx, 'dl_misses_page', 0);
        return this;
      }

      if (data === 'dl:add') {
        ctx.session.meta.dlMode = 'add_date';
        return this;
      }

      if (data === 'dl:set_editor_end') {
        ctx.session.meta.dlMode = 'set_editor_end';
        return this;
      }

      if (data === 'dl:clear_editor_end') {
        await stageControlService.setDeadlines(ctx.from.id, { editorEnd: null });
        ctx.session.meta.dlMode = 'overview';
        ctx.session.meta.notice = '🚫 Финальный дедлайн редакторов отключён.';
        return this;
      }

      if (data === 'dl:set_rework_days') {
        ctx.session.meta.dlMode = 'set_rework_days';
        return this;
      }

      if (data === 'dl:set_check_days') {
        ctx.session.meta.dlMode = 'set_check_days';
        return this;
      }

      if (data.startsWith('dl:tog:')) {
        const settingKey = data.slice('dl:tog:'.length);
        await stageControlService.toggleDeadlineSettingKey(ctx.from.id, settingKey, true);
        return this;
      }

      if (data.startsWith('dl:toggle_cp:')) {
        const cpId = parseInt(data.split(':')[2], 10);
        await stageControlService.toggleCheckpointEnabled(ctx.from.id, cpId);
        return this;
      }

      if (data.startsWith('dl:del:')) {
        const cpId = parseInt(data.split(':')[2], 10);
        await stageControlService.removeCheckpoint(ctx.from.id, cpId);
        ctx.session.meta.notice = '🗑 Контрольная точка удалена.';
        return this;
      }

      if (data === 'dl:download_violations') {
        try {
          await stageControlService.sendViolationsLogToAdmin(ctx.from.id);
          ctx.session.meta.notice = '✅ Журнал срывов дедлайнов (`violations.md`) отправлен в чат!';
        } catch (e: any) {
          ctx.session.meta.notice = `⚠️ ${e.message || e}`;
        }
        return this;
      }

      if (data.startsWith('dl_misses_pg:')) {
        const [, rawPage] = data.split(':');
        setPaginationPage(ctx, 'dl_misses_page', parseInt(rawPage, 10));
        return this;
      }

      if (data.startsWith('dl_miss_adj:')) {
        const [, rawUid, rawDelta, rawRole] = data.split(':');
        const targetUid = parseInt(rawUid, 10);
        const delta = parseInt(rawDelta, 10);
        const role = rawRole === 'editor' ? 'editor' : 'student';
        await userManagementService.adjustUserMissedDeadlines(ctx.from.id, targetUid, delta, role);
        return this;
      }

      if (data.startsWith('dl_expel_ask:')) {
        const [, rawUid] = data.split(':');
        const targetUid = parseInt(rawUid, 10);
        const students = await userManagementService.getStudentsMissesList(ctx.from.id);
        const found = students.find((s) => s.telegramId === targetUid);

        ctx.session.meta.expelTargetUid = targetUid;
        ctx.session.meta.expelTargetName = found?.userName || `ID ${targetUid}`;
        ctx.session.meta.dlMode = 'confirm_expel';
        return this;
      }

      if (data.startsWith('dl_expel_confirm:')) {
        const [, rawUid] = data.split(':');
        const targetUid = parseInt(rawUid, 10);

        try {
          const res = await userManagementService.expelStudent(ctx.from.id, targetUid);
          delete ctx.session.meta.expelTargetUid;
          delete ctx.session.meta.expelTargetName;
          ctx.session.meta.dlMode = 'misses';
          ctx.session.meta.notice =
            `⛔ Участник *${escapeMarkdown(res.userName)}* отчислен!\n` +
            `Передано редакторам билетов: *${res.transferredCount}* шт.`;
          return this;
        } catch (e: any) {
          ctx.session.meta.dlMode = 'misses';
          ctx.session.meta.notice = `❌ Ошибка отчисления: ${e.message || e}`;
          return this;
        }
      }
    }

    if ((mode === 'add_date' || mode === 'set_editor_end') && ctx.message?.text) {
      const input = ctx.message.text.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) {
        ctx.session.meta.notice = '⚠️ Неверный формат! Введите дату строго как YYYY-MM-DD:';
        return this;
      }
      try {
        const [year, month, day] = input.split('-').map(Number);
        const isoDate = new Date(Date.UTC(year, month - 1, day, 20, 0, 0, 0)).toISOString();

        if (mode === 'set_editor_end') {
          await stageControlService.setDeadlines(ctx.from.id, { editorEnd: isoDate });
          ctx.session.meta.notice = `✅ Финальный дедлайн редакторов установлен на *${input} 23:00 МСК*!`;
        } else {
          await stageControlService.addCheckpoint(ctx.from.id, isoDate);
          ctx.session.meta.notice = `✅ Контрольная точка на *${input} 23:00 МСК* добавлена!`;
        }
        ctx.session.meta.dlMode = 'overview';
        return this;
      } catch (e: any) {
        ctx.session.meta.notice = `❌ Ошибка сохранения: ${e.message || e}`;
        return this;
      }
    }

    if ((mode === 'set_rework_days' || mode === 'set_check_days') && ctx.message?.text) {
      const days = parseInt(ctx.message.text.trim(), 10);
      try {
        const key = mode === 'set_rework_days' ? 'deadlines.rework_days' : 'deadlines.editor_check_days';
        await stageControlService.setDeadlineDays(ctx.from.id, key, days);
        ctx.session.meta.dlMode = 'overview';
        ctx.session.meta.notice = `✅ Установлено: *${days} дн.*`;
        return this;
      } catch (e: any) {
        ctx.session.meta.notice = `⚠️ ${e.message || e}`;
        return this;
      }
    }

    return null;
  }
}

