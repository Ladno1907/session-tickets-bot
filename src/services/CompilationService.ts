import { existsSync } from 'node:fs';
import { TicketStatus } from '../types/entities.js';
import { subjectRepository } from '../database/repositories/SubjectRepo.js';
import { ticketRepository } from '../database/repositories/TicketRepo.js';
import { ticketFileStorage } from '../storage/TicketFileStorage.js';
import {
  compilationStorage,
  type CompiledTicketManifestItem,
  type SubjectCompilationManifest,
} from '../storage/CompilationStorage.js';
import { documentConverterService } from './DocumentConverterService.js';
import { documentBuilderService, type BuiltOutputFiles } from './DocumentBuilderService.js';

export interface SubjectCompilationOverview {
  subjectId: number;
  subjectName: string;
  totalTickets: number;
  editorApprovedCount: number;
  convertedCount: number;
  adminApprovedCount: number;
  draftPendingCount: number;
  tickets: {
    ticketId: number;
    ticketNumber: number;
    question: string;
    editorStatus: TicketStatus | null | undefined;
    hasSourceFile: boolean;
    manifestItem?: CompiledTicketManifestItem;
  }[];
}

export interface BatchConvertResult {
  converted: number[];
  skippedAdminApproved: number[];
  skippedNoFile: number[];
  errors: { ticketNumber: number; error: string }[];
}

/**
 * Сервис оркестрации конвейера подготовки конспекта и шпаргалок:
 * массовая и точечная конвертация в `.md`, версионирование черновиков,
 * защита одобренных админом билетов и финальная сборка PDF/DOCX.
 */
export class CompilationService {
  /**
   * Возвращает полную сводку по предмету: статусы всех билетов в БД и в манифесте черновиков.
   */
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

      const mItem = manifest.tickets[t.ticketNumber];
      const mdExists = existsSync(compilationStorage.getDraftMarkdownPath(subjectId, t.ticketNumber));

