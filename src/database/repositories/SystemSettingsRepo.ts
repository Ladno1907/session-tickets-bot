import type { Transaction } from 'kysely';
import { BaseRepository, type DbOrTrx } from './BaseRepository.js';
import type { DatabaseSchema } from '../../types/database.js';

/**
 * Репозиторий системных настроек автоматики (`system_settings`: чекпоинты, автобэкапы и т.д.).
 */
export class SystemSettingsRepository extends BaseRepository {
  constructor(db?: DbOrTrx) {
    super(db);
  }

  withTransaction(trx: Transaction<DatabaseSchema>): SystemSettingsRepository {
    return new SystemSettingsRepository(trx);
  }

  async get(key: string): Promise<string | null> {
    const row = await this.db
      .selectFrom('system_settings')
      .select('value')
      .where('key', '=', key)
      .executeTakeFirst();

    return row?.value ?? null;
  }

  async getBoolean(key: string, defaultValue: boolean): Promise<boolean> {
    const raw = await this.get(key);
    if (raw === null) return defaultValue;
    return raw === 'true' || raw === '1';
  }

  async set(key: string, value: string): Promise<void> {
    const nowIso = new Date().toISOString();
    await this.db
      .insertInto('system_settings')
      .values({ key, value, updatedAt: nowIso })
      .onConflict((oc) =>
        oc.column('key').doUpdateSet({
          value,
          updatedAt: nowIso,
        })
      )
      .execute();
  }

  async setBoolean(key: string, value: boolean): Promise<void> {
    await this.set(key, value ? 'true' : 'false');
  }
}

export const systemSettingsRepository = new SystemSettingsRepository();

