import type { Transaction, Insertable, Selectable } from 'kysely';
import { BaseRepository, type DbOrTrx } from './BaseRepository.js';
import type { CompiledTicketsTable, DatabaseSchema } from '../../types/database.js';

export type InsertableCompiledTicket = Insertable<CompiledTicketsTable>;
export type SelectableCompiledTicket = Selectable<CompiledTicketsTable>;

/**
 * Репозиторий состояния `.md` черновиков билетов (`compiled_tickets`),
 * заменяющий локальные файлы `manifest.json`.
 */
export class CompiledTicketRepository extends BaseRepository {
  constructor(db?: DbOrTrx) {
    super(db);
  }

  withTransaction(trx: Transaction<DatabaseSchema>): CompiledTicketRepository {
    return new CompiledTicketRepository(trx);
  }

  async findBySubjectId(subjectId: number): Promise<SelectableCompiledTicket[]> {
    return this.db
      .selectFrom('compiled_tickets')
      .selectAll()
      .where('subjectId', '=', subjectId)
      .orderBy('ticketNumber', 'asc')
      .execute();
  }

  async findBySubjectAndNumber(
    subjectId: number,
    ticketNumber: number
  ): Promise<SelectableCompiledTicket | null> {
    return (
      (await this.db
        .selectFrom('compiled_tickets')
        .selectAll()
        .where('subjectId', '=', subjectId)
        .where('ticketNumber', '=', ticketNumber)
        .executeTakeFirst()) ?? null
    );
  }

  async upsert(data: InsertableCompiledTicket): Promise<void> {
    await this.db
      .insertInto('compiled_tickets')
      .values(data)
      .onConflict((oc) =>
        oc.columns(['subjectId', 'ticketNumber']).doUpdateSet({
          ticketId: data.ticketId,
          question: data.question,
          sourceExtension: data.sourceExtension,
          sourceFileVersion: data.sourceFileVersion,
          draftVersion: data.draftVersion,
          hasShortVersion: data.hasShortVersion,
          reviewStatus: data.reviewStatus,
          convertedAt: data.convertedAt,
          editedAt: data.editedAt ?? null,
        })
      )
      .execute();
  }

  async updateReviewStatus(
    subjectId: number,
    ticketNumber: number,
    reviewStatus: 'draft' | 'approved',
    hasShortVersion: 0 | 1,
    editedAt: string
  ): Promise<void> {
    await this.db
      .updateTable('compiled_tickets')
      .set({ reviewStatus, hasShortVersion, editedAt })
      .where('subjectId', '=', subjectId)
      .where('ticketNumber', '=', ticketNumber)
      .execute();
  }

  async deleteBySubjectId(subjectId: number): Promise<void> {
    await this.db
      .deleteFrom('compiled_tickets')
      .where('subjectId', '=', subjectId)
      .execute();
  }
}

export const compiledTicketRepository = new CompiledTicketRepository();

