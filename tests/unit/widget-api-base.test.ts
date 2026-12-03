import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The widget's API base comes from its own script URL. The line that computes it is evaluated on its
 * own, with a stand-in for the script element and the page location, so a change to that line is
 * caught without running the whole widget.
 */
const source = readFileSync(new URL('../../public/widget.js', import.meta.url), 'utf8');
const MARK = 'var API = ';
const line = source.split('\n').find((l) => l.includes(MARK));
if (!line) throw new Error('public/widget.js no longer declares var API');
const expression = line.slice(line.indexOf(MARK) + MARK.length).replace(/;\s*$/, '');
const apiBase = new Function('ds', 'script', 'location', `return ${expression};`) as (
  ds: Record<string, string>,
  script: { src: string } | null,
  location: { href: string },
) => string;

const page = { href: 'https://site.com/some/page' };

describe('widget API base from the script URL', () => {
  it('keeps the sub-path the script is served from', () => {
    expect(apiBase({}, { src: 'https://site.com/assistant/widget.js' }, page)).toBe('https://site.com/assistant');
  });

  it('is the origin when the script sits at the root', () => {
    expect(apiBase({}, { src: 'https://api.example.org/widget.js' }, page)).toBe('https://api.example.org');
  });

  it('ignores a query string or fragment on the script URL', () => {
    expect(apiBase({}, { src: 'https://site.com/assistant/widget.js?v=3' }, page)).toBe('https://site.com/assistant');
    expect(apiBase({}, { src: 'https://site.com/assistant/widget.js#x' }, page)).toBe('https://site.com/assistant');
  });

  it('resolves a relative script URL against the page', () => {
    expect(apiBase({}, { src: '/assistant/widget.js' }, page)).toBe('https://site.com/assistant');
  });

  it('data-api still wins and loses its trailing slash', () => {
    expect(apiBase({ api: 'https://other.example/x/' }, { src: 'https://site.com/assistant/widget.js' }, page)).toBe(
      'https://other.example/x',
    );
  });

  it('is empty when there is no script element', () => {
    expect(apiBase({}, null, page)).toBe('');
  });
});
