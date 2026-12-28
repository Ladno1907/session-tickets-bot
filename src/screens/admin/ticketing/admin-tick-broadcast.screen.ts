import { InlineKeyboard } from 'grammy';
import { BaseScreen, RenderResult } from '../../base.screen.js';
import { MyContext } from '../../../types/context.js';
import { chiefEditorService } from '../../../services/ChiefEditorService.js';
import { stageControlService } from '../../../services/StageControlService.js';
import { userManagementService } from '../../../services/UserManagementService.js';
import { broadcastService } from '../../../services/BroadcastService.js';
import { escapeMarkdown } from '../../../utils/format.js';
import { AdminTicketingScreen } from './admin-ticketing.screen.js';
import {
  appendConfirmableButton,
  handleConfirmationCallback,
  clearPendingConfirmation,
} from '../../confirmation.js';

type BroadcastMode =
  | 'all'
  | 'students'
  | 'editors'
  | 'students_by_sub'
  | 'editors_by_sub'
  | 'by_fio'
  | 'debtors';

type BroadcastStep =
  | 'select_mode'
  | 'select_subjects'
  | 'select_fio'
  | 'attach_files'
  | 'input_text';

interface AttachedDoc {
  fileId: string;
  fileName: string;
  kind?: 'document' | 'photo';
}

/**
 * Экран массовой рассылки объявлений администратора с гибкими фильтрами
 * и поддержкой прикрепления до 10 документов (альбомом).
 */
export class AdminTickBroadcastScreen implements BaseScreen {
  readonly id = 'admin_tick_broadcast';

