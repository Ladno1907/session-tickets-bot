import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readFile, unlink } from 'node:fs/promises';
import { bot } from '../bot.js';
import { messageManager } from '../managers/MessageManager.js';
import { db } from '../database/client.js';
import { TicketStatus } from '../types/entities.js';
import { subjectRepository } from '../database/repositories/SubjectRepo.js';
import { ticketRepository } from '../database/repositories/TicketRepo.js';
import { userRepository } from '../database/repositories/UserRepo.js';
import { ticketSheetRepository } from '../database/sheetRepositories/TicketSheetRepository.js';
import { ticketFileStorage } from '../storage/TicketFileStorage.js';
import {
  compilationStorage,
  type CompiledTicketManifestItem,
  type SubjectCompilationManifest,
} from '../storage/CompilationStorage.js';
import { escapeMarkdown } from '../utils/format.js';
import { stageControlService } from './StageControlService.js';
import { documentConverterService } from './DocumentConverterService.js';
import { documentBuilderService, type BuiltOutputFiles } from './DocumentBuilderService.js';

export type CompilationProgressCallback = (
  current: number,
  total: number,
  label: string
) => Promise<void>;

export interface SubjectCompilationOverview {
  subjectId: number;
  subjectName: string;
  totalTickets: number;
  editorApprovedCount: number;
  convertedCount: number;
  adminApprovedCount: number;
  draftPendingCount: number;
  shortVersionsCount: number;
  tickets: {
    ticketId: number;
    ticketNumber: number;
    question: string;
    editorStatus: TicketStatus | null | undefined;
    hasSourceFile: boolean;
    hasShortVersion: boolean;
    manifestItem?: CompiledTicketManifestItem;
  }[];
}

export interface BatchConvertResult {
  converted: number[];
  skippedAdminApproved: number[];
  skippedNoFile: number[];
  errors: { ticketNumber: number; error: string }[];
}

export class CompilationService {
  public async getSubjectOverview(subjectId: number): Promise<SubjectCompilationOverview> {
    const subject = await subjectRepository.findById(subjectId);
    if (!subject) {
      throw new Error(`Предмет с ID ${subjectId} не найден.`);
    }

    const manifest = await compilationStorage.loadManifest(subjectId, subject.subjectName);
    const dbTickets = await ticketRepository.findBySubjectIdSorted(subjectId);

    let editorApprovedCount = 0;
    let convertedCount = 0;
    let adminApprovedCount = 0;
    let draftPendingCount = 0;
    let shortVersionsCount = 0;

    const items = dbTickets.map((t) => {
      if (t.status === TicketStatus.APPROVED) {
        editorApprovedCount++;
      }

      const hasSourceFile = Boolean(
        t.fileVersion &&
          t.fileExtension &&
          existsSync(
            ticketFileStorage.getFilePath(subject.subjectName, t.ticketNumber, t.fileVersion, t.fileExtension)
          )
      );

      const hasShortVersion = compilationStorage.hasShortMarkdown(subjectId, t.ticketNumber);
      if (hasShortVersion) {
        shortVersionsCount++;
      }

      const mItem = manifest.tickets[t.ticketNumber];
      const mdExists = existsSync(compilationStorage.getDraftMarkdownPath(subjectId, t.ticketNumber));

      if (mItem && mdExists) {
        mItem.hasShortVersion = hasShortVersion;
        convertedCount++;
        if (mItem.reviewStatus === 'approved') {
          adminApprovedCount++;
        } else {
          draftPendingCount++;
        }
      }

      return {
        ticketId: t.ticketId,
        ticketNumber: t.ticketNumber,
        question: t.question,
        editorStatus: t.status,
        hasSourceFile,
        hasShortVersion,
        manifestItem: mItem && mdExists ? mItem : undefined,
      };
    });

    return {
      subjectId,
      subjectName: subject.subjectName,
      totalTickets: dbTickets.length,
      editorApprovedCount,
      convertedCount,
      adminApprovedCount,
      draftPendingCount,
      shortVersionsCount,
      tickets: items,
    };
  }

