import { describe, expect, it } from 'vitest';
import { replyPool } from '../../src/chat/attitude.js';
import { systemPrompt } from '../../src/chat/prompt.js';

const PROFANITY = /(хуй|хуя|хулі|бляд|бля|пізд|довбойоб|мудак|нахуй|їб|єб|срати)/iu;

describe('polite tone', () => {
  it('has no profanity in the system prompt', () => {
    const prompt = systemPrompt('Test', 'polite');
    expect(prompt).not.toMatch(PROFANITY);
    expect(prompt).not.toContain('sharp-tongued');
    expect(prompt).toMatch(/be polite/i);
  });

  it('keeps the fact rules in the polite prompt', () => {
    const prompt = systemPrompt('Test', 'polite');
    expect(prompt).toContain('<context>');
    expect(prompt).toMatch(/Never invent/);
    expect(prompt).toMatch(/Refer to a page by its title/);
    expect(prompt).toContain('NO_ANSWER:');
  });

  it('gives a site without a persona in its own bundle the polite style, even with the sharp tone', () => {
    const prompt = systemPrompt('Test', 'sharp', 'de');
    expect(prompt).toMatch(/be polite/i);
    expect(prompt).not.toContain('sharp-tongued');
    expect(prompt).not.toMatch(PROFANITY);
  });

  it('uses polite guard replies', () => {
    for (const reply of [...replyPool('injection', 'polite', 'uk'), ...replyPool('offtopic', 'polite', 'uk')]) {
      expect(reply).not.toMatch(PROFANITY);
    }
  });
});
