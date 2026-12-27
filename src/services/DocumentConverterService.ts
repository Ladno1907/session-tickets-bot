import { copyFile, rename, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname, basename } from 'node:path';
import { compilationStorage } from '../storage/CompilationStorage.js';
import { beautifyAndFormatMarkdown } from './converters/markdownBeautifier.js';
import { convertDocxToMarkdown, convertLegacyDocToMarkdown, runLibreOffice } from './converters/docxConverter.js';
import { convertOdtToMarkdown } from './converters/odtConverter.js';
import { convertPdfToMarkdown } from './converters/pdfConverter.js';

export interface ConvertTicketInput {
  subjectId: number;
  ticketNumber: number;
  question: string;
  sourceFilePath: string;
  sourceExtension: string;
  authorName?: string;
  editorName?: string;
  sources?: Array<string>;
}

/**
 * Фасад конвертации студенческих решений (`.docx`, `.odt`, `.pdf`, `.doc`)
 * в чистовой Markdown + LaTeX с YAML frontmatter.
 */
export class DocumentConverterService {
  public async convertToDraftMarkdown(input: ConvertTicketInput): Promise<string> {
    const ext = input.sourceExtension.toLowerCase();
    await compilationStorage.ensureSubjectDirs(input.subjectId);
    await compilationStorage.clearTicketImages(input.subjectId, input.ticketNumber);

    let bodyMarkdown = '';

    if (ext === '.docx') {
      bodyMarkdown = await convertDocxToMarkdown(input.subjectId, input.ticketNumber, input.sourceFilePath);
    } else if (ext === '.odt') {
      bodyMarkdown = await convertOdtToMarkdown(input.subjectId, input.ticketNumber, input.sourceFilePath);
    } else if (ext === '.pdf') {
      bodyMarkdown = await convertPdfToMarkdown(input.subjectId, input.ticketNumber, input.sourceFilePath);
    } else if (ext === '.doc') {
      bodyMarkdown = await convertLegacyDocToMarkdown(input.subjectId, input.ticketNumber, input.sourceFilePath);
    } else {
      throw new Error(`Неподдерживаемый формат файла для конвертации: ${ext}`);
    }

    const existingMd = await compilationStorage.readDraftMarkdown(input.subjectId, input.ticketNumber);
    const preservedSources = existingMd ? this.extractExistingSourcesFromFrontmatter(existingMd) : new Array<string>();
    const mergedSources = input.sources && input.sources.length > 0 ? input.sources : preservedSources;

    const frontmatter = this.buildYamlFrontmatter({
      ticket: input.ticketNumber,
      question: input.question.trim(),
      author: input.authorName?.trim() || '',
      editor: input.editorName?.trim() || '',
      sources: mergedSources,
    });

    const polishedBody = beautifyAndFormatMarkdown(bodyMarkdown, input.question);
    const fullMarkdown = `${frontmatter}\n# Билет №${input.ticketNumber}. ${input.question.trim()}\n\n${polishedBody}\n`;

    await this.saveSourcePdf(input.subjectId, input.ticketNumber, input.sourceFilePath, ext).catch((err: any) => {
      console.warn(`source_pdf №${input.ticketNumber}: ${err?.message || err}`);
    });

    return compilationStorage.writeDraftMarkdown(input.subjectId, input.ticketNumber, fullMarkdown);
  }

  private buildYamlFrontmatter(meta: {
    ticket: number;
    question: string;
    author: string;
    editor: string;
    sources: Array<string>;
  }): string {
    const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const sourcesBlock =
      meta.sources.length > 0
        ? `sources:\n${meta.sources.map((s) => `  - "${esc(s)}"`).join('\n')}`
        : 'sources: []';

    return new Array<string>(
      '---',
      `ticket: ${meta.ticket}`,
      `question: "${esc(meta.question)}"`,
      `author: "${esc(meta.author)}"`,
      `editor: "${esc(meta.editor)}"`,
      sourcesBlock,
      '---'
    ).join('\n');
  }

  private extractExistingSourcesFromFrontmatter(rawMd: string): Array<string> {
    const match = rawMd.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) return new Array<string>();

    const yamlBody = match.at(1) || '';
    const inlineMatch = yamlBody.match(/^sources:\s*\[([^\]]*)\]/m);
    if (inlineMatch) {
      return (inlineMatch.at(1) || '')
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    }

    const lines = yamlBody.split(/\r?\n/);
    const sources = new Array<string>();
    let inSources = false;

    for (const line of lines) {
      if (/^sources:\s*$/.test(line.trim())) {
        inSources = true;
        continue;
      }
      if (inSources) {
        const itemMatch = line.match(/^\s*-\s*(.+)$/);
        if (itemMatch) {
          sources.push((itemMatch.at(1) || '').trim().replace(/^["']|["']$/g, ''));
        } else if (/^\S/.test(line)) {
          break;
        }
      }
    }

    return sources;
  }

  private async saveSourcePdf(
    subjectId: number,
    ticketNumber: number,
    sourceFilePath: string,
    ext: string
  ): Promise<void> {
    const { baseDir } = compilationStorage.getSubjectDirs(subjectId);
    const sourcePdfDir = join(baseDir, 'source_pdf');
    await mkdir(sourcePdfDir, { recursive: true });
    const outPdfPath = join(sourcePdfDir, `ticket_${ticketNumber}.pdf`);

    if (ext === '.pdf') {
      await copyFile(sourceFilePath, outPdfPath);
      return;
    }

    await runLibreOffice('pdf', sourcePdfDir, sourceFilePath);

    const generatedPath = join(sourcePdfDir, `${basename(sourceFilePath, extname(sourceFilePath))}.pdf`);
    if (existsSync(generatedPath) && generatedPath !== outPdfPath) {
      await rename(generatedPath, outPdfPath);
    }
  }
}

export const documentConverterService = new DocumentConverterService();

