import type { Transaction, Selectable } from 'kysely';
import { BaseRepository, type DbOrTrx } from './BaseRepository.js';
import type { DatabaseSchema, DeadlineViolationsTable } from '../../types/database.js';

export type SelectableViolation = Selectable<DeadlineViolationsTable>;

/**
 * Репозиторий уникальной фиксации срывов дедлайнов (`deadline_violations`),
 * гарантирующий невозможность повторного начисления одного и того же штрафа.
 */
export class DeadlineViolationRepository extends BaseRepository {
  constructor(db?: DbOrTrx) {
    super(db);
  }

  withTransaction(trx: Transaction<DatabaseSchema>): DeadlineViolationRepository {
    return new DeadlineViolationRepository(trx);
  }

  /**
   * Пытается зафиксировать новый срыв дедлайна.
   * Возвращает `true`, если запись вставлена впервые, и `false`, если такой `violationKey` уже был учтён.
   */
  async recordOnce(params: {
    userId: number;
    violationKey: string;
    role: 'student' | 'editor';
    reason: string;
  }): Promise<boolean> {
    const res = await this.db
      .insertInto('deadline_violations')
      .values({
        userId: params.userId,
        violationKey: params.violationKey,
        role: params.role,
        reason: params.reason,
        createdAt: new Date().toISOString(),
      })
      .onConflict((oc) => oc.columns(['userId', 'violationKey']).doNothing())
      .executeTakeFirst();

    return Number(res.numInsertedOrUpdatedRows ?? 0) > 0;
  }

  async findAllRecent(limit: number = 100): Promise<Array<SelectableViolation>> {
    return this.db
      .selectFrom('deadline_violations')
      .selectAll()
      .orderBy('createdAt', 'desc')
      .limit(limit)
      .execute();
  }
}

export const deadlineViolationRepository = new DeadlineViolationRepository();