  async render(ctx: MyContext, notice?: string): Promise<RenderResult> {
    if (!ctx.from) throw new Error('Пользователь не найден.');

    const mode = ctx.session.meta?.bcMode as BroadcastMode | undefined;
    const step = (ctx.session.meta?.bcStep as BroadcastStep) || 'select_mode';

    const keyboard = new InlineKeyboard();
    let text = `📢 *Массовая рассылка сообщений*\n\n`;

    if (step === 'select_mode' || !mode) {
      text += `Выберите кому отправить объявление:`;
      keyboard
        .text('👥 Всем участникам', 'bc_mode:all').row()
        .text('🎓 Всем студентам', 'bc_mode:students').row()
        .text('👑 Всем редакторам', 'bc_mode:editors').row()
        .text('📘 Студентам по предмету(-ам)', 'bc_mode:students_by_sub').row()
        .text('👑 Редакторам по предмету(-ам)', 'bc_mode:editors_by_sub').row()
        .text('👤 Выборочно по ФИ', 'bc_mode:by_fio').row()
        .text('⏰ Должникам (по графику дедлайнов)', 'bc_mode:debtors').row()
        .text('⬅️ Отмена', 'bc_act:cancel');
    } else if (step === 'select_subjects') {
      const selectedIds: number[] = ctx.session.meta?.bcSubjectIds || [];
      const subjects = await chiefEditorService.getAllSubjects(ctx.from.id);
      const roleTitle = mode === 'students_by_sub' ? 'студентов' : 'редакторов';

      text += `📚 *Выбор предметов для ${roleTitle}*\n\n` +
              `Отметьте один или несколько предметов и нажмите «Далее»:`;

      for (const sub of subjects) {
        const checked = selectedIds.includes(sub.subjectId) ? '✅ ' : '⬜ ';
        keyboard.text(`${checked}${sub.subjectName}`, `bc_sub_toggle:${sub.subjectId}`).row();
      }

      if (selectedIds.length > 0) {
        keyboard.text(`➡️ Далее (выбрано: ${selectedIds.length})`, 'bc_act:subjects_done').row();
      }
      keyboard.text('⬅️ Назад', 'bc_act:reset');
    } else if (step === 'select_fio') {
      const users = await userManagementService.getAllRegisteredUsers(ctx.from.id);
      text += `👤 *Выборочная рассылка по ФИ*\n\n` +
              `Введите *номера из списка* или *Фамилии / Имена* через запятую:\n\n`;

      if (users.length === 0) {
        text += `_В системе нет зарегистрированных пользователей._`;
      } else {
        const listLines = users.map((u, idx) => `${idx + 1}. ${escapeMarkdown(u.name)}`);
        const joined = listLines.join('\n');
        text += joined.length > 3200
          ? joined.slice(0, 3200) + '\n_...список обрезан, используйте поиск по фамилии_'
          : joined;
      }

      keyboard.text('⬅️ Назад', 'bc_act:reset');
    } else if (step === 'attach_files') {
      const recipients: number[] = ctx.session.meta?.bcRecipients || [];
      const docs: AttachedDoc[] = ctx.session.meta?.bcDocs || [];

      text += `📎 *Прикрепление файлов (необязательно)*\n\n` +
              `🎯 Получателей: *${recipients.length}*\n` +
              `📁 Прикреплено файлов: *${docs.length}/10*\n\n`;

      if (docs.length > 0) {
        text += docs.map((d, i) => `${i + 1}. \`${escapeMarkdown(d.fileName)}\``).join('\n') + '\n\n';
      }

      text += docs.length < 10
        ? `Отправьте *файл (документ)* или *фото* в этот чат (можно кидать по одному или пачкой; чтобы не смешивать типы в альбоме, лучше отправлять без сжатия как «Файл»), либо нажмите кнопку ниже:`
        : `Достигнут лимит в 10 вложений на один альбом. Нажмите «Далее к тексту»:`;

      if (docs.length > 0) {
        keyboard
          .text(`➡️ Далее к тексту (${docs.length} файл.)`, 'bc_act:files_done').row()
          .text('🗑 Очистить файлы', 'bc_act:clear_files').row();
      } else {
        keyboard.text('⏭ Пропустить (только текст)', 'bc_act:files_done').row();
      }
      keyboard.text('❌ Отмена', 'bc_act:cancel');
    } else if (step === 'input_text') {
      const recipients: number[] = ctx.session.meta?.bcRecipients || [];
      const docs: AttachedDoc[] = ctx.session.meta?.bcDocs || [];

      text += `✏️ *Ввод текста объявления*\n\n` +
              `🎯 Получателей: *${recipients.length}*\n` +
              `📎 Прикреплено файлов: *${docs.length}*\n`;

      if (docs.length > 0) {
        text += docs.map((d, i) => `${i + 1}. \`${escapeMarkdown(d.fileName)}\``).join('\n') + `\n\n`;
        text += `Отправьте текстовое сообщение (до 1024 символов — подписью к вложениям, длиннее — отдельным сообщением следом) или нажмите «Отправить только файлы»:`;
        appendConfirmableButton(
          keyboard,
          ctx,
          'bc_act:send_only_files',
          '📤 Отправить только файлы (без текста)',
          `⚠️ Отправить (${recipients.length} чел.)?`
        );
      } else {
        text += `\nОтправьте следующим текстовым сообщением текст объявления — бот разошлёт его выбранным участникам:`;
      }

      keyboard
        .text('📎 Изменить файлы', 'bc_act:back_to_files').row()
        .text('❌ Отмена', 'bc_act:cancel');
    }

    if (notice) {
      text += `\n\n${notice}`;
    }

    return {
      displayType: 'main_menu',
      text,
      reply_markup: keyboard,
    };
  }

