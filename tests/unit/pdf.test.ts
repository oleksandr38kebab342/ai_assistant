import { describe, expect, it } from 'vitest';
import { keepOwnSection } from '../../src/knowledge/pipeline.js';

// University-wide price tables list every faculty. Another faculty's "Комп'ютерні науки" costs
// 34 650 by correspondence where ours costs 37 200, so its rows must not reach the context.
describe('keepOwnSection', () => {
  const own = /ФІЗИКО-ТЕХНІЧНИХ ТА КОМП.ЮТЕРНИХ НАУК/u;
  const table = [
    'Перелік спеціальностей і вартості навчання',
    'Спеціальність | Термін | Денна | Заочна',
    '## НАВЧАЛЬНО-НАУКОВИЙ ІНСТИТУТ БІОЛОГІЇ, ХІМІЇ ТА БІОРЕСУРСІВ',
    'Біологія | 1р 4м | 36 000 | 30 000',
    "## НАВЧАЛЬНО-НАУКОВИЙ ІНСТИТУТ ФІЗИКО-ТЕХНІЧНИХ ТА КОМП'ЮТЕРНИХ НАУК",
    "Комп'ютерні науки | 1р 4м | 44 000 | 37 200",
    '## ФАКУЛЬТЕТ МАТЕМАТИКИ ТА ІНФОРМАТИКИ',
    "Комп'ютерні науки | 1р 4м | 44 000 | 34 650",
  ].join('\n');

  it('keeps the preamble and our section only', () => {
    const kept = keepOwnSection(table, own);
    expect(kept).toContain('Спеціальність | Термін | Денна | Заочна');
    expect(kept).toContain('44 000 | 37 200');
    expect(kept).not.toContain('34 650');
    expect(kept).not.toContain('Біологія');
  });

  it('matches our heading whatever apostrophe the PDF uses', () => {
    expect(keepOwnSection(table.replace("КОМП'ЮТЕРНИХ", 'КОМП’ЮТЕРНИХ'), own)).not.toContain('Біологія');
  });

  it('leaves a document without our heading whole rather than lose rows', () => {
    const other = ['Заголовок', '## ЮРИДИЧНИЙ ФАКУЛЬТЕТ', 'Право | 40 000'].join('\n');
    expect(keepOwnSection(other, own)).toBe(other);
  });
});
import { detectColumns, type Item } from '../../src/knowledge/pdf.js';

const item = (str: string, x: number, y: number, width = str.length * 6): Item => ({ str, x, y, width, fontSize: 12 });

describe('detectColumns', () => {
  it('finds column starts that repeat across table rows', () => {
    const rows = Array.from({ length: 8 }, (_, i) => [
      item(`Спеціальність ${i}`, 50, 500 - i * 20, 180),
      item('1р 4м', 300, 500 - i * 20, 30),
      item(`${39 + i} 000`, 400, 500 - i * 20, 33),
      item(`${29 + i} 500`, 470, 500 - i * 20, 33),
    ]);
    // positions are bucketed, so they are compared with the same tolerance the renderer uses
    const columns = detectColumns(rows);
    expect(columns).toHaveLength(3);
    for (const [i, expected] of [300, 400, 470].entries()) expect(Math.abs(columns[i]! - expected)).toBeLessThanOrEqual(6);
  });

  it('ignores ordinary prose where gaps do not line up', () => {
    const lines = [
      [item('Університет', 50, 500), item('є', 130, 500), item('центром', 145, 500)],
      [item('інноваційної', 50, 480), item('освіти', 170, 480), item('та', 220, 480)],
      [item('наукових', 50, 460), item('досліджень', 125, 460)],
      [item('для', 50, 440), item('відбудови', 85, 440), item('України', 200, 440)],
    ];
    expect(detectColumns(lines)).toEqual([]);
  });
});

import { pdfPageLimit } from '../../src/knowledge/loaders/linked-documents.js';

describe('pdfPageLimit', () => {
  const overrides = [{ pattern: 'zbirnyk-normatyvnykh-dokumentiv', maxPages: 400 }];

  it('raises the limit only for the document named in the override', () => {
    expect(pdfPageLimit('https://media.chnu.edu.ua/media/x/zbirnyk-normatyvnykh-dokumentiv-chnu_2021.pdf', 150, overrides)).toBe(400);
    expect(pdfPageLimit('https://media.chnu.edu.ua/media/x/bak_povn_2026.pdf', 150, overrides)).toBe(150);
  });

  it('keeps the global limit when nothing is overridden', () => {
    expect(pdfPageLimit('https://example.com/a.pdf', 150, [])).toBe(150);
  });
});
