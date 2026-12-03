import { describe, expect, it } from 'vitest';
import { expiryFromTags, extractUploadText, isExpired, manualRecordToDocument, recordDocumentId, uploadDocumentId } from '../../src/knowledge/manual.js';

describe('manualRecordToDocument', () => {
  const rec = {
    id: 'rec-20261025-ab12',
    title: 'Оплата за гуртожиток',
    questions: ['скільки коштує гуртожиток', 'ціна проживання'],
    answer: 'Проживання коштує 1200 грн на місяць.',
    source_label: 'Дані студмістечка',
    created_at: '2026-10-25T10:00:00Z',
  };

  it('is a manual document whose body holds both the questions and the answer', () => {
    const doc = manualRecordToDocument(rec, 'uk');
    expect(doc.source_type).toBe('manual');
    expect(doc.document_id).toBe('manual/rec-20261025-ab12');
    // questions drive retrieval; the answer is what the model reads
    expect(doc.content).toContain('скільки коштує гуртожиток');
    expect(doc.content).toContain('ціна проживання');
    expect(doc.content).toContain('1200 грн');
    expect(doc.tags).toContain('manual');
    expect(doc.tags).toContain('label:Дані студмістечка');
  });

  it('builds the id with the manual/ prefix', () => {
    expect(recordDocumentId('rec-1')).toBe('manual/rec-1');
    expect(uploadDocumentId('2026_file.pdf')).toBe('manual/upload/2026_file');
  });

  it('carries valid_until as a tag so retrieval can drop a lapsed record', () => {
    const doc = manualRecordToDocument({ ...rec, valid_until: '2026-09-01' }, 'uk');
    expect(expiryFromTags(doc.tags)).toBe('2026-09-01');
  });
});

describe('isExpired', () => {
  it('is true only when the date is before the reference day', () => {
    expect(isExpired('2020-01-01', '2026-10-25')).toBe(true);
    expect(isExpired('2030-01-01', '2026-10-25')).toBe(false);
    expect(isExpired('2026-10-25', '2026-10-25')).toBe(false); // same day still valid
  });
  it('treats a missing or unparseable date as never expiring', () => {
    expect(isExpired(undefined)).toBe(false);
    expect(isExpired('незабаром', '2026-10-25')).toBe(false);
  });
});

describe('extractUploadText', () => {
  it('reads a Markdown file and takes its first heading as the title', async () => {
    const data = new TextEncoder().encode('# Умови вступу\n\nДетальні умови вступу на 2026 рік.');
    const { title, content } = await extractUploadText('umovy.md', data, { maxPages: 10 });
    expect(title).toBe('Умови вступу');
    expect(content).toContain('Детальні умови');
  });

  it('reads plain text, falling back to the file name for the title', async () => {
    const { title, content } = await extractUploadText('notes.txt', new TextEncoder().encode('Просто текст.'), { maxPages: 10 });
    expect(title).toBe('notes');
    expect(content).toBe('Просто текст.');
  });
});