  async handle(ctx: MyContext): Promise<BaseScreen | null> {
    if (!ctx.from) return null;

    if (ctx.callbackQuery?.data) {
      const confirmRes = await handleConfirmationCallback(ctx);
      if (confirmRes.state === 'pending' || confirmRes.state === 'cancelled') return this;

      const data = confirmRes.state === 'confirmed' ? confirmRes.actionKey : ctx.callbackQuery.data;
      if (!data) return null;

      if (confirmRes.state === 'none') {
        await ctx.answerCallbackQuery();
        clearPendingConfirmation(ctx);
      }

      if (data === 'bc_act:cancel') {
        this.cleanupSession(ctx);
        return new AdminTicketingScreen();
      }

      if (data === 'bc_act:reset') {
        this.cleanupSession(ctx);
        return this;
      }

      if (data.startsWith('bc_mode:')) {
        const [, mode] = data.split(':');
        ctx.session.meta.bcMode = mode as BroadcastMode;

        if (mode === 'all' || mode === 'students' || mode === 'editors') {
          ctx.session.meta.bcRecipients = await broadcastService.getRecipientIds(ctx.from.id, mode);
          ctx.session.meta.bcDocs = [];
          ctx.session.meta.bcStep = 'attach_files';
          return this;
        }

        if (mode === 'students_by_sub' || mode === 'editors_by_sub') {
          ctx.session.meta.bcSubjectIds = [];
          ctx.session.meta.bcStep = 'select_subjects';
          return this;
        }

        if (mode === 'by_fio') {
          ctx.session.meta.bcStep = 'select_fio';
          return this;
        }

        if (mode === 'debtors') {
          const { nextPoint, currentDebtors } = await stageControlService.getCheckpointsOverview(ctx.from.id);
          if (!nextPoint || currentDebtors.length === 0) {
            ctx.session.meta.notice = '🎉 Должников по текущему дедлайну не найдено!';
            return this;
          }

          ctx.session.meta.bcRecipients = currentDebtors.map((d) => d.telegramId);
          ctx.session.meta.bcDocs = [];
          ctx.session.meta.bcStep = 'attach_files';

          const listText = currentDebtors
            .map((d, i) => {
              const sStr = d.subjects.map((s) => `${s.subjectName}: ${s.submitted}/${s.required}`).join(', ');
              return `${i + 1}. *${escapeMarkdown(d.userName)}* (${escapeMarkdown(sStr)})`;
            })
            .join('\n');

          ctx.session.meta.notice = `⏰ *Должники Этапа №${nextPoint.index} (${currentDebtors.length} чел.):*\n${listText}`;
          return this;
        }
      }

      if (data.startsWith('bc_sub_toggle:')) {
        const [, rawId] = data.split(':');
        const subId = parseInt(rawId, 10);
        const current: number[] = ctx.session.meta.bcSubjectIds || [];
        ctx.session.meta.bcSubjectIds = current.includes(subId)
          ? current.filter((id) => id !== subId)
          : [...current, subId];
        return this;
      }

      if (data === 'bc_act:subjects_done') {
        const mode = ctx.session.meta.bcMode as 'students_by_sub' | 'editors_by_sub';
        const subjectIds: number[] = ctx.session.meta.bcSubjectIds || [];
        const role = mode === 'students_by_sub' ? 'students' : 'editors';

        const recipients = await broadcastService.getRecipientsBySubjects(ctx.from.id, role, subjectIds);
        if (recipients.length === 0) {
          ctx.session.meta.notice = '⚠️ По выбранным предметам не найдено ни одного получателя.';
          return this;
        }

        ctx.session.meta.bcRecipients = recipients;
        ctx.session.meta.bcDocs = [];
        ctx.session.meta.bcStep = 'attach_files';
        return this;
      }

      if (data === 'bc_act:clear_files') {
        ctx.session.meta.bcDocs = [];
        return this;
      }

      if (data === 'bc_act:files_done') {
        ctx.session.meta.bcStep = 'input_text';
        return this;
      }

      if (data === 'bc_act:back_to_files') {
        ctx.session.meta.bcStep = 'attach_files';
        return this;
      }

      if (data === 'bc_act:send_only_files') {
        return this.executeBroadcast(ctx);
      }
    }

    const step = ctx.session.meta?.bcStep as BroadcastStep | undefined;

    if (step === 'select_fio' && ctx.message?.text) {
      const { matched, missed } = await broadcastService.resolveUsersByQuery(
        ctx.from.id,
        ctx.message.text
      );

      if (matched.length === 0) {
        ctx.session.meta.notice = `⚠️ Никто не найден по запросу: ${escapeMarkdown(ctx.message.text)}. Попробуйте снова:`;
        return this;
      }

      ctx.session.meta.bcRecipients = matched.map((m) => m.telegramId);
      ctx.session.meta.bcDocs = [];
      ctx.session.meta.bcStep = 'attach_files';

      const namesList = matched.map((m) => escapeMarkdown(m.name)).join(', ');
      let info = `✅ Выбраны: *${namesList}*`;
      if (missed.length > 0) {
        info += `\n⚠️ Не найдены: ${escapeMarkdown(missed.join(', '))}`;
      }
      ctx.session.meta.notice = info;
      return this;
    }

    if (step === 'attach_files') {
      if (ctx.message?.document) {
        const docs: AttachedDoc[] = ctx.session.meta.bcDocs || [];
        if (docs.length >= 10) {
          ctx.session.meta.notice = '⚠️ Максимум 10 вложений в одном альбоме! Нажмите «Далее к тексту».';
          return this;
        }

        if (docs.some((d) => d.kind === 'photo')) {
          ctx.session.meta.notice = '⚠️ Telegram не позволяет смешивать сжатые фото и документы в одном альбоме. Очистите вложения и отправьте всё без сжатия как «Файл».';
          return this;
        }

        const doc = ctx.message.document;
        docs.push({
          fileId: doc.file_id,
          fileName: doc.file_name || `document_${docs.length + 1}`,
          kind: 'document',
        });
        ctx.session.meta.bcDocs = docs;
        return this;
      }

      if (ctx.message?.photo && ctx.message.photo.length > 0) {
        const docs: AttachedDoc[] = ctx.session.meta.bcDocs || [];
        if (docs.length >= 10) {
          ctx.session.meta.notice = '⚠️ Максимум 10 вложений в одном альбоме! Нажмите «Далее к тексту».';
          return this;
        }

        if (docs.some((d) => (d.kind ?? 'document') === 'document')) {
          ctx.session.meta.notice = '⚠️ К документам нельзя добавить сжатое фото в тот же альбом. Отправьте изображение без сжатия как «Файл» (документ).';
          return this;
        }

        const largestPhoto = ctx.message.photo[ctx.message.photo.length - 1];
        docs.push({
          fileId: largestPhoto.file_id,
          fileName: `photo_${docs.length + 1}.jpg`,
          kind: 'photo',
        });
        ctx.session.meta.bcDocs = docs;
        return this;
      }

      if (ctx.message) {
        ctx.session.meta.notice = '⚠️ На этом шаге нужно отправить файл (документ), фото или нажать кнопку на клавиатуре.';
        return this;
      }
    }

    if (step === 'input_text' && ctx.message?.text) {
      const msgText = ctx.message.text.trim();
      if (!msgText) return this;
      return this.executeBroadcast(ctx, msgText);
    }

    return null;
  }

