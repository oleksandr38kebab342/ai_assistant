import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The widget is a plain <script> IIFE with no exports, so its pure rendering helpers
 * (escapeHtml … markdown) are sliced out of the source and evaluated on their own.
 */
function loadRenderer(): { markdown: (t: string) => string; safeUrl: (u: string) => string | null } {
  const source = readFileSync(new URL('../../public/widget.js', import.meta.url), 'utf8');
  const start = source.indexOf('  function escapeHtml(s) {');
  const end = source.indexOf('  // ---------- DOM');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const factory = new Function(`${source.slice(start, end)}\nreturn { markdown: markdown, safeUrl: safeUrl };`);
  return factory() as ReturnType<typeof loadRenderer>;
}

const { markdown, safeUrl } = loadRenderer();

describe('widget markdown', () => {
  // Regression: the code-span placeholder used to be " <index> ", so any bare number in an
  // answer — a price, a year, a phone or a room — was replaced by "<code>undefined</code>".
  it.each([
    ['Вартість навчання 44 000 грн на рік.', '44 000 грн'],
    ['Телефон: 0372 54-71-73, корпус 5, поверх 2.', 'корпус 5, поверх 2'],
    ['Вступ у 2025 році.', 'Вступ у 2025 році'],
  ])('keeps bare numbers intact: %s', (input, expected) => {
    const html = markdown(input);
    expect(html).toContain(expected);
    expect(html).not.toContain('undefined');
    expect(html).not.toContain('<code>');
  });

  it('still renders real code spans', () => {
    expect(markdown('Виконайте `npm run knowledge:index` у терміналі.')).toContain('<code>npm run knowledge:index</code>');
  });

  it('escapes HTML in text and in code spans', () => {
    const html = markdown('Тег `<script>alert(1)</script>` та <b>жирний</b>.');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>жирний');
    expect(html).toContain('&lt;script&gt;');
  });

  it('renders headings, lists and emphasis', () => {
    expect(markdown('## Вартість')).toBe('<p><strong>Вартість</strong></p>');
    expect(markdown('- денна\n- заочна')).toBe('<ul><li>денна</li><li>заочна</li></ul>');
    expect(markdown('**44 000** грн')).toContain('<strong>44 000</strong>');
  });

  it('strips NUL so it cannot forge a code placeholder', () => {
    expect(markdown('текст \u00000\u0000 далі')).not.toContain('<code>');
  });
});

describe('widget safeUrl', () => {
  it.each(['https://chnu.edu.ua/a', '/kontakty/', 'mailto:a@b.ua', 'tel:+380372547173'])('allows %s', (url) => {
    expect(safeUrl(url)).toBeTruthy();
  });

  it.each(['javascript:alert(1)', 'data:text/html,<script>', '//evil.example.com', 'vbscript:x'])('rejects %s', (url) => {
    expect(safeUrl(url)).toBeNull();
  });
});
