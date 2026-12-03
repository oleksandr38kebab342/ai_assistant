import { describe, expect, it } from 'vitest';
import { isNotName, unsupportedFacts, unsupportedNames, unsupportedReply } from '../../src/chat/verify.js';
import { freshness } from '../../src/rag/retrieval.js';

const context = [
  '<document n="1" title="Адміністрація">',
  'Шпатар Петро Михайлович — Директор інституту; кандидат технічних наук; p.shpatar@chnu.edu.ua',
  'ГОРОДИНСЬКА Ніна Василівна — Секретар ради',
  '</document>',
].join('\n');

describe('unsupportedNames', () => {
  it('passes an answer whose names are in the material', () => {
    expect(unsupportedNames('Директор інституту — Шпатар Петро Михайлович.', context)).toEqual([]);
  });

  it('allows a name in another grammatical case', () => {
    expect(unsupportedNames('Зверніться до Шпатаря Петра Михайловича.', context)).toEqual([]);
    expect(unsupportedNames('Секретар ради — Городинська.', context)).toEqual([]);
  });

  // The failure this guard exists for: the model answered "Довгунь" about a person named Ушенко.
  // The surname itself opens the sentence, so the check lands on the rest of the full name.
  it('catches a name that is absent from the material', () => {
    expect(unsupportedNames('Довгунь Андрій Ярославович — профгрупорг кафедри.', context)).toEqual(['Андрій', 'Ярославович']);
    expect(unsupportedNames('Цю роботу веде Довгунь Андрій.', context)).toContain('Довгунь');
  });

  it('leaves a quoted title alone', () => {
    expect(unsupportedNames('Спеціальність «Ветеринарна медицина» у нас не викладається.', context)).toEqual([]);
  });

  // The model garbles a name as often as it invents one; a misspelling is not worth a refusal.
  it('forgives a name misspelt by up to two letters', () => {
    expect(unsupportedNames('Секретар ради — Городинськ Ніна.', context)).toEqual([]);
  });

  it('does not mistake institutional vocabulary for a name', () => {
    const answer = 'Положення про Вчену раду Чернівецького національного університету діє в Україні. Якщо потрібно — Також дивіться Erasmus.';
    expect(unsupportedNames(answer, context)).toEqual([]);
  });

  it('ignores initials and short words', () => {
    expect(unsupportedNames('Шпатар П.М. — директор.', context)).toEqual([]);
  });

  it('reports each unknown name once', () => {
    const answer = 'Роботою керує Фесів Юрій. За профорієнтацію теж відповідає Фесів.';
    expect(unsupportedNames(answer, context)).toEqual(['Фесів', 'Юрій']);
  });

  it('says nothing about an empty context', () => {
    expect(unsupportedNames('Привіт! Чим можу допомогти?', '')).toEqual([]);
  });
});

describe('isNotName', () => {
  it('matches short service words whole, so they never stand for a name', () => {
    expect(isNotName('про')).toBe(true);
    expect(isNotName('цей')).toBe(true);
  });

  it('does not let the word "стан" swallow a name', () => {
    expect(isNotName('Станіслав')).toBe(false);
    expect(isNotName('Станко')).toBe(false);
    expect(unsupportedNames('Консультує Станіслав Коваль.', context)).toContain('Станіслав');
  });

  it('still covers the case forms of institutional nouns', () => {
    expect(isNotName('Вченої')).toBe(true);
    expect(isNotName('Інституту')).toBe(true);
    expect(isNotName('Раду')).toBe(true);
    expect(isNotName('Положення')).toBe(true);
    expect(isNotName('Гуртожитку')).toBe(true);
    expect(isNotName('Erasmus')).toBe(true);
  });
});

const englishContext = 'Dr. Anna Patel is the head dentist. Opening hours: Monday to Friday.';