  public async convertApprovedTicketsForSubject(
    subjectId: number,
    onProgress?: CompilationProgressCallback
  ): Promise<BatchConvertResult> {
    const subject = await subjectRepository.findById(subjectId);
    if (!subject) {
      throw new Error(`Предмет с ID ${subjectId} не найден.`);
    }

    const [manifest, dbTickets, allUsers] = await Promise.all([
      compilationStorage.loadManifest(subjectId, subject.subjectName),
      ticketRepository.findBySubjectIdSorted(subjectId),
      userRepository.findAll(),
    ]);
    const usersMap = new Map(allUsers.map((u) => [u.telegramId, u.userName]));

    const result: BatchConvertResult = {
      converted: [],
      skippedAdminApproved: [],
      skippedNoFile: [],
      errors: [],
    };

    const approvedList = dbTickets.filter((t) => t.status === TicketStatus.APPROVED);
    const total = approvedList.length;

    for (let idx = 0; idx < total; idx++) {
      const t = approvedList[idx]!;
      if (onProgress) {
        await onProgress(idx + 1, total, `Билет №${t.ticketNumber}`);
      }

      const existing = manifest.tickets[t.ticketNumber];
      const mdExists = existsSync(compilationStorage.getDraftMarkdownPath(subjectId, t.ticketNumber));

      if (existing && mdExists && existing.reviewStatus === 'approved') {
        result.skippedAdminApproved.push(t.ticketNumber);
        continue;
      }

      if (!t.fileVersion || !t.fileExtension) {
        result.skippedNoFile.push(t.ticketNumber);
        continue;
      }

      const sourcePath = ticketFileStorage.getFilePath(
        subject.subjectName,
        t.ticketNumber,
        t.fileVersion,
        t.fileExtension
      );

      if (!existsSync(sourcePath)) {
        result.skippedNoFile.push(t.ticketNumber);
        continue;
      }

      try {
        await documentConverterService.convertToDraftMarkdown({
          subjectId,
          ticketNumber: t.ticketNumber,
          question: t.question,
          sourceFilePath: sourcePath,
          sourceExtension: t.fileExtension,
          authorName: t.studentId ? usersMap.get(t.studentId) : undefined,
          editorName: t.editorId ? usersMap.get(t.editorId) : undefined,
        });

        const nextDraftVersion = (existing?.draftVersion ?? 0) + 1;
        manifest.tickets[t.ticketNumber] = {
          ticketId: t.ticketId,
          ticketNumber: t.ticketNumber,
          question: t.question,
          sourceExtension: t.fileExtension,
          sourceFileVersion: t.fileVersion,
          draftVersion: nextDraftVersion,
          hasShortVersion: compilationStorage.hasShortMarkdown(subjectId, t.ticketNumber),
          reviewStatus: 'draft',
          convertedAt: new Date().toISOString(),
        };

        result.converted.push(t.ticketNumber);
      } catch (err: any) {
        result.errors.push({
          ticketNumber: t.ticketNumber,
          error: err?.message || String(err),
        });
      }
    }

    await compilationStorage.saveManifest(manifest);
    return result;
  }

  public async reconvertSingleTicket(
    subjectId: number,
    ticketNumber: number
  ): Promise<CompiledTicketManifestItem> {
    const subject = await subjectRepository.findById(subjectId);
    if (!subject) {
      throw new Error(`Предмет с ID ${subjectId} не найден.`);
    }

    const ticket = await ticketRepository.findBySubjectAndNumber(subjectId, ticketNumber);
    if (!ticket) {
      throw new Error(`Билет №${ticketNumber} не найден.`);
    }

    if (!ticket.fileVersion || !ticket.fileExtension) {
      throw new Error(`У билета №${ticketNumber} не загружен файл решения.`);
    }

    const sourcePath = ticketFileStorage.getFilePath(
      subject.subjectName,
      ticket.ticketNumber,
      ticket.fileVersion,
      ticket.fileExtension
    );

    if (!existsSync(sourcePath)) {
      throw new Error(`Исходный файл билета №${ticketNumber} не найден на диске.`);
    }

    const [authorUser, editorUser] = await Promise.all([
      ticket.studentId ? userRepository.findById(ticket.studentId) : Promise.resolve(undefined),
      ticket.editorId ? userRepository.findById(ticket.editorId) : Promise.resolve(undefined),
    ]);

    await documentConverterService.convertToDraftMarkdown({
      subjectId,
      ticketNumber: ticket.ticketNumber,
      question: ticket.question,
      sourceFilePath: sourcePath,
      sourceExtension: ticket.fileExtension,
      authorName: authorUser?.userName,
      editorName: editorUser?.userName,
    });

    const manifest = await compilationStorage.loadManifest(subjectId, subject.subjectName);
    const prev = manifest.tickets[ticketNumber];
    const nextDraftVersion = (prev?.draftVersion ?? 0) + 1;

    const updatedItem: CompiledTicketManifestItem = {
      ticketId: ticket.ticketId,
      ticketNumber: ticket.ticketNumber,
      question: ticket.question,
      sourceExtension: ticket.fileExtension,
      sourceFileVersion: ticket.fileVersion,
      draftVersion: nextDraftVersion,
      hasShortVersion: compilationStorage.hasShortMarkdown(subjectId, ticketNumber),
      reviewStatus: 'draft',
      convertedAt: new Date().toISOString(),
    };

    manifest.tickets[ticketNumber] = updatedItem;
    await compilationStorage.saveManifest(manifest);

    return updatedItem;
  }

