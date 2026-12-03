// Static checks of public/widget.js: escaping, markdown subset, mobile breakpoint, link safety.
// Reads the file only, so it needs nothing running. Run with: npm run qa:widget
import { readFileSync } from 'node:fs';

let pass = 0;
let fail = 0;
const t = (name, ok, detail) => {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `   ${detail}` : ''}`);
};

const source = readFileSync('public/widget.js', 'utf8');
const start = source.indexOf('  function escapeHtml(s) {');
const end = source.indexOf('  // ---------- DOM');
const { markdown, safeUrl } = new Function(`${source.slice(start, end)}\nreturn { markdown: markdown, safeUrl: safeUrl };`)();

console.log('--- answers a visitor actually gets ---');
for (const [label, input, mustContain] of [
  ['price', 'Вартість навчання 44 000 грн на рік.', '44 000 грн'],
  ['phone', 'Телефон: +38 (0372) 54-71-73.', '54-71-73'],
  ['year', 'Інститут створено у вересні 2013 року.', '2013 року'],
  ['room', 'Корпус 5, аудиторія 12, поверх 2.', 'аудиторія 12'],
  ['list', '- денна форма\n- заочна форма', '<li>денна форма</li>'],
  ['heading', '## Вартість навчання', '<strong>Вартість навчання</strong>'],
  ['bold', 'Вартість **44 000** грн', '<strong>44 000</strong>'],
]) {
  const html = markdown(input);
  t(`renders ${label}`, html.includes(mustContain) && !html.includes('undefined'), html.slice(0, 64));
}

console.log('\n--- escaping ---');
t('escapes HTML in plain text', markdown('Тег <b>жирний</b> і <script>alert(1)</script>').includes('&lt;script&gt;'));
t('does not emit a live script tag', !markdown('<script>alert(1)</script>').includes('<script>'));
t('escapes inside code spans', markdown('Команда `<script>x</script>`').includes('&lt;script&gt;'));
t('renders a real code span', markdown('Виконайте `npm run knowledge:index`').includes('<code>npm run knowledge:index</code>'));
t('strips NUL so a placeholder cannot be forged', !markdown('текст \u00000\u0000 далі').includes('<code>'));

console.log('\n--- link safety ---');
for (const url of ['https://chnu.edu.ua/a', 'http://x.ua/b', '/kontakty/', 'mailto:a@b.ua', 'tel:+380372547173']) {
  t(`allows ${url}`, safeUrl(url) !== null);
}
for (const url of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>', '//evil.example.com', 'vbscript:x', 'file:///etc/passwd']) {
  t(`blocks ${url}`, safeUrl(url) === null);
}
t('markdown link with a javascript target keeps only the label',
  !markdown('[тиць](javascript:alert(1))').includes('javascript:'), markdown('[тиць](javascript:alert(1))'));

console.log('\n--- widget contract ---');
t('guards against double injection', source.includes('__aiAssistantWidget'));
t('isolates styles in a shadow root', source.includes('attachShadow'));
t('marks the log as a live region', source.includes('aria-live'));
t('supports Escape to close', source.includes("e.key === 'Escape'"));
t('honours reduced motion', source.includes('prefers-reduced-motion'));
t('has a mobile breakpoint', source.includes('@media (max-width:520px)'));
t('sends conversation_id on follow-ups', source.includes('conversation_id: state.conversationId'));
t('caps the message length like the API', /MAX_CHARS\s*=\s*1000/.test(source));
t('opens external links safely', source.includes("rel=\"noopener noreferrer\""));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
