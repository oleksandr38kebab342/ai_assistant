import { describe, expect, it } from 'vitest';
import { stripEmoji } from '../../src/chat/answer-guards.js';
import { isSmallTalk } from '../../src/chat/smalltalk.js';
import { turnQueries } from '../../src/rag/queries.js';

describe('stripEmoji', () => {
  it('removes emoji and tidies the spacing around them', () => {
    expect(stripEmoji('Привіт! 😊 Чим допомогти? 🎓')).toBe('Привіт! Чим допомогти?');
    expect(stripEmoji('Вартість — 44 000 грн ✅.')).toBe('Вартість — 44 000 грн.');
  });

  it('keeps ordinary text unchanged', () => {
    expect(stripEmoji('Адреса: вул. Сторожинецька, 101.')).toBe('Адреса: вул. Сторожинецька, 101.');
  });
});

describe('isSmallTalk', () => {
  it.each(['Привіт!', 'дякую', 'жаль', 'ок', 'Ок!', 'Так', 'Ок, дякую', 'Як справи?', 'розкажи анекдот', 'хто ти', '  '])(
    'treats "%s" as small talk',
    (message) => expect(isSmallTalk(message)).toBe(true),
  );

  it.each([
    'Де знаходиться інститут?',
    'жаль, що немає розкладу на завтра — де його шукати?',
    'Які кафедри є в інституті?',
    'ціна',
    // a reaction at the start of a question is not small talk: the question must be searched
    'Так, а де деканат?',
    'Ок, скільки коштує?',
    'Привіт, де деканат?',
  ])('treats "%s" as a question', (message) => expect(isSmallTalk(message)).toBe(false));
});

describe('isSmallTalk in every language', () => {
  // Small talk comes from all bundles, so an English or Polish visitor on any site is recognised.
  it.each(['Thanks!', 'Thank you very much', 'Danke', 'Dziękuję', 'Hello', 'Hi!', 'Hallo', 'Cześć'])(
    'treats "%s" as small talk',
    (message) => expect(isSmallTalk(message)).toBe(true),
  );

  it.each([
    'Thanks, where is the office?',
    'Hello, how much is it?',
    'Dziękuję, a gdzie parking?',
  ])('treats "%s" as a question', (message) => expect(isSmallTalk(message)).toBe(false));
});

describe('turnQueries', () => {
  it('searches a first question as is', () => {
    expect(turnQueries('Де знаходиться інститут?')).toEqual([{ text: 'Де знаходиться інститут?', weight: 1 }]);
  });

  it('treats a follow-up without new words as a continuation', () => {
    const [own, combined] = turnQueries('А який у нього телефон?', 'Де знаходиться інститут?');
    expect(own!.weight).toBeLessThan(combined!.weight);
    expect(combined!.text).toContain('Де знаходиться інститут?');
  });

  it('treats a short follow-up with a new word as a new topic', () => {
    const [own, combined] = turnQueries('а вартість навчання', 'як оплатити навчання');
    expect(own!.weight).toBeGreaterThan(combined!.weight);
  });
});

describe('isSmallTalk: common multi-word thanks and greetings', () => {
  it.each(['hey there', 'Дякую за допомогу!', 'danke schön'])('treats "%s" as small talk', (message) =>
    expect(isSmallTalk(message)).toBe(true),
  );
});
