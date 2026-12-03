import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AlertLimitError, AlertFileError, AlertStore, MAX_DESTINATIONS, publicDestination } from '../../src/alerts/store.js';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
const NEW_TOKEN = '987654321:ZZHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

const input = (name: string) => ({ name, token: TOKEN, chatId: '42', kinds: ['question_new' as const] });

describe('AlertStore', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'alerts-store-'));
    file = join(dir, 'auth', 'alerts.json');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('starts empty when the file is missing, and writes it on the first add', () => {
    const store = new AlertStore(file);
    expect(store.list()).toEqual([]);
    store.add(input('Олександр'));
    const onDisk = JSON.parse(readFileSync(file, 'utf8')) as { destinations: { name: string; token: string }[] };
    expect(onDisk.destinations).toHaveLength(1);
    expect(onDisk.destinations[0]).toMatchObject({ name: 'Олександр', token: TOKEN });
  });

  it('gives every destination a random 16-character hex id, enabled by default', () => {
    const store = new AlertStore(file);
    const a = store.add(input('A'));
    const b = store.add(input('B'));
    expect(a.id).toMatch(/^[0-9a-f]{16}$/);
    expect(b.id).not.toBe(a.id);
    expect(a.enabled).toBe(true);
  });

  it('reads the destinations back when a new store opens the same file', () => {
    const added = new AlertStore(file).add(input('Чат команди'));
    const reopened = new AlertStore(file);
    expect(reopened.get(added.id)).toMatchObject({ name: 'Чат команди', token: TOKEN, chatId: '42' });
  });

  it('keeps the stored token when an update leaves the token empty or omits it', () => {
    const store = new AlertStore(file);
    const added = store.add(input('A'));
    store.update(added.id, { token: '' });
    store.update(added.id, { name: 'Перейменовано' });
    const reopened = new AlertStore(file);
    expect(reopened.get(added.id)).toMatchObject({ name: 'Перейменовано', token: TOKEN });
  });

  it('replaces the token when the update gives a new one', () => {
    const store = new AlertStore(file);
    const added = store.add(input('A'));
    store.update(added.id, { token: NEW_TOKEN });
    expect(new AlertStore(file).get(added.id)?.token).toBe(NEW_TOKEN);
  });

  it('keeps at most 10 destinations and refuses the eleventh', () => {
    const store = new AlertStore(file);
    for (let i = 0; i < MAX_DESTINATIONS; i++) store.add(input(`d${i}`));
    expect(store.list()).toHaveLength(MAX_DESTINATIONS);
    expect(() => store.add(input('eleventh'))).toThrow(AlertLimitError);
    expect(store.list()).toHaveLength(MAX_DESTINATIONS);
    expect(JSON.parse(readFileSync(file, 'utf8')).destinations).toHaveLength(MAX_DESTINATIONS);
  });

  it('removes a destination, and reports an unknown id', () => {
    const store = new AlertStore(file);
    const added = store.add(input('A'));
    expect(store.remove(added.id)).toBe(true);
    expect(store.get(added.id)).toBeUndefined();
    expect(store.remove(added.id)).toBe(false);
    expect(store.update(added.id, { name: 'x' })).toBeUndefined();
  });

  it('keeps the kinds in the canonical order and without duplicates', () => {
    const store = new AlertStore(file);
    const added = store.add({ name: 'A', token: TOKEN, chatId: '42', kinds: ['question_new', 'llm_all_failed', 'question_new'] });
    expect(added.kinds).toEqual(['llm_all_failed', 'question_new']);
  });

  it('returns copies: a caller that changes a listed destination cannot change the store', () => {
    const store = new AlertStore(file);
    const added = store.add(input('A'));
    store.list()[0]!.kinds.push('llm_all_failed');
    store.get(added.id)!.name = 'changed';
    expect(store.get(added.id)).toMatchObject({ name: 'A', kinds: ['question_new'] });
  });

  it('starts empty on a broken file, refuses every write and never overwrites it, so no token is lost', () => {
    const store = new AlertStore(file);
    store.add(input('A'));
    const id = store.list()[0]!.id;
    writeFileSync(file, '{"destinations": [ broken', 'utf8');
    const broken = new AlertStore(file);
    expect(broken.loadError).toMatch(/cannot be read/);
    expect(broken.list()).toEqual([]);
    expect(() => broken.add(input('B'))).toThrow(AlertFileError);
    expect(() => broken.update(id, { name: 'x' })).not.toThrow();
    expect(readFileSync(file, 'utf8')).toBe('{"destinations": [ broken');
  });

  it('reports a file of the wrong shape without showing its content', () => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ destinations: [{ id: 'x', token: TOKEN }] }), 'utf8');
    const store = new AlertStore(file);
    expect(store.loadError).toMatch(/invalid format/);
    expect(store.loadError).not.toContain(TOKEN);
    expect(() => store.add(input('B'))).toThrow(AlertFileError);
  });

  it('writes the file with mode 0600 where the platform keeps the mode', () => {
    new AlertStore(file).add(input('A'));
    if (process.platform === 'win32') return;
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('publicDestination carries only the masked token', () => {
    const store = new AlertStore(file);
    const added = store.add(input('A'));
    const pub = publicDestination(store.get(added.id)!);
    expect(pub).toEqual({ id: added.id, name: 'A', chatId: '42', enabled: true, kinds: ['question_new'], tokenMasked: '…' + TOKEN.slice(-4) });
    expect(JSON.stringify(pub)).not.toContain(TOKEN);
  });
});