  private async executeBroadcast(ctx: MyContext, rawText?: string): Promise<BaseScreen> {
    const recipients: number[] = ctx.session.meta?.bcRecipients || [];
    const docs: AttachedDoc[] = ctx.session.meta?.bcDocs || [];
    const mode = ctx.session.meta?.bcMode as string | undefined;

    try {
      const res = await broadcastService.executeBroadcast({
        adminTelegramId: ctx.from!.id,
        recipientIds: recipients,
        rawText,
        attachments: docs,
        audienceLabel: mode,
      });

      this.cleanupSession(ctx);
      ctx.session.meta.notice = `✅ Рассылка успешно отправлена *${res.sentCount}* получателям (сохранено файлов: ${res.savedFilesCount})!`;
      return new AdminTicketingScreen();
    } catch (e: any) {
      this.cleanupSession(ctx);
      ctx.session.meta.notice = `❌ Ошибка рассылки: ${e.message || e}`;
      return new AdminTicketingScreen();
    }
  }

  private cleanupSession(ctx: MyContext): void {
    delete ctx.session.meta.bcMode;
    delete ctx.session.meta.bcStep;
    delete ctx.session.meta.bcSubjectIds;
    delete ctx.session.meta.bcRecipients;
    delete ctx.session.meta.bcDocs;
  }
}
