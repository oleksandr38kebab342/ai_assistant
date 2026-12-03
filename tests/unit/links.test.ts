import { describe, expect, it } from 'vitest';
import { sanitizeLinks } from '../../src/chat/links.js';

// The assistant never prints a URL: sources are listed separately under the answer.

describe('sanitizeLinks', () => {
  it('removes an invented link and the colon left behind', () => {
    const answer = 'Більш детально — на сторінці з вартістю навчання: https://www.chnu.edu.ua/nauka/napravlenia-naukovogo-stupenia/';
    expect(sanitizeLinks(answer)).toBe('Більш детально — на сторінці з вартістю навчання');
  });

  it('removes even a real link, because sources are shown under the answer', () => {
    const answer = 'Дивіться https://www.chnu.edu.ua/media/bgjbkaga/mag_2024.pdf та https://media.chnu.edu.ua/media/hd4osqwr/bak_povn_2026.pdf';
    const cleaned = sanitizeLinks(answer);
    expect(cleaned).not.toMatch(/https?:\/\//);
    expect(cleaned).toBe('Дивіться та');
  });

  // The domain after "@" used to be stripped as a bare link, leaving the visitor "iftcs@".
  it('keeps an e-mail address whole', () => {
    expect(sanitizeLinks('Пишіть на iftcs@chnu.edu.ua або дивіться chnu.edu.ua/kontakty.')).toBe('Пишіть на iftcs@chnu.edu.ua або дивіться');
    expect(sanitizeLinks('Email info@smile-clinic.com.')).toBe('Email info@smile-clinic.com.');
  });

  it('keeps the label of a markdown link and drops the target', () => {
    expect(sanitizeLinks('Див. [Вартість навчання](https://example.com/fake) для деталей.')).toBe(
      'Див. Вартість навчання для деталей.',
    );
  });

  it('drops a foreign host and a site-relative path alike', () => {
    expect(sanitizeLinks('Дивіться https://evil.example.com/pro-instytut/kontakty тут')).toBe('Дивіться тут');
    expect(sanitizeLinks('Деталі на [сторінці контактів](/pro-instytut/kontakty/).')).toBe(
      'Деталі на сторінці контактів.',
    );
  });

  it('removes a bare domain of other zones too, keeping e-mail addresses whole', () => {
    expect(sanitizeLinks('Деталі на uni-krakow.pl/rekrutacja та example.info.')).toBe('Деталі на та');
    expect(sanitizeLinks('Schreiben Sie an info@hochschule.de.')).toBe('Schreiben Sie an info@hochschule.de.');
  });

  it('removes a bare domain without a protocol', () => {
    expect(sanitizeLinks('Файл chnu.edu.ua/media/bgjbkaga/mag_2024.pdf містить таблицю.')).not.toContain(
      'chnu.edu.ua',
    );
  });

  it('keeps a colon that does not introduce a removed link', () => {
    const answer = 'Потрібні документи:\n- паспорт\n- довідка';
    expect(sanitizeLinks(answer)).toBe(answer);
  });

  it('drops the colon that introduced a link on the same line', () => {
    expect(sanitizeLinks('Потрібні документи: https://www.chnu.edu.ua/a/b.pdf\n- паспорт')).toBe(
      'Потрібні документи\n- паспорт',
    );
  });

  it('leaves ordinary answers untouched', () => {
    const answer = 'Інститут розташований на вул. Сторожинецькій, 101.\nТелефон: +38 (0372) 54-71-73.';
    expect(sanitizeLinks(answer)).toBe(answer);
  });
});
