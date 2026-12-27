import { sql } from 'kysely';
import type { Transaction, Insertable, Updateable, Selectable } from 'kysely';
import { BaseRepository, type DbOrTrx } from './BaseRepository.js';
import type { UsersTable, DatabaseSchema } from '../../types/database.js';

type InsertableUser = Insertable<UsersTable>;
type UpdateableUser = Updateable<UsersTable>;
type SelectableUser = Selectable<UsersTable>;

/**
 * Репозиторий пользователей и их ролевых флагов (`users`).
 */
export class UserRepository extends BaseRepository {
  constructor(db?: DbOrTrx) {
    super(db);
  }

  withTransaction(trx: Transaction<DatabaseSchema>): UserRepository {
    return new UserRepository(trx);
  }

  // =========================================================================
  // ЧТЕНИЕ И СТАТИСТИКА (SELECT)
  // =========================================================================

  /**
   * Получить всех зарегистрированных пользователей системы.
   */
  async findAll(): Promise<SelectableUser[]> {
    return this.db
      .selectFrom('users')
      .selectAll()
      .execute();
  }

  /**
   * Найти пользователя по его Telegram ID.
   */
  async findById(telegramId: number): Promise<SelectableUser | null> {
    return (
      (await this.db
        .selectFrom('users')
        .selectAll()
        .where('telegramId', '=', telegramId)
        .executeTakeFirst()) ?? null
    );
  }

  /**
   * Получить список пользователей по массиву Telegram ID.
   */
  async findByIds(telegramIds: number[]): Promise<SelectableUser[]> {
    if (telegramIds.length === 0) return [];

    return this.db
      .selectFrom('users')
      .selectAll()
      .where('telegramId', 'in', telegramIds)
      .execute();
  }

  /**
   * Найти «неактивных» пользователей без назначенных билетов, не являющихся редакторами или админами.
   */
  async findDeadUsers(): Promise<SelectableUser[]> {
    return this.db
      .selectFrom('users')
      .selectAll()
      .where('chiefEditor', '=', 0)
      .where('editor', '=', 0)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb.selectFrom('tickets')
              .select('tickets.ticketId')
              .whereRef('tickets.studentId', '=', 'users.telegramId')
          )
        )
      )
      .execute();
  }

  /**
   * Подсчитать количество активных студентов (`student = 1`).
   */
  async countActiveStudents(): Promise<number> {
    const res = await this.db
      .selectFrom('users')
      .select((eb) => eb.fn.count<number>('telegramId').as('count'))
      .where('student', '=', 1)
      .executeTakeFirst();
    return Number(res?.count ?? 0);
  }

  /**
   * Подсчитать количество утверждённых редакторов (`editor = 1`).
   */
  async countActiveEditors(): Promise<number> {
    const res = await this.db
      .selectFrom('users')
      .select((eb) => eb.fn.count<number>('telegramId').as('count'))
      .where('editor', '=', 1)
      .executeTakeFirst();
    return Number(res?.count ?? 0);
  }

  /**
   * Возвращает студентов, у которых количество пропущенных дедлайнов >= `minMisses`.
   */
  async findUsersWithMissedDeadlines(minMisses: number = 1): Promise<SelectableUser[]> {
    return this.db
      .selectFrom('users')
      .selectAll()
      .where('missedDeadlines', '>=', minMisses)
      .orderBy('missedDeadlines', 'desc')
      .orderBy('userName', 'asc')
      .execute();
  }

  // =========================================================================
  // ЗАПИСЬ И ОБНОВЛЕНИЕ (INSERT / UPDATE)
  // =========================================================================

  /**
   * Зарегистрировать нового пользователя.
   */
  async insert(data: InsertableUser): Promise<void> {
    await this.db
      .insertInto('users')
      .values(data)
      .executeTakeFirstOrThrow();
  }

  /**
   * Обновить профиль или роли пользователя по его Telegram ID.
   */
  async update(telegramId: number, patch: UpdateableUser): Promise<void> {
    await this.db
      .updateTable('users')
      .set(patch)
      .where('telegramId', '=', telegramId)
      .execute();
  }

  /**
   * Пакетно обновить пользователей по списку Telegram ID.
   */
  async updateByIds(telegramIds: number[], patch: UpdateableUser): Promise<void> {
    if (telegramIds.length === 0) return;

    await this.db
      .updateTable('users')
      .set(patch)
      .where('telegramId', 'in', telegramIds)
      .execute();
  }

  /**
   * Массово обновить записи пользователей, удовлетворяющие условию `whereClause`.
   */
  async updateAll(whereClause: Partial<SelectableUser>, patch: UpdateableUser): Promise<void> {
    let query = this.db.updateTable('users').set(patch);

    for (const [key, value] of Object.entries(whereClause)) {
      query = query.where(key as any, '=', value);
    }

    await query.execute();
  }

  /**
   * Увеличивает счётчик пропущенных дедлайнов (`missed_deadlines + 1`) у указанных пользователей.
   */
  async incrementMissedDeadlines(telegramIds: number[]): Promise<void> {
    if (telegramIds.length === 0) return;

    await this.db
      .updateTable('users')
      .set({
        missedDeadlines: sql`missed_deadlines + 1`,
      })
      .where('telegramId', 'in', telegramIds)
      .execute();
  }

  /**
   * Увеличивает счётчик срывов дедлайнов проверки (`editor_missed_deadlines + 1`) у редактора.
   */
  async incrementEditorMissedDeadlines(telegramId: number): Promise<void> {
    await this.db
      .updateTable('users')
      .set({
        editorMissedDeadlines: sql`editor_missed_deadlines + 1`,
      })
      .where('telegramId', '=', telegramId)
      .execute();
  }

  // =========================================================================
  // УДАЛЕНИЕ (DELETE)
  // =========================================================================

  /**
   * Удалить пользователя по его Telegram ID.
   */
  async remove(telegramId: number): Promise<void> {
    await this.db
      .deleteFrom('users')
      .where('telegramId', '=', telegramId)
      .execute();
  }
}

export const userRepository = new UserRepository();