describe('unsupportedNames in other languages', () => {
  it('flags an invented English name and passes the known one', () => {
    expect(unsupportedNames('Our head dentist is Dr. John Carter.', englishContext, { language: 'en' })).toContain('Carter');
    expect(unsupportedNames('The head dentist is Dr. Anna Patel, available Monday to Friday.', englishContext, { language: 'en' })).toEqual([]);
  });

  it('counts a name the visitor asked about as supported', () => {
    const answer = 'I have no information about Mykola Vorobey.';
    expect(unsupportedNames(answer, englishContext)).toEqual(['Mykola', 'Vorobey']);
    expect(unsupportedNames(answer, englishContext, { question: 'Who is Mykola Vorobey?' })).toEqual([]);
    expect(unsupportedNames('I have no information about Dr. Patel.', englishContext, { question: 'Who is Dr. Patel?' })).toEqual([]);
  });

  // German capitalises every noun: "Termin" and "Rezeption" are ordinary words, "Maria Schulz" is a name.
  it('takes only a capitalised run as a name in German', () => {
    const germanContext = 'Die Praxis ist am Montag geöffnet. Ärztin: Dr. Anna Patel.';
    const answer = 'Für einen Termin rufen Sie die Rezeption an. Die Ärztin ist Frau Maria Schulz.';
    const names = unsupportedNames(answer, germanContext, { language: 'de' });
    expect(names).toContain('Maria');
    expect(names).toContain('Schulz');
    expect(names).not.toContain('Termin');
    expect(names).not.toContain('Rezeption');
    expect(unsupportedNames('Für einen Termin rufen Sie bitte die Rezeption an.', germanContext, { language: 'de' })).toEqual([]);
  });

  it('matches the language by its primary subtag', () => {
    expect(unsupportedNames('Für einen Termin rufen Sie bitte die Rezeption an.', englishContext, { language: 'de-AT' })).toEqual([]);
  });

  it('knows English days and German forms of address as not names', () => {
    expect(isNotName('Monday')).toBe(true);
    expect(isNotName('Frau')).toBe(true);
    expect(isNotName('Шпатар')).toBe(false);
    expect(isNotName('Carter')).toBe(false);
  });
});

const factContext = 'Телефон: +38 (0372) 54-71-73. E-mail: iftcs@chnu.edu.ua. Вартість навчання 15 000 грн на рік. Адреса: вул. Сторожинецька, 101.';

describe('unsupportedFacts', () => {
  it('checks only the year of a date the model reformatted', () => {
    const material = 'Навчання починається 1 вересня 2025 року.';
    expect(unsupportedFacts('Початок — 01.09.2025.', material)).toEqual([]);
    expect(unsupportedFacts('Початок — 01.09.2026.', material)).toEqual(['01.09.2026']);
  });

  it('accepts a phone, e-mail or price written in another form', () => {
    expect(unsupportedFacts('Телефон +38 (0372) 54-71-73, пошта iftcs@chnu.edu.ua.', factContext)).toEqual([]);
    expect(unsupportedFacts('Вартість — 15000 грн.', factContext)).toEqual([]);
    expect(unsupportedFacts('Телефон: 54-71-73', factContext)).toEqual([]);
  });

  it('flags an invented price or phone number', () => {
    expect(unsupportedFacts('Вартість — 12 000 грн.', factContext)).toEqual(['12 000']);
    expect(unsupportedFacts('Телефон: 54-71-74', factContext)).toEqual(['54-71-74']);
  });

  it('checks e-mail addresses and hosts, ignoring the digits inside them', () => {
    expect(unsupportedFacts('Пишіть на info@chnu.edu.ua', factContext)).toEqual(['info@chnu.edu.ua']);
    expect(unsupportedFacts('Пишіть на iftcs2024@chnu.edu.ua', factContext)).toEqual(['iftcs2024@chnu.edu.ua']);
    expect(unsupportedFacts('Деталі на сайті example.com', factContext)).toEqual(['example.com']);
    expect(unsupportedFacts('Деталі на chnu.edu.ua', factContext)).toEqual([]);
    expect(unsupportedFacts('Деталі на https://www.chnu.edu.ua/about.', factContext)).toEqual([]);
    expect(unsupportedFacts('Деталі на https://example.org/page.', factContext)).toEqual(['https://example.org/page']);
  });

  it('ignores numbers shorter than three digits', () => {
    expect(unsupportedFacts('Навчання триває 4 роки, 2 семестри.', factContext)).toEqual([]);
  });

  it('counts the visitor question as material', () => {
    expect(unsupportedFacts('Room 305 is on the third floor.', 'Rooms are on floors 1-3.', 'Where is room 305?')).toEqual([]);
  });

  it('works for English contacts and prices', () => {
    const context = 'Call us at (555) 123-4567 or email info@smile-clinic.com. Whitening costs $250.';
    expect(unsupportedFacts('Whitening costs $300.', context)).toEqual(['300']);
    expect(unsupportedFacts('Call (555) 123-4567.', context)).toEqual([]);
  });
});

