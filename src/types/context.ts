import { Api, Context, SessionFlavor } from 'grammy';
import { FileApiFlavor, FileFlavor } from '@grammyjs/files';

export interface SessionMeta {
  notice?: string;
  pagination?: Record<string, number>;
  pendingConfirmKey?: string;

  // Обратная связь
  fbReturnScreenId?: string;
  fbRoleLabel?: string;

  // Подготовка и регистрация (Админ)
  targetField?: 'registrationEnd' | 'distributionEnd' | 'ticketingEnd';
  subjectAction?: 'view_students' | 'manage_editors' | 'manage_subjects';
  targetSubjectId?: number;
  editorInputType?: 'assign' | 'unassign';

  // Выгрузка файлов
  filesSubjectId?: number;

  // Дедлайны и отчисления
  dlMode?: 'overview' | 'add_date' | 'set_editor_end' | 'set_rework_days' | 'set_check_days' | 'misses' | 'confirm_expel';
  dlReturnScreenId?: string;
  expelTargetUid?: number;
  expelTargetName?: string;

  // График дедлайнов и правила
  infoMode?: 'schedule' | 'rules';
  infoReturnScreenId?: string;
  infoRole?: 'student' | 'editor' | 'admin';

  // Управление билетами (Админ)
  admTkMode?: 'subjects' | 'list' | 'card' | 'pick_student' | 'pick_editor' | 'replace_file' | 'edit_question' | 'set_status_comment';
  admTkSubjectId?: number;
  admTkTicketId?: number;
  admTkTargetStatus?: 'in_progress' | 'on_check' | 'on_rework' | 'approved';

  // Сборка конспекта и шпор
  compMode?: 'subjects' | 'dashboard' | 'list' | 'ticket_card' | 'import_zip' | 'import_questions' | 'confirm_broadcast';
  compSubjectId?: number;
  compTicketNum?: number;

  // Массовая рассылка
  bcMode?: 'all' | 'students' | 'editors' | 'students_by_sub' | 'editors_by_sub' | 'by_fio' | 'debtors';
  bcStep?: 'select_mode' | 'select_subjects' | 'select_fio' | 'attach_files' | 'input_text';
  bcSubjectIds?: Array<number>;
  bcRecipients?: Array<number>;
  bcDocs?: Array<{ fileId: string; fileName: string; kind?: 'document' | 'photo' }>;

  // Студент
  selectionType?: 'student' | 'editor';
  selectedSubjectIds?: Array<number>;
  targetTicketId?: number;

  // Редактор
  reviewTicketId?: number;
  edActionMode?: 'rework' | 'replace';
}

/**
 * Структура пользовательской сессии grammY, сохраняемой в SQLite.
 */
export interface BotSessionData {
  /** Идентификатор текущего активного экрана в {@link ScreenFactory}. */
  currentScreenId: string;
  /** Типизированные временные данные текущего сценария. */
  meta: SessionMeta;
}

/** Расширенный контекст grammY с поддержкой сессий бота. */
export type MyContext = FileFlavor<Context & SessionFlavor<BotSessionData>>;
export type MyApi = FileApiFlavor<Api>;