  public async setTicketReviewStatus(
    subjectId: number,
    ticketNumber: number,
    status: 'draft' | 'approved'
  ): Promise<CompiledTicketManifestItem> {
    const subject = await subjectRepository.findById(subjectId);
    if (!subject) throw new Error('Предмет не найден.');

    const manifest = await compilationStorage.loadManifest(subjectId, subject.subjectName);
    const item = manifest.tickets[ticketNumber];
    if (!item || !existsSync(compilationStorage.getDraftMarkdownPath(subjectId, ticketNumber))) {
      throw new Error(`Черновик .md для билета №${ticketNumber} ещё не создан.`);
    }

    item.reviewStatus = status;
    item.hasShortVersion = compilationStorage.hasShortMarkdown(subjectId, ticketNumber);
    item.editedAt = new Date().toISOString();
    await compilationStorage.saveManifest(manifest);
    return item;
  }

  public async approveAllDraftsForSubject(subjectId: number): Promise<number> {
    const subject = await subjectRepository.findById(subjectId);
    if (!subject) throw new Error('Предмет не найден.');

    const manifest = await compilationStorage.loadManifest(subjectId, subject.subjectName);
    let approvedCount = 0;

    for (const [numStr, item] of Object.entries(manifest.tickets)) {
      const ticketNum = Number(numStr);
      if (!existsSync(compilationStorage.getDraftMarkdownPath(subjectId, ticketNum))) continue;
      if (item.reviewStatus !== 'approved') {
        item.reviewStatus = 'approved';
        item.hasShortVersion = compilationStorage.hasShortMarkdown(subjectId, ticketNum);
        item.editedAt = new Date().toISOString();
        approvedCount++;
      }
    }

    await compilationStorage.saveManifest(manifest);
    return approvedCount;
  }

  public async exportDraftsZip(subjectId: number): Promise<string> {
    const subject = await subjectRepository.findById(subjectId);
    if (!subject) throw new Error('Предмет не найден.');

    const dbTickets = await ticketRepository.findBySubjectIdSorted(subjectId);
    const allUsers = await userRepository.findAll();
    const usersMap = new Map(allUsers.map((u) => [u.telegramId, u.userName]));

    await compilationStorage.writeQuestionsMarkdown(
      subjectId,
      subject.subjectName,
      dbTickets.map((t) => ({
        ticketNumber: t.ticketNumber,
        question: t.question,
        studentName: t.studentId ? usersMap.get(t.studentId) : undefined,
        editorName: t.editorId ? usersMap.get(t.editorId) : undefined,
      }))
    );

    return compilationStorage.createDraftsZip(subjectId, subject.subjectName);
  }

  public async importVerifiedDraftsZip(
    subjectId: number,
    zipFilePath: string
  ): Promise<{ updatedNumbers: number[]; updatedShortNumbers: number[]; manifest: SubjectCompilationManifest }> {
    const subject = await subjectRepository.findById(subjectId);
    if (!subject) throw new Error('Предмет не найден.');

    const imported = await compilationStorage.importDraftsZip(subjectId, zipFilePath);
    const manifest = await compilationStorage.loadManifest(subjectId, subject.subjectName);
    const dbTickets = await ticketRepository.findBySubjectIdSorted(subjectId);
    const dbMap = new Map(dbTickets.map((t) => [t.ticketNumber, t]));
    const nowIso = new Date().toISOString();

    const allTouched = Array.from(new Set([...imported.updatedFull, ...imported.updatedShort])).sort((a, b) => a - b);

    for (const ticketNum of allTouched) {
      const prev = manifest.tickets[ticketNum];
      const dbTicket = dbMap.get(ticketNum);
      manifest.tickets[ticketNum] = {
        ticketId: prev?.ticketId ?? dbTicket?.ticketId ?? 0,
        ticketNumber: ticketNum,
        question: prev?.question ?? dbTicket?.question ?? `Билет №${ticketNum}`,
        sourceExtension: prev?.sourceExtension ?? dbTicket?.fileExtension ?? '.md',
        sourceFileVersion: prev?.sourceFileVersion ?? dbTicket?.fileVersion ?? 1,
        draftVersion: (prev?.draftVersion ?? 0) + 1,
        hasShortVersion: compilationStorage.hasShortMarkdown(subjectId, ticketNum),
        reviewStatus: 'approved',
        convertedAt: prev?.convertedAt ?? nowIso,
        editedAt: nowIso,
      };
    }

    await compilationStorage.saveManifest(manifest);
    return {
      updatedNumbers: imported.updatedFull,
      updatedShortNumbers: imported.updatedShort,
      manifest,
    };
  }