describe('unsupportedFacts with the formats a model rewrites', () => {
  it.each([
    ['Вартість 1 500,00 грн.', 'Вартість 1500 грн.'],
    ['Навчальний рік 2024–2025.', 'Прийом у 2024 та 2025 роках.'],
    ['Навчальний рік 2024-2025.', 'Роки: 2024, 2025.'],
    ['Режим: 9:00–18:00.', 'Режим роботи: з 9:00 до 18:00.'],
    ['Відкрито з 9:00.', 'Режим роботи: 9:00-18:00.'],
    ['Прийом о 09:00.', 'Прийом о 9:00.'],
    ['Іспити 12,13 липня.', 'Іспити 12 і 13 липня.'],
    ['Прийом 15.09.2024–20.09.2024.', 'з 15.09.2024 по 20.09.2024'],
    ['Price: 1,500 dollars.', 'Price 1500 USD.'],
  ])('accepts "%s" over "%s"', (answer, material) => expect(unsupportedFacts(answer, material)).toEqual([]));

  it.each([
    ['Знижка 500 грн.', 'Ціна 1500 грн.'],
    ['Ціна 1500 грн.', 'Ціна 15 000 грн.'],
    ['Ціна 15,000 грн.', 'Ціна 1500 грн.'],
    ['Телефон +38 (0372) 55-10-20.', 'Телефон +38 (0372) 54-71-73.'],
    ['Прийом 2024–2026.', 'Прийом у 2024 та 2025 роках.'],
  ])('flags "%s" over "%s"', (answer, material) => expect(unsupportedFacts(answer, material)).not.toEqual([]));
});

describe('unsupportedNames across scripts', () => {
  // The material is Ukrainian, the answer English: the names are transliterated and cannot be compared.
  it('does not judge Latin words against Cyrillic-only material', () => {
    const material = "Чернівецький національний університет пропонує бакалаврську програму з комп'ютерних наук.";
    expect(unsupportedNames('The Chernivtsi National University offers a bachelor program in Computer Science.', material, { language: 'en' })).toEqual([]);
  });

  it('still judges a Cyrillic name against Cyrillic material', () => {
    expect(unsupportedNames('Директор інституту — пан Коваленко Ігор.', context)).toContain('Коваленко');
  });
});

describe('unsupportedReply', () => {
  it('answers Ukrainian for uk and English for every other language', () => {
    expect(unsupportedReply('uk')).toMatch(/^Не можу це підтвердити/);
    expect(unsupportedReply('en')).toMatch(/^I cannot confirm/);
    expect(unsupportedReply('de')).toMatch(/^Das kann ich/);
    expect(unsupportedReply('xx')).toBe(unsupportedReply('en'));
  });
});

describe('freshness', () => {
  const now = Date.parse('2026-10-06T00:00:00Z');

  it('is 1 for today and 0.5 at one half-life', () => {
    expect(freshness('2026-10-06T00:00:00Z', now, 365)).toBeCloseTo(1, 3);
    expect(freshness('2025-10-06T00:00:00Z', now, 365)).toBeCloseTo(0.5, 2);
  });

  it('decays for older documents', () => {
    expect(freshness('2018-10-26T00:00:00Z', now, 365)).toBeLessThan(0.01);
  });

  it('is 0 without a usable date, so undated documents are not penalised', () => {
    expect(freshness(undefined, now, 365)).toBe(0);
    expect(freshness('не дата', now, 365)).toBe(0);
  });
});
