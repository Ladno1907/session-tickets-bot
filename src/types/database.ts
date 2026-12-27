import type { Generated } from 'kysely';
import type { TicketStatus, ProcessStage } from './entities.js';

/**
 * Схема таблиц базы данных SQLite для query-builder Kysely.
 */
export interface DatabaseSchema {
  users: UsersTable;
  subjects: SubjectsTable;
  registrations_for_subjects: RegistrationsForSubjectTable;
  editors_for_subjects: EditorsForSubjectTable;
  editor_requests: EditorRequestsTable;
  tickets: TicketsTable;
  process_config: ProcessConfigTable;
  user_main_menu_states: UserMainMenuStateTable;
  sessions: SessionsTable;
  checkpoints: CheckpointsTable;
  system_settings: SystemSettingsTable;
  compiled_tickets: CompiledTicketsTable;
  deadline_violations: DeadlineViolationsTable;
}

export interface SessionsTable {
  telegramId: number;
  sessionData: string | null;
  updatedAt: string;
}

export interface UsersTable {
  telegramId: number;
  userName: string;
  registeredAt: string;
  student: 0 | 1;
  editor: 0 | 1;
  chiefEditor: 0 | 1;
  missedDeadlines: Generated<number>;
  editorMissedDeadlines: Generated<number>;
  remindersEnabled: Generated<0 | 1>;
}

export interface SubjectsTable {
  subjectId: Generated<number>;
  subjectName: string;
}

export interface RegistrationsForSubjectTable {
  telegramId: number;
  subjectId: number;
}

export interface EditorsForSubjectTable {
  telegramId: number;
  subjectId: number;
}

export interface EditorRequestsTable {
  telegramId: number;
  subjectId: number;
}

export interface TicketsTable {
  ticketId: Generated<number>;
  subjectId: number;
  ticketNumber: number;
  question: string;
  studentId?: number | null;
  editorId?: number | null;
  studentComment?: string | null;
  editorComment?: string | null;
  updatedAt: string;
  status?: TicketStatus | null;
  fileVersion?: number | null;
  fileExtension?: string | null;
  reworkDeadlineAt?: string | null;
  reworkRemindedAt?: string | null;
  editorCheckDeadlineAt?: string | null;
}

export interface ProcessConfigTable {
  id: 'global';
  currentStage: ProcessStage;
  registrationEnd?: string;
  distributionEnd?: string;
  ticketingEnd?: string;
  editorEnd?: string | null;
}

export interface UserMainMenuStateTable {
  telegramId: number;
  messageId: number;
  lastUpdated: string;
}

export interface CheckpointsTable {
  checkpointId: Generated<number>;
  deadlineAt: string;
  remindedAt?: string | null;
  processedAt?: string | null;
  editorDeadlineAt?: string | null;
  editorRemindedAt?: string | null;
  editorProcessedAt?: string | null;
  isEnabled: Generated<0 | 1>;
}

export interface DeadlineViolationsTable {
  userId: number;
  violationKey: string;
  role: 'student' | 'editor';
  reason: string;
  createdAt: string;
}

export interface SystemSettingsTable {
  key: string;
  value: string;
  updatedAt: string;
}

export interface CompiledTicketsTable {
  subjectId: number;
  ticketNumber: number;
  ticketId: number;
  question: string;
  sourceExtension: string;
  sourceFileVersion: number;
  draftVersion: number;
  hasShortVersion: 0 | 1;
  reviewStatus: 'draft' | 'approved';
  convertedAt: string;
  editedAt?: string | null;
}

