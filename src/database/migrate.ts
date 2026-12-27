import { sql } from 'kysely';
import { mkdir, readFile, readdir, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { db } from './client.js';

/**
 * Создаёт файл директории БД (если отсутствует) и выполняет идемпотентную миграцию всех таблиц SQLite.
 */
export async function migrate(): Promise<void> {
  await mkdir(dirname(config.db.path), { recursive: true });

  // Сессии пользователей grammY
  await db.schema
    .createTable('sessions')
    .ifNotExists()
    .addColumn('telegram_id', 'integer', (col) => col.primaryKey())
    .addColumn('session_data', 'text')
    .addColumn('updated_at', 'text', (col) => col.notNull())
    .execute();

  // Глобальная конфигурация этапов и дедлайнов
  await db.schema
    .createTable('process_config')
    .ifNotExists()
    .addColumn('id', 'text', (col) => col.primaryKey().check(sql`id = 'global'`))
    .addColumn('current_stage', 'text', (col) =>
      col.notNull().check(sql`current_stage IN ('preparation', 'registration', 'distribution', 'ticketing', 'finished')`).defaultTo('preparation')
    )
    .addColumn('registration_end', 'text')
    .addColumn('distribution_end', 'text')
    .addColumn('ticketing_end', 'text')
    .execute();

  // Учебные дисциплины
  await db.schema
    .createTable('subjects')
    .ifNotExists()
    .addColumn('subject_id', 'integer', (col) => col.primaryKey().autoIncrement())
    .addColumn('subject_name', 'text', (col) => col.notNull().unique())
    .execute();

  // Зарегистрированные участники и их роли
  await db.schema
    .createTable('users')
    .ifNotExists()
    .addColumn('telegram_id', 'integer', (col) => col.primaryKey())
    .addColumn('user_name', 'text', (col) => col.notNull())
    .addColumn('registered_at', 'text', (col) => col.notNull())
    .addColumn('student', 'integer', (col) => col.notNull().defaultTo(0).check(sql`student IN (0, 1)`))
    .addColumn('editor', 'integer', (col) => col.notNull().defaultTo(0).check(sql`editor IN (0, 1)`))
    .addColumn('chief_editor', 'integer', (col) => col.notNull().defaultTo(0).check(sql`chief_editor IN (0, 1)`))
    .execute();

  // Записи студентов на подготовку билетов по предметам
  await db.schema
    .createTable('registrations_for_subjects')
    .ifNotExists()
    .addColumn('telegram_id', 'integer', (col) =>
      col.notNull().references('users.telegram_id').onDelete('cascade')
    )
    .addColumn('subject_id', 'integer', (col) =>
      col.notNull().references('subjects.subject_id').onDelete('cascade')
    )
    .addPrimaryKeyConstraint('pk_registrations_for_subjects', ['telegram_id', 'subject_id'])
    .execute();

  // Утверждённые редакторы по предметам
  await db.schema
    .createTable('editors_for_subjects')
    .ifNotExists()
    .addColumn('telegram_id', 'integer', (col) =>
      col.notNull().references('users.telegram_id').onDelete('cascade')
    )
    .addColumn('subject_id', 'integer', (col) =>
      col.notNull().references('subjects.subject_id').onDelete('cascade')
    )
    .addPrimaryKeyConstraint('pk_edits_for_subjects', ['telegram_id', 'subject_id'])
    .execute();

  // Заявки студентов на получение прав редактора
  await db.schema
    .createTable('editor_requests')
    .ifNotExists()
    .addColumn('telegram_id', 'integer', (col) =>
      col.notNull().references('users.telegram_id').onDelete('cascade')
    )
    .addColumn('subject_id', 'integer', (col) =>
      col.notNull().references('subjects.subject_id').onDelete('cascade')
    )
    .addPrimaryKeyConstraint('pk_editor_requests', ['telegram_id', 'subject_id'])
    .execute();

  // Банк билетов, их распределение и статусы проверки
  await db.schema
    .createTable('tickets')
    .ifNotExists()
    .addColumn('ticket_id', 'integer', (col) => col.primaryKey().autoIncrement())
    .addColumn('subject_id', 'integer', (col) =>
      col.notNull().references('subjects.subject_id').onDelete('cascade')
    )
    .addColumn('ticket_number', 'integer', (col) => col.notNull())
    .addColumn('question', 'text', (col) => col.notNull())
    .addColumn('student_id', 'integer', (col) =>
      col.references('users.telegram_id').onDelete('set null')
    )
    .addColumn('editor_id', 'integer', (col) =>
      col.references('users.telegram_id').onDelete('set null')
    )
    .addColumn('student_comment', 'text')
    .addColumn('editor_comment', 'text')
    .addColumn('updated_at', 'text', (col) => col.notNull())
    .addColumn('status', 'text', (col) =>
      col.check(sql`status IN ('in_progress', 'on_check', 'approved', 'on_rework')`)
    )
    .addColumn('file_version', 'integer')
    .addColumn('file_extension', 'text')
    .execute();

  // Активные сообщения главного меню пользователей в Telegram
  await db.schema
    .createTable('user_main_menu_states')
    .ifNotExists()
    .addColumn('telegram_id', 'integer', (col) => col.primaryKey())
    .addColumn('message_id', 'integer', (col) => col.notNull())
    .addColumn('last_updated', 'text', (col) => col.notNull())
    .execute();

  // Промежуточные дедлайны (контрольные точки сдачи билетов)
  await db.schema
    .createTable('checkpoints')
    .ifNotExists()
    .addColumn('checkpoint_id', 'integer', (col) => col.primaryKey().autoIncrement())
    .addColumn('deadline_at', 'text', (col) => col.notNull())
    .addColumn('reminded_at', 'text')
    .addColumn('processed_at', 'text')
    .execute();

  // Безопасное добавление колонки missed_deadlines в существующую таблицу users
  const userColumns = await sql<{ name: string }>`PRAGMA table_info(users)`.execute(db);
  const hasMissedDeadlines = userColumns.rows.some((col) => col.name === 'missed_deadlines');
  if (!hasMissedDeadlines) {
    await sql`ALTER TABLE users ADD COLUMN missed_deadlines INTEGER NOT NULL DEFAULT 0`.execute(db);
    console.log('Миграция: в таблицу users добавлена колонка missed_deadlines.');
  }

  const ensureColumn = async (tableName: string, columnName: string, columnDefSql: string) => {
    const info = await sql<{ name: string }>`PRAGMA table_info(${sql.raw(tableName)})`.execute(db);
    if (!info.rows.some((c) => c.name === columnName)) {
      await sql`ALTER TABLE ${sql.raw(tableName)} ADD COLUMN ${sql.raw(columnName)} ${sql.raw(columnDefSql)}`.execute(db);
      console.log(`Миграция: в таблицу ${tableName} добавлена колонка ${columnName}.`);
    }
  };

  await ensureColumn('users', 'editor_missed_deadlines', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('users', 'reminders_enabled', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumn('process_config', 'editor_end', 'TEXT');
  await ensureColumn('checkpoints', 'editor_deadline_at', 'TEXT');
  await ensureColumn('checkpoints', 'editor_reminded_at', 'TEXT');
  await ensureColumn('checkpoints', 'editor_processed_at', 'TEXT');
  await ensureColumn('checkpoints', 'is_enabled', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumn('tickets', 'rework_deadline_at', 'TEXT');
  await ensureColumn('tickets', 'rework_reminded_at', 'TEXT');
  await ensureColumn('tickets', 'editor_check_deadline_at', 'TEXT');

  await db.schema
    .createTable('deadline_violations')
    .ifNotExists()
    .addColumn('user_id', 'integer', (col) =>
      col.notNull().references('users.telegram_id').onDelete('cascade')
    )
    .addColumn('violation_key', 'text', (col) => col.notNull())
    .addColumn('role', 'text', (col) => col.notNull())
    .addColumn('reason', 'text', (col) => col.notNull())
    .addColumn('created_at', 'text', (col) => col.notNull())
    .addPrimaryKeyConstraint('pk_deadline_violations', ['user_id', 'violation_key'])
    .execute();

  // Системные настройки автоматики (чекпоинты, автобэкапы и др.)
  await db.schema
    .createTable('system_settings')
    .ifNotExists()
    .addColumn('key', 'text', (col) => col.primaryKey())
    .addColumn('value', 'text', (col) => col.notNull())
    .addColumn('updated_at', 'text', (col) => col.notNull())
    .execute();

  // Состояние .md черновиков билетов (замена manifest.json)
  await db.schema
    .createTable('compiled_tickets')
    .ifNotExists()
    .addColumn('subject_id', 'integer', (col) =>
      col.notNull().references('subjects.subject_id').onDelete('cascade')
    )
    .addColumn('ticket_number', 'integer', (col) => col.notNull())
    .addColumn('ticket_id', 'integer', (col) => col.notNull())
    .addColumn('question', 'text', (col) => col.notNull())
    .addColumn('source_extension', 'text', (col) => col.notNull())
    .addColumn('source_file_version', 'integer', (col) => col.notNull())
    .addColumn('draft_version', 'integer', (col) => col.notNull().defaultTo(1))
    .addColumn('has_short_version', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('review_status', 'text', (col) => col.notNull().defaultTo('draft'))
    .addColumn('converted_at', 'text', (col) => col.notNull())
    .addColumn('edited_at', 'text')
    .addPrimaryKeyConstraint('pk_compiled_tickets', ['subject_id', 'ticket_number'])
    .execute();

  // Однократная миграция data/checkpoint_settings.json -> system_settings
  const legacyCpSettingsPath = join(process.cwd(), 'data', 'checkpoint_settings.json');
  if (existsSync(legacyCpSettingsPath)) {
    try {
      const raw = await readFile(legacyCpSettingsPath, 'utf-8');
      const parsed = JSON.parse(raw);
      const nowIso = new Date().toISOString();
      const entries: [string, string][] = [
        ['checkpoint.auto_remind', parsed.autoRemind !== false ? 'true' : 'false'],
        ['checkpoint.auto_penalize', parsed.autoPenalize !== false ? 'true' : 'false'],
      ];
      for (const [key, value] of entries) {
        await db
          .insertInto('system_settings')
          .values({ key, value, updatedAt: nowIso })
          .onConflict((oc) => oc.column('key').doNothing())
          .execute();
      }
      await unlink(legacyCpSettingsPath);
      console.log('Миграция: checkpoint_settings.json перенесён в SQLite (system_settings).');
    } catch (err) {
      console.warn('Миграция: не удалось импортировать checkpoint_settings.json:', err);
    }
  }

  // Однократная миграция data/compiled/<subjectId>/manifest.json -> compiled_tickets
  const compiledRoot = join(process.cwd(), 'data', 'compiled');
  if (existsSync(compiledRoot)) {
    const subDirs = await readdir(compiledRoot, { withFileTypes: true });
    for (const dir of subDirs) {
      if (!dir.isDirectory()) continue;
      const subId = Number(dir.name);
      if (isNaN(subId)) continue;

      const manifestPath = join(compiledRoot, dir.name, 'manifest.json');
      if (!existsSync(manifestPath)) continue;

      try {
        const subjectExists = await db
          .selectFrom('subjects')
          .select('subjectId')
          .where('subjectId', '=', subId)
          .executeTakeFirst();

        if (subjectExists) {
          const raw = await readFile(manifestPath, 'utf-8');
          const parsed = JSON.parse(raw);
          const ticketsObj = parsed?.tickets || {};
          for (const item of Object.values<any>(ticketsObj)) {
            if (!item || typeof item.ticketNumber !== 'number') continue;
            await db
              .insertInto('compiled_tickets')
              .values({
                subjectId: subId,
                ticketNumber: item.ticketNumber,
                ticketId: Number(item.ticketId || 0),
                question: String(item.question || `Билет №${item.ticketNumber}`),
                sourceExtension: String(item.sourceExtension || '.docx'),
                sourceFileVersion: Number(item.sourceFileVersion || 1),
                draftVersion: Number(item.draftVersion || 1),
                hasShortVersion: item.hasShortVersion ? 1 : 0,
                reviewStatus: item.reviewStatus === 'approved' ? 'approved' : 'draft',
                convertedAt: String(item.convertedAt || new Date().toISOString()),
                editedAt: item.editedAt ? String(item.editedAt) : null,
              })
              .onConflict((oc) => oc.columns(['subjectId', 'ticketNumber']).doNothing())
              .execute();
          }
        }
        await unlink(manifestPath);
        console.log(`Миграция: manifest.json (предмет ${subId}) перенесён в SQLite (compiled_tickets).`);
      } catch (err) {
        console.warn(`Миграция: ошибка переноса manifest.json для предмета ${subId}:`, err);
      }
    }
  }

  await sql`PRAGMA foreign_keys = ON`.execute(db);

  console.log('Миграции выполнены успешно.');
}