      if (mItem && mdExists) {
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
      tickets: items,
    };
  }

  /**
   * Массово конвертирует в `.md` все билеты предмета, одобренные редакторами (`APPROVED`).
   * **Важно:** билеты, которые уже одобрены админом (`reviewStatus === 'approved'`),
   * НЕ перезаписываются и не теряют одобрение.
   */
  public async convertApprovedTicketsForSubject(subjectId: number): Promise<BatchConvertResult> {
    const subject = await subjectRepository.findById(subjectId);
    if (!subject) {
      throw new Error(`Предмет с ID ${subjectId} не найден.`);
    }

    const manifest = await compilationStorage.loadManifest(subjectId, subject.subjectName);
    const dbTickets = await ticketRepository.findBySubjectIdSorted(subjectId);

    const result: BatchConvertResult = {
      converted: [],
      skippedAdminApproved: [],
      skippedNoFile: [],
      errors: [],
    };

    for (const t of dbTickets) {
      if (t.status !== TicketStatus.APPROVED) continue;

      const existing = manifest.tickets[t.ticketNumber];
      const mdExists = existsSync(compilationStorage.getDraftMarkdownPath(subjectId, t.ticketNumber));

      // Защита одобренных админом черновиков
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
        });

        const nextDraftVersion = (existing?.draftVersion ?? 0) + 1;
        manifest.tickets[t.ticketNumber] = {
          ticketId: t.ticketId,
          ticketNumber: t.ticketNumber,
          question: t.question,
          sourceExtension: t.fileExtension,
          sourceFileVersion: t.fileVersion,
          draftVersion: nextDraftVersion,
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

  /**
   * Принудительно переконвертирует один конкретный билет из исходника в `.md`:
   * снимает флаг одобрения админа (`reviewStatus = 'draft'`) и увеличивает версию черновика `draftVersion`.
   */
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

    await documentConverterService.convertToDraftMarkdown({
      subjectId,
      ticketNumber: ticket.ticketNumber,
      question: ticket.question,
      sourceFilePath: sourcePath,
      sourceExtension: ticket.fileExtension,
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
      reviewStatus: 'draft',
      convertedAt: new Date().toISOString(),
    };

    manifest.tickets[ticketNumber] = updatedItem;
    await compilationStorage.saveManifest(manifest);

    return updatedItem;
  }

  /**
   * Переключает статус проверки черновика админом (`draft` <-> `approved`) для одного билета.
   */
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
    item.editedAt = new Date().toISOString();
    await compilationStorage.saveManifest(manifest);
    return item;
  }

  /**
   * Массово одобряет все существующие черновики `.md` по предмету.
   */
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
        item.editedAt = new Date().toISOString();
        approvedCount++;
      }
    }

    await compilationStorage.saveManifest(manifest);
    return approvedCount;
  }

  /**
   * Упаковывает все черновики `.md` и картинки предмета в ZIP-архив для вычитки.
   */
  public async exportDraftsZip(subjectId: number): Promise<string> {
    const subject = await subjectRepository.findById(subjectId);
    if (!subject) throw new Error('Предмет не найден.');

    return compilationStorage.createDraftsZip(subjectId, subject.subjectName);
  }

  /**
   * Импортирует проверенный ZIP-архив с `.md` файлами: обновляет файлы на диске,
   * повышает `draftVersion` и ставит обновлённым билетам статус `approved`.
   */
  public async importVerifiedDraftsZip(
    subjectId: number,
    zipFilePath: string
  ): Promise<{ updatedNumbers: number[]; manifest: SubjectCompilationManifest }> {
    const subject = await subjectRepository.findById(subjectId);
    if (!subject) throw new Error('Предмет не найден.');

    const updatedNumbers = await compilationStorage.importDraftsZip(subjectId, zipFilePath);
    const manifest = await compilationStorage.loadManifest(subjectId, subject.subjectName);
    const dbTickets = await ticketRepository.findBySubjectIdSorted(subjectId);
    const dbMap = new Map(dbTickets.map((t) => [t.ticketNumber, t]));
    const nowIso = new Date().toISOString();

    for (const ticketNum of updatedNumbers) {
      const prev = manifest.tickets[ticketNum];
      const dbTicket = dbMap.get(ticketNum);
      manifest.tickets[ticketNum] = {
        ticketId: prev?.ticketId ?? dbTicket?.ticketId ?? 0,
        ticketNumber: ticketNum,
        question: prev?.question ?? dbTicket?.question ?? `Билет №${ticketNum}`,
        sourceExtension: prev?.sourceExtension ?? dbTicket?.fileExtension ?? '.md',
        sourceFileVersion: prev?.sourceFileVersion ?? dbTicket?.fileVersion ?? 1,
        draftVersion: (prev?.draftVersion ?? 0) + 1,
        reviewStatus: 'approved',
        convertedAt: prev?.convertedAt ?? nowIso,
        editedAt: nowIso,
      };
    }

    await compilationStorage.saveManifest(manifest);
    return { updatedNumbers, manifest };
  }

  /**
   * Собирает итоговые документы (`conspect.pdf`, `conspect.docx`, `shpory.pdf`, `shpory.docx`)
   * строго из билетов, одобренных администратором (`reviewStatus === 'approved'`).
   */
  public async compileSubjectOutputs(subjectId: number): Promise<BuiltOutputFiles> {
    const subject = await subjectRepository.findById(subjectId);
    if (!subject) throw new Error('Предмет не найден.');

    const manifest = await compilationStorage.loadManifest(subjectId, subject.subjectName);
    const approvedTickets = Object.values(manifest.tickets)
      .filter(
        (item) =>
          item.reviewStatus === 'approved' &&
          existsSync(compilationStorage.getDraftMarkdownPath(subjectId, item.ticketNumber))
      )
      .sort((a, b) => a.ticketNumber - b.ticketNumber)
      .map((item) => ({
        ticketNumber: item.ticketNumber,
        question: item.question,
      }));

    if (approvedTickets.length === 0) {
      throw new Error(
        'Нет ни одного билета, одобренного администратором (🟢). Сначала проверьте и одобрите черновики .md!'
      );
    }

    return documentBuilderService.buildAllSubjectOutputs({
      subjectId,
      subjectName: subject.subjectName,
      tickets: approvedTickets,
    });
  }
}

export const compilationService = new CompilationService();
