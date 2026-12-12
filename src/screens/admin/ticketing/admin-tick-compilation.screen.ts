import { InlineKeyboard } from 'grammy';
import { existsSync } from 'node:fs';
import { unlink, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { BaseScreen, RenderResult } from '../../base.screen.js';
import { MyContext } from '../../../types/context.js';
import { bot } from '../../../bot.js';
import { messageManager } from '../../../managers/MessageManager.js';
import { chiefEditorService } from '../../../services/ChiefEditorService.js';
import { compilationService } from '../../../services/CompilationService.js';
import { compilationStorage } from '../../../storage/CompilationStorage.js';
import { TicketStatus } from '../../../types/entities.js';
import { paginateItems, appendPaginationButtons } from '../../pagination.js';
import { escapeMarkdown } from '../../../utils/format.js';
import { AdminTicketingScreen } from './admin-ticketing.screen.js';

type CompMode = 'subjects' | 'dashboard' | 'list' | 'ticket_card' | 'import_zip' | 'confirm_broadcast';

/**
 * Экран конвейера сборки итогового конспекта и шпаргалок для Администратора.
 */
export class AdminTickCompilationScreen implements BaseScreen {
  readonly id = 'admin_tick_compilation';

  async render(ctx: MyContext, notice?: string): Promise<RenderResult> {
    if (!ctx.from) throw new Error('Пользователь не найден.');

    const mode = (ctx.session.meta?.compMode as CompMode) || 'subjects';
    const subjectId = ctx.session.meta?.compSubjectId as number | undefined;

    // -----------------------------------------------------------------------
    // РЕЖИМ 1: ВЫБОР ПРЕДМЕТА
    // -----------------------------------------------------------------------
    if (mode === 'subjects' || !subjectId) {
      const subjects = await chiefEditorService.getAllSubjects(ctx.from.id);
      let text =
        `📚 *Сборка конспекта и шпаргалок*\n\n` +
        `Выберите предмет для работы с черновиками \`.md\` и генерации итоговых файлов:`;
      if (notice) text += `\n\n${notice}`;

      const keyboard = new InlineKeyboard();
      for (let i = 0; i < subjects.length; i += 2) {
        const chunk = subjects.slice(i, i + 2);
        for (const sub of chunk) {
          keyboard.text(`📘 ${sub.subjectName}`, `comp_sub:${sub.subjectId}`);
        }
        keyboard.row();
      }
      keyboard.text('⬅️ Назад в панель', 'comp:exit');

      return {
        displayType: 'main_menu',
        text,
        reply_markup: keyboard,
      };
    }

    // -----------------------------------------------------------------------
    // РЕЖИМ 2: ЗАГРУЗКА ПРОВЕРЕННОГО ZIP-АРХИВА ОТ АДМИНА
    // -----------------------------------------------------------------------
    if (mode === 'import_zip') {
      const overview = await compilationService.getSubjectOverview(subjectId);
      let text =
        `📥 *Импорт проверенных черновиков (ZIP)*\n\n` +
        `📘 *Предмет:* ${escapeMarkdown(overview.subjectName)}\n\n` +
        `Отправьте в этот чат \`.zip\`-архив с отредактированными файлами \`ticket_N.md\` (и папкой \`images/\`, если добавляли картинки).\n` +
        `_Все обновлённые билеты автоматически получат новую версию и статус 🟢 Одобрен._`;
      if (notice) text += `\n\n${notice}`;

      return {
        displayType: 'main_menu',
        text,
        reply_markup: new InlineKeyboard().text('❌ Отмена', 'comp:to_dashboard'),
      };
    }

    // -----------------------------------------------------------------------
    // РЕЖИМ 3: СПИСОК ЧЕРНОВИКОВ ПРЕДМЕТА С ПАГИНАЦИЕЙ
    // -----------------------------------------------------------------------
    if (mode === 'list') {
      const overview = await compilationService.getSubjectOverview(subjectId);

      let text =
        `🗂 *Черновики предмета: ${escapeMarkdown(overview.subjectName)}*\n\n` +
        `🟢 — одобрен админом | 🟡 — черновик на проверке\n` +
        `⚪ — ещё не сконвертирован в .md\n\n`;

      const { pageItems, page, totalPages } = paginateItems(
        overview.tickets,
        ctx,
        'comp_list_page',
        (t) => `${t.ticketNumber}. ${t.question}`,
        12,
        2900
      );

      const keyboard = new InlineKeyboard();

      for (const t of pageItems) {
        const icon = t.manifestItem
          ? t.manifestItem.reviewStatus === 'approved'
            ? '🟢'
            : '🟡'
          : '⚪';
        const verTag = t.manifestItem ? ` [v${t.manifestItem.draftVersion}]` : '';
        text += `${icon} *№${t.ticketNumber}*${verTag} — ${escapeMarkdown(t.question.slice(0, 55))}${t.question.length > 55 ? '...' : ''}\n`;
      }

      for (let i = 0; i < pageItems.length; i += 4) {
        const chunk = pageItems.slice(i, i + 4);
        for (const t of chunk) {
          const icon = t.manifestItem
            ? t.manifestItem.reviewStatus === 'approved'
              ? '🟢'
              : '🟡'
            : '⚪';
          keyboard.text(`${icon} №${t.ticketNumber}`, `comp_open_tk:${t.ticketNumber}`);
        }
        keyboard.row();
      }

      appendPaginationButtons(keyboard, page, totalPages, 'comp_pg');
      keyboard.text('⬅️ К управлению предметом', 'comp:to_dashboard');

      if (notice) text += `\n\n${notice}`;

      return {
        displayType: 'main_menu',
        text,
        reply_markup: keyboard,
      };
    }

    // -----------------------------------------------------------------------
    // РЕЖИМ 4: КАРТОЧКА ОДНОГО ЧЕРНОВИКА (ТОЧЕЧНОЕ ОДОБРЕНИЕ ИЛИ ПЕРЕКОНВЕРТАЦИЯ)
    // -----------------------------------------------------------------------
    if (mode === 'ticket_card') {
      const ticketNum = Number(ctx.session.meta?.compTicketNum || 0);
      const overview = await compilationService.getSubjectOverview(subjectId);
      const item = overview.tickets.find((t) => t.ticketNumber === ticketNum);

      if (!item) {
        return {
          displayType: 'main_menu',
          text: '❌ Билет не найден.',
          reply_markup: new InlineKeyboard().text('⬅️ Назад', 'comp:to_list'),
        };
      }

      const m = item.manifestItem;
      const statusText = m
        ? m.reviewStatus === 'approved'
          ? `🟢 Одобрен админом (версия черновика v${m.draftVersion})`
          : `🟡 Черновик на проверке (версия черновика v${m.draftVersion})`
        : '⚪ Ещё не сконвертирован в .md';

      let text =
        `📄 *Черновик билета №${item.ticketNumber}* (${escapeMarkdown(overview.subjectName)})\n\n` +
        `❓ *Вопрос:* ${escapeMarkdown(item.question)}\n\n` +
        `📊 *Статус черновика:* ${statusText}\n` +
        `📁 *Исходник студента:* ${item.hasSourceFile ? '✅ Есть на диске' : '❌ Отсутствует'}`;

      if (notice) text += `\n\n${notice}`;

      const mdPath = compilationStorage.getDraftMarkdownPath(subjectId, item.ticketNumber);
      const documentPath = m && existsSync(mdPath) ? mdPath : undefined;

      const kb = new InlineKeyboard();
      if (m) {
        if (m.reviewStatus === 'approved') {
          kb.text('🟡 Снять одобрение (в черновики)', `comp_tk_unapprove:${item.ticketNumber}`).row();
        } else {
          kb.text('🟢 Одобрить этот .md', `comp_tk_approve:${item.ticketNumber}`).row();
        }
      }

      if (item.hasSourceFile) {
        kb.text('🔄 Переконвертировать из исходника', `comp_tk_reconvert:${item.ticketNumber}`).row();
      }

      kb.text('⬅️ К списку билетов', 'comp:to_list');

      return {
        displayType: 'main_menu',
        text,
        reply_markup: kb,
        documentPath,
      };
    }

    // -----------------------------------------------------------------------
    // РЕЖИМ 4.5: ПОДТВЕРЖДЕНИЕ ЦЕЛЕВОЙ РАССЫЛКИ ГОТОВЫХ МАТЕРИАЛОВ
    // -----------------------------------------------------------------------
    if (mode === 'confirm_broadcast') {
      const eligible = await compilationService.getEligibleRecipientsForSubject(subjectId);

      let text =
        `📨 *Подтверждение рассылки материалов*\n\n` +
        `📘 *Предмет:* ${escapeMarkdown(eligible.subjectName)}\n\n` +
        `👥 *Получатели (без дублей Telegram ID):*\n` +
        `• Студенты с назначенным билетом по предмету: *${eligible.subjectStudentsCount}*\n` +
        `• Пользователи с ролью редактора: *${eligible.editorsCount}*\n` +
        `• Итого уникальных получателей: *${eligible.totalCount}*\n\n` +
        `Будут отправлены 4 файла (\`conspect.pdf\`, \`conspect.docx\`, \`shpory.pdf\`, \`shpory.docx\`) и сопроводительный текст.`;

      if (notice) text += `\n\n${notice}`;

      const kb = new InlineKeyboard();
      if (eligible.totalCount > 0) {
        kb.text('✅ Подтвердить рассылку', 'comp:broadcast_send').row();
      }
      kb.text('❌ Отмена', 'comp:to_dashboard');

      return {
        displayType: 'main_menu',
        text,
        reply_markup: kb,
      };
    }

    // -----------------------------------------------------------------------
    // РЕЖИМ 5: ГЛАВНАЯ ПАНЕЛЬ ПРЕДМЕТА (DASHBOARD)
    // -----------------------------------------------------------------------
    const overview = await compilationService.getSubjectOverview(subjectId);
    const outPaths = compilationStorage.getOutputPaths(subjectId);
    const hasReadyOutputs =
      existsSync(outPaths.conspectPdf) &&
      existsSync(outPaths.conspectDocx) &&
      existsSync(outPaths.shporyPdf) &&
      existsSync(outPaths.shporyDocx);

    let text =
      `📚 *Конвейер сборки: ${escapeMarkdown(overview.subjectName)}*\n\n` +
      `📊 *Сводка по билетам (всего ${overview.totalTickets}):*\n` +
      `• Принято редакторами: *${overview.editorApprovedCount}*\n` +
      `• Сконвертировано в \`.md\`: *${overview.convertedCount}*\n` +
      `• 🟢 Одобрено админом к сборке: *${overview.adminApprovedCount}*\n` +
      `• 🟡 Ожидают проверки админа: *${overview.draftPendingCount}*\n\n` +
      `📦 *Итоговые файлы:* ${hasReadyOutputs ? '✅ Сгенерированы' : '⏳ Ещё не собирались'}`;

    if (notice) text += `\n\n${notice}`;

    const kb = new InlineKeyboard()
      .text('⚙️ Конвертировать принятые в .md', 'comp:batch_convert').row()
      .text('🗂 Список билетов (точечная правка)', 'comp:to_list').row()
      .text('📤 Скачать ZIP черновиков (.md)', 'comp:export_zip')
      .text('📥 Загрузить ZIP (.md)', 'comp:to_import_zip').row()
      .text('🟢 Одобрить все черновики', 'comp:approve_all').row()
      .text('🚀 Собрать Конспект и Шпоры', 'comp:build_all').row();

    if (hasReadyOutputs) {
      kb.text('📥 Скачать готовые PDF и DOCX', 'comp:download_outputs').row()
        .text('📨 Разослать конспект и шпоры', 'comp:confirm_broadcast').row();
    }

    kb.text('⬅️ К выбору предмета', 'comp:to_subjects');

    return {
      displayType: 'main_menu',
      text,
      reply_markup: kb,
    };
  }

  async handle(ctx: MyContext): Promise<BaseScreen | null> {
    if (!ctx.from) return null;

    const mode = (ctx.session.meta?.compMode as CompMode) || 'subjects';
    const subjectId = ctx.session.meta?.compSubjectId as number | undefined;

    if (ctx.callbackQuery?.data) {
      const data = ctx.callbackQuery.data;
      await ctx.answerCallbackQuery();

      if (data === 'noop') return null;

      if (data === 'comp:exit') {
        this.cleanupSession(ctx);
        return new AdminTicketingScreen();
      }

      if (data === 'comp:to_subjects') {
        delete ctx.session.meta.compSubjectId;
        delete ctx.session.meta.compTicketNum;
        delete ctx.session.meta.comp_list_page;
        ctx.session.meta.compMode = 'subjects';
        return this;
      }

      if (data === 'comp:to_dashboard') {
        delete ctx.session.meta.compTicketNum;
        ctx.session.meta.compMode = 'dashboard';
        return this;
      }

      if (data === 'comp:to_list') {
        delete ctx.session.meta.compTicketNum;
        ctx.session.meta.compMode = 'list';
        return this;
      }

      if (data === 'comp:to_import_zip') {
        ctx.session.meta.compMode = 'import_zip';
        return this;
      }

      if (data.startsWith('comp_sub:')) {
        ctx.session.meta.compSubjectId = parseInt(data.split(':')[1], 10);
        ctx.session.meta.compMode = 'dashboard';
        return this;
      }

      if (data.startsWith('comp_pg:')) {
        ctx.session.meta.comp_list_page = parseInt(data.split(':')[1], 10);
        return this;
      }

      if (data.startsWith('comp_open_tk:')) {
        ctx.session.meta.compTicketNum = parseInt(data.split(':')[1], 10);
        ctx.session.meta.compMode = 'ticket_card';
        return this;
      }

      if (!subjectId) return this;

      if (data === 'comp:batch_convert') {
        try {
          const res = await compilationService.convertApprovedTicketsForSubject(subjectId);
          ctx.session.meta.notice =
            `✅ Конвертация завершена!\n` +
            `• Сконвертировано в .md: *${res.converted.length}*\n` +
            `• Пропущено (уже одобрены админом): *${res.skippedAdminApproved.length}*\n` +
            `• Ошибок: *${res.errors.length}*`;
        } catch (e: any) {
          ctx.session.meta.notice = `❌ Ошибка конвертации: ${e.message || e}`;
        }
        return this;
      }

      if (data === 'comp:approve_all') {
        try {
          const count = await compilationService.approveAllDraftsForSubject(subjectId);
          ctx.session.meta.notice = `🟢 Одобрено черновиков: *${count}* шт.`;
        } catch (e: any) {
          ctx.session.meta.notice = `❌ Ошибка: ${e.message || e}`;
        }
        return this;
      }

      if (data === 'comp:export_zip') {
        try {
          const zipPath = await compilationService.exportDraftsZip(subjectId);
          await messageManager.sendMediaToOne(bot, ctx.from.id, zipPath);
          await unlink(zipPath).catch(() => {});
          ctx.session.meta.notice = '✅ ZIP-архив с черновиками .md и картинками отправлен в чат!';
        } catch (e: any) {
          ctx.session.meta.notice = `❌ Ошибка выгрузки ZIP: ${e.message || e}`;
        }
        return this;
      }

      if (data === 'comp:build_all') {
        try {
          const out = await compilationService.compileSubjectOutputs(subjectId);
          await messageManager.sendMediaToOne(bot, ctx.from.id, [
            out.conspectPdf,
            out.conspectDocx,
            out.shporyPdf,
            out.shporyDocx,
          ]);
          ctx.session.meta.notice = `🚀 Сборка завершена (билетов: *${out.includedCount}*)! Все 4 файла отправлены в чат.`;
        } catch (e: any) {
          ctx.session.meta.notice = `❌ Ошибка сборки: ${e.message || e}`;
        }
        return this;
      }

      if (data === 'comp:download_outputs') {
        try {
          const out = compilationStorage.getOutputPaths(subjectId);
          await messageManager.sendMediaToOne(bot, ctx.from.id, [
            out.conspectPdf,
            out.conspectDocx,
            out.shporyPdf,
            out.shporyDocx,
          ]);
          ctx.session.meta.notice = '✅ Готовые файлы конспекта и шпаргалок отправлены в чат!';
        } catch (e: any) {
          ctx.session.meta.notice = `❌ Ошибка отправки файлов: ${e.message || e}`;
        }
        return this;
      }

      if (data === 'comp:confirm_broadcast') {
        ctx.session.meta.compMode = 'confirm_broadcast';
        return this;
      }

      if (data === 'comp:broadcast_send') {
        try {
          const res = await compilationService.broadcastSubjectOutputs(ctx.from.id, subjectId);
          ctx.session.meta.compMode = 'dashboard';
          ctx.session.meta.notice = `✅ Конспект и шпоры по предмету «${escapeMarkdown(res.subjectName)}» разосланы *${res.sentRecipients}* получателям!`;
        } catch (e: any) {
          ctx.session.meta.compMode = 'dashboard';
          ctx.session.meta.notice = `❌ Ошибка рассылки материалов: ${e.message || e}`;
        }
        return this;
      }

      if (data.startsWith('comp_tk_approve:')) {
        const tkNum = parseInt(data.split(':')[1], 10);
        try {
          await compilationService.setTicketReviewStatus(subjectId, tkNum, 'approved');
          ctx.session.meta.notice = `🟢 Черновик билета №${tkNum} одобрен!`;
        } catch (e: any) {
          ctx.session.meta.notice = `❌ Ошибка: ${e.message || e}`;
        }
        return this;
      }

      if (data.startsWith('comp_tk_unapprove:')) {
        const tkNum = parseInt(data.split(':')[1], 10);
        try {
          await compilationService.setTicketReviewStatus(subjectId, tkNum, 'draft');
          ctx.session.meta.notice = `🟡 Одобрение с билета №${tkNum} снято (возвращён в черновики).`;
        } catch (e: any) {
          ctx.session.meta.notice = `❌ Ошибка: ${e.message || e}`;
        }
        return this;
      }

      if (data.startsWith('comp_tk_reconvert:')) {
        const tkNum = parseInt(data.split(':')[1], 10);
        try {
          const updated = await compilationService.reconvertSingleTicket(subjectId, tkNum);
          ctx.session.meta.notice = `🔄 Билет №${tkNum} переконвертирован заново (версия v${updated.draftVersion}, статус: 🟡 Черновик).`;
        } catch (e: any) {
          ctx.session.meta.notice = `❌ Ошибка переконвертации: ${e.message || e}`;
        }
        return this;
      }
    }

    // Приём ZIP-архива от админа в режиме import_zip
    if (mode === 'import_zip' && subjectId && ctx.message?.document) {
      const doc = ctx.message.document;
      const fileName = doc.file_name || '';
      if (!fileName.toLowerCase().endsWith('.zip')) {
        ctx.session.meta.notice = '⚠️ Пожалуйста, отправьте архив именно в формате .zip!';
        return this;
      }

      const tempDir = join(process.cwd(), 'data', 'archives');
      await mkdir(tempDir, { recursive: true });
      const tempZipPath = join(tempDir, `import_${subjectId}_${Date.now()}.zip`);

      try {
        const tgFile = await ctx.api.getFile(doc.file_id);
        await tgFile.download(tempZipPath);
        const { updatedNumbers } = await compilationService.importVerifiedDraftsZip(subjectId, tempZipPath);

        ctx.session.meta.compMode = 'dashboard';
        ctx.session.meta.notice =
          updatedNumbers.length > 0
            ? `✅ Импортировано и автоматически одобрено (🟢) билетов: *${updatedNumbers.length}* (№ ${updatedNumbers.join(', ')})`
            : '⚠️ В архиве не найдено ни одного файла ticket_N.md.';
        return this;
      } catch (e: any) {
        ctx.session.meta.notice = `❌ Ошибка импорта ZIP: ${e.message || e}`;
        return this;
      } finally {
        await unlink(tempZipPath).catch(() => {});
      }
    }

    return null;
  }

  private cleanupSession(ctx: MyContext): void {
    delete ctx.session.meta.compMode;
    delete ctx.session.meta.compSubjectId;
    delete ctx.session.meta.compTicketNum;
    delete ctx.session.meta.comp_list_page;
  }
}