  public async exportQuestionsMarkdown(subjectId: number): Promise<string> {
    const subject = await subjectRepository.findById(subjectId);
    if (!subject) throw new Error('Предмет не найден.');

    const [dbTickets, allUsers] = await Promise.all([
      ticketRepository.findBySubjectIdSorted(subjectId),
      userRepository.findAll(),
    ]);
    const usersMap = new Map(allUsers.map((u) => [u.telegramId, u.userName]));

    return compilationStorage.writeQuestionsMarkdown(
      subjectId,
      subject.subjectName,
      dbTickets.map((t) => ({
        ticketNumber: t.ticketNumber,
        question: t.question,
        studentName: t.studentId ? usersMap.get(t.studentId) : undefined,
        editorName: t.editorId ? usersMap.get(t.editorId) : undefined,
      }))
    );
  }

  public async importQuestionsMarkdown(
    adminTelegramId: number,
    mdFilePath: string,
    targetSubjectId?: number
  ): Promise<{ subjectId: number; subjectName: string; questionsCount: number; isNewSubject: boolean }> {
    if (!stageControlService.isAdmin(adminTelegramId)) {
      throw new Error('Доступ запрещен. Пользователь не является главным редактором.');
    }

    const raw = await readFile(mdFilePath, 'utf-8');
    const parsed = compilationStorage.parseQuestionsMarkdown(raw);

    let subjectId = targetSubjectId;
    let subjectName = '';
    let isNewSubject = false;

    if (subjectId) {
      const existing = await subjectRepository.findById(subjectId);
      if (!existing) throw new Error('Выбранный предмет не найден.');
      subjectName = existing.subjectName;
    } else {
      if (!parsed.subjectName) {
        throw new Error('Для создания нового предмета укажите его название в первой строке файла: `# Название предмета`');
      }
      const duplicate = await subjectRepository.findByName(parsed.subjectName);
      if (duplicate) {
        throw new Error(`Предмет «${parsed.subjectName}» уже существует. Откройте его и используйте «Обновить вопросы из (.md)».`);
      }
      await subjectRepository.insert({ subjectName: parsed.subjectName });
      const created = await subjectRepository.findByName(parsed.subjectName);
      if (!created) throw new Error('Не удалось создать предмет в БД.');
      subjectId = created.subjectId;
      subjectName = created.subjectName;
      isNewSubject = true;
    }

    const nowIso = new Date().toISOString();
    const maxNum = Math.max(...parsed.items.map((i) => i.ticketNumber));

    await db.transaction().execute(async (trx) => {
      const txTicketRepo = ticketRepository.withTransaction(trx);
      await txTicketRepo.removeTicketsExceedingNumber(subjectId!, maxNum);

      for (const item of parsed.items) {
        const existingTicket = await txTicketRepo.findBySubjectAndNumber(subjectId!, item.ticketNumber);
        if (existingTicket) {
          await txTicketRepo.update(existingTicket.ticketId, {
            question: item.question,
            updatedAt: nowIso,
          });
        } else {
          await txTicketRepo.insert({
            subjectId: subjectId!,
            ticketNumber: item.ticketNumber,
            question: item.question,
            updatedAt: nowIso,
          });
        }
      }
    });

    await ticketSheetRepository.saveTicketsList(
      subjectName,
      parsed.items.map((i) => ({ ticketNumber: i.ticketNumber, question: i.question }))
    );

    return {
      subjectId,
      subjectName,
      questionsCount: parsed.items.length,
      isNewSubject,
    };
  }

