import { mkdir, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';

export interface ViolationLogEntry {
  telegramId: number;
  userName: string;
  role: 'student' | 'editor';
  reason: string;
  details: string;
  totalViolationsCount: number;
}

/**
 * Хранилище журнала срывов дедлайнов (`./data/violations.md`) для проверки главным редактором.
 */
export class ViolationsStorage {
  private readonly filePath = join(process.cwd(), 'data', 'violations.md');

  public async appendViolation(entry: ViolationLogEntry): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });

    if (!existsSync(this.filePath)) {
      await appendFile(
        this.filePath,
        `# 🚨 Журнал срывов дедлайнов\n\n---\n\n`,
        'utf-8'
      );
    }

    const now = new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
    const roleLabel = entry.role === 'student' ? '🎓 Студент' : '👑 Редактор';

    const block =
      `### ⚠️ Срыв от ${now} (МСК)\n` +
      `- **Участник:** ${entry.userName} (\`ID: ${entry.telegramId}\`)\n` +
      `- **Роль:** ${roleLabel}\n` +
      `- **Причина:** ${entry.reason}\n` +
      `- **Текущий счётчик срывов (${entry.role === 'student' ? 'студент' : 'редактор'}):** **${entry.totalViolationsCount}**\n` +
      (entry.details ? `\n${entry.details}\n` : '') +
      `\n---\n\n`;

    await appendFile(this.filePath, block, 'utf-8');
  }

  public getFilePath(): string {
    return this.filePath;
  }
}

export const violationsStorage = new ViolationsStorage();