  public async compileSubjectOutputs(
    subjectId: number,
    onProgress?: CompilationProgressCallback
  ): Promise<BuiltOutputFiles> {
    const subject = await subjectRepository.findById(subjectId);
    if (!subject) throw new Error('Предмет не найден.');

    const [manifest, dbTickets, allUsers] = await Promise.all([
      compilationStorage.loadManifest(subjectId, subject.subjectName),
      ticketRepository.findBySubjectIdSorted(subjectId),
      userRepository.findAll(),
    ]);
    const usersMap = new Map(allUsers.map((u) => [u.telegramId, u.userName]));
    const dbTicketsByNum = new Map(dbTickets.map((t) => [t.ticketNumber, t]));

    const approvedTickets = Object.values(manifest.tickets)
      .filter(
        (item) =>
          item.reviewStatus === 'approved' &&
          existsSync(compilationStorage.getDraftMarkdownPath(subjectId, item.ticketNumber))
      )
      .sort((a, b) => a.ticketNumber - b.ticketNumber)
      .map((item) => {
        const dbTicket = dbTicketsByNum.get(item.ticketNumber);
        return {
          ticketNumber: item.ticketNumber,
          question: item.question,
          authorName: dbTicket?.studentId ? usersMap.get(dbTicket.studentId) : undefined,
          editorName: dbTicket?.editorId ? usersMap.get(dbTicket.editorId) : undefined,
        };
      });

    if (approvedTickets.length === 0) {
      throw new Error(
        'Нет ни одного билета, одобренного администратором (🟢). Сначала проверьте и одобрите черновики .md!'
      );
    }

    return documentBuilderService.buildAllSubjectOutputs({
      subjectId,
      subjectName: subject.subjectName,
      tickets: approvedTickets,
      onProgress,
    });
  }

  public async getEligibleRecipientsForSubject(subjectId: number): Promise<{
    subjectName: string;
    recipientIds: number[];
    subjectStudentsCount: number;
    editorsCount: number;
    totalCount: number;
  }> {
    const subject = await subjectRepository.findById(subjectId);
    if (!subject) {
      throw new Error(`Предмет с ID ${subjectId} не найден.`);
    }

    const [dbTickets, allUsers] = await Promise.all([
      ticketRepository.findBySubjectIdSorted(subjectId),
      userRepository.findAll(),
    ]);

    const studentIdSet = new Set<number>();
    for (const t of dbTickets) {
      if (t.studentId) {
        studentIdSet.add(t.studentId);
      }
    }

    const editorIdSet = new Set<number>();
    for (const u of allUsers) {
      if (u.editor === 1) {
        editorIdSet.add(u.telegramId);
      }
    }

    const uniqueRecipients = new Set<number>([...studentIdSet, ...editorIdSet]);

    return {
      subjectName: subject.subjectName,
      recipientIds: Array.from(uniqueRecipients),
      subjectStudentsCount: studentIdSet.size,
      editorsCount: editorIdSet.size,
      totalCount: uniqueRecipients.size,
    };
  }

  public async broadcastSubjectOutputs(
    adminTelegramId: number,
    subjectId: number
  ): Promise<{ subjectName: string; sentRecipients: number; filesCount: number }> {
    if (!stageControlService.isAdmin(adminTelegramId)) {
      throw new Error('Доступ запрещен. Пользователь не является главным редактором.');
    }

    const outPaths = compilationStorage.getOutputPaths(subjectId);
    const candidates = [
      { path: outPaths.conspectFullPdf, prefix: 'Конспект_Полный', label: 'Конспект (полный)' },
      { path: outPaths.conspectCompactPdf, prefix: 'Конспект_Компакт', label: 'Конспект (компактный)' },
      { path: outPaths.shporyFullPdf, prefix: 'Шпаргалки_Полные', label: 'Шпаргалки (полные)' },
      { path: outPaths.shporyShortPdf, prefix: 'Шпаргалки_Короткие', label: 'Шпаргалки (короткие)' },
    ];

    const ready = candidates.filter((c) => existsSync(c.path));
    if (!existsSync(outPaths.conspectFullPdf) || !existsSync(outPaths.shporyFullPdf)) {
      throw new Error('Итоговые файлы ещё не собраны. Сначала нажмите «Собрать Конспект и Шпоры».');
    }

    const eligible = await this.getEligibleRecipientsForSubject(subjectId);
    if (eligible.recipientIds.length === 0) {
      throw new Error('Не найдено ни одного получателя по этому предмету.');
    }

    const safeSubject = eligible.subjectName
      .trim()
      .replace(/[\/\\:*?"<>|]/g, '_')
      .replace(/\s+/g, '_');

    const mediaPaths = ready.map((r) => r.path);
    const fileNames = ready.map((r) => `${r.prefix}_${safeSubject}.pdf`);
    const listLines = ready.map((r) => `• ${r.label}`).join('\n');

    const captionText =
      `📚 *Готовые материалы по предмету: ${escapeMarkdown(eligible.subjectName)}*\n\n` +
      `Вложены итоговые PDF-файлы:\n${listLines}`;

    for (const userId of eligible.recipientIds) {
      if (captionText.length <= 1024) {
        await messageManager.sendMediaToOne(bot, userId, mediaPaths, captionText, fileNames);
      } else {
        await messageManager.sendMediaToOne(bot, userId, mediaPaths, undefined, fileNames);
        await messageManager.sendTextToOne(bot, userId, captionText);
      }
    }

    return {
      subjectName: eligible.subjectName,
      sentRecipients: eligible.recipientIds.length,
      filesCount: ready.length,
    };
  }

  public async sendDraftsZipToAdmin(adminTelegramId: number, subjectId: number): Promise<void> {
    if (!stageControlService.isAdmin(adminTelegramId)) {
      throw new Error('Доступ запрещен. Пользователь не является главным редактором.');
    }
    const zipPath = await this.exportDraftsZip(subjectId);
    try {
      await messageManager.sendMediaToOne(bot, adminTelegramId, zipPath);
    } finally {
      await unlink(zipPath).catch(() => {});
    }
  }

  public async sendQuestionsMarkdownToAdmin(adminTelegramId: number, subjectId: number): Promise<void> {
    if (!stageControlService.isAdmin(adminTelegramId)) {
      throw new Error('Доступ запрещен. Пользователь не является главным редактором.');
    }
    const qPath = await this.exportQuestionsMarkdown(subjectId);
    await messageManager.sendMediaToOne(bot, adminTelegramId, qPath, undefined, ['questions.md']);
  }

  public async sendOutputsToAdmin(
    adminTelegramId: number,
    subjectId: number,
    files?: BuiltOutputFiles
  ): Promise<number> {
    if (!stageControlService.isAdmin(adminTelegramId)) {
      throw new Error('Доступ запрещен. Пользователь не является главным редактором.');
    }
    const candidates = files
      ? [files.conspectFullPdf, files.conspectCompactPdf, files.shporyFullPdf, files.shporyShortPdf]
      : Object.values(compilationStorage.getOutputPaths(subjectId));

    const readyFiles = candidates.filter((p): p is string => Boolean(p && existsSync(p)));
    if (readyFiles.length === 0) {
      throw new Error('Готовые PDF-файлы не найдены на диске.');
    }
    await messageManager.sendMediaToOne(bot, adminTelegramId, readyFiles);
    return readyFiles.length;
  }

  public async sendShortDraftToAdmin(
    adminTelegramId: number,
    subjectId: number,
    ticketNumber: number
  ): Promise<void> {
    if (!stageControlService.isAdmin(adminTelegramId)) {
      throw new Error('Доступ запрещен. Пользователь не является главным редактором.');
    }
    const shortPath = compilationStorage.getShortMarkdownPath(subjectId, ticketNumber);
    if (!existsSync(shortPath)) {
      throw new Error('Короткая версия ещё не создана.');
    }
    await messageManager.sendMediaToOne(bot, adminTelegramId, shortPath);
  }

  public async importVerifiedDraftsZipFromTelegram(
    subjectId: number,
    fileId: string
  ): Promise<{ updatedNumbers: number[]; updatedShortNumbers: number[]; manifest: SubjectCompilationManifest }> {
    const tempZipPath = join(tmpdir(), `stb_import_${subjectId}_${Date.now()}.zip`);
    try {
      const tgFile = await bot.api.getFile(fileId);
      await tgFile.download(tempZipPath);
      return await this.importVerifiedDraftsZip(subjectId, tempZipPath);
    } finally {
      await unlink(tempZipPath).catch(() => {});
    }
  }

  public async importQuestionsMarkdownFromTelegram(
    adminTelegramId: number,
    fileId: string,
    targetSubjectId?: number
  ): Promise<{ subjectId: number; subjectName: string; questionsCount: number; isNewSubject: boolean }> {
    const tempMdPath = join(tmpdir(), `stb_questions_${Date.now()}.md`);
    try {
      const tgFile = await bot.api.getFile(fileId);
      await tgFile.download(tempMdPath);
      return await this.importQuestionsMarkdown(adminTelegramId, tempMdPath, targetSubjectId);
    } finally {
      await unlink(tempMdPath).catch(() => {});
    }
  }
}

export const compilationService = new CompilationService();

