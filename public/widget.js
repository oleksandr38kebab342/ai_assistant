/* AI assistant chat widget. Embed: <script src="https://<api-host>/widget.js" defer></script>
   Optional attributes: data-api, data-lang, data-title, data-greeting, data-position="left|right".
   data-lang sets the UI language; without it <html lang> is used, and without that the server's site
   language. The texts come from /api/ai/site (ui.widget). TEXT below is the English fallback, used
   when the API cannot be reached. */
(function () {
  'use strict';
  if (window.__aiAssistantWidget) return;
  window.__aiAssistantWidget = true;

  var script = document.currentScript || document.querySelector('script[src*="widget.js"]');
  var ds = (script && script.dataset) || {};
  var API = (ds.api || (script ? new URL(script.src, location.href).href.replace(/\/widget\.js(?:[?#].*)?$/, '') : '')).replace(/\/$/, '');
  // English texts, keys as widget.* in src/locale/en.json. The UI language's texts from the API are
  // merged over these (mergeTexts); the English stays when the API cannot be reached.
  var TEXT = {
    title: 'AI assistant',
    subtitle: "Answers from the site's materials",
    greeting: 'Hello! I answer questions using the materials on this site. How can I help?',
    placeholder: 'Type your question…',
    inputLabel: 'Your question',
    send: 'Send',
    stop: 'Stop the answer',
    newChat: 'New conversation',
    close: 'Close chat',
    open: 'Open chat with the AI assistant',
    typing: 'The assistant is typing',
    sources: 'Sources:',
    sourceFallback: 'Page',
    retry: 'Try again',
    note: "Answers are generated automatically from the site's materials",
    stopped: '*Answer stopped.*',
    failed: 'Could not get an answer. Check your connection and try again.',
    connectionLost: 'The connection was interrupted. Please try again.',
    navLabel: 'AI assistant'
  };
  var LANG = (ds.lang || document.documentElement.lang || '').trim();
  var serverTitle = '';
  var POSITION = ds.position === 'left' ? 'left' : 'right';
  var MAX_CHARS = 1000;
  var STORE_KEY = 'ai-assistant:' + location.host;

  // ---------- state (sessionStorage keeps the dialog across pages of the site) ----------
  var state = { open: false, conversationId: null, messages: [] };
  try {
    var saved = JSON.parse(sessionStorage.getItem(STORE_KEY) || 'null');
    if (saved && Array.isArray(saved.messages)) state = saved;
  } catch (e) { /* storage unavailable: start fresh */ }
  function persist() {
    try {
      var messages = state.messages
        .filter(function (m) { return !m.pending && !m.error; })
        .slice(-30)
        .map(function (m) { return { role: m.role, text: m.text, sources: m.sources }; });
      sessionStorage.setItem(STORE_KEY, JSON.stringify({ open: state.open, conversationId: state.conversationId, messages: messages }));
    } catch (e) { /* ignore */ }
  }

  // ---------- safe markdown ----------
  function escapeHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function safeUrl(url) {
    var u = url.replace(/&amp;/g, '&');
    if (/^(https?:\/\/|\/(?!\/)|mailto:|tel:)/i.test(u)) return escapeHtml(u);
    return null;
  }
  // Placeholder for extracted code spans. U+0000 cannot appear in an answer (it is stripped
  // below), so unlike a ' 0 ' marker it never collides with text such as '44 000 грн' or 'корпус 5'.
  var CODE_MARK = '\u0000';
  function inline(text) {
    var codes = [];
    var s = escapeHtml(text.replace(/\u0000/g, '')).replace(/`([^`]+)`/g, function (_, c) {
      codes.push(c);
      return CODE_MARK + (codes.length - 1) + CODE_MARK;
    });
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (m, label, url) {
      var href = safeUrl(url);
      return href ? '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + label + '</a>' : label;
    });
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?])/g, function (m, pre, url) {
      return pre + '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>';
    });
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
    return s.replace(/\u0000(\d+)\u0000/g, function (m, i) { return i in codes ? '<code>' + codes[+i] + '</code>' : m; });
  }
  function markdown(text) {
    var lines = text.replace(/\r/g, '').split('\n');
    var html = '', list = null, para = [];
    function flushPara() { if (para.length) { html += '<p>' + para.map(inline).join('<br>') + '</p>'; para = []; } }
    function closeList() { if (list) { html += '</' + list + '>'; list = null; } }
    lines.forEach(function (line) {
      var t = line.trim(), m;
      if (!t) { flushPara(); closeList(); return; }
      if ((m = /^#{1,6}\s+(.*)$/.exec(t))) { flushPara(); closeList(); html += '<p><strong>' + inline(m[1]) + '</strong></p>'; return; }
      if ((m = /^[-*•]\s+(.*)$/.exec(t)) || (m = /^\d+[.)]\s+(.*)$/.exec(t))) {
        flushPara();
        var type = /^\d/.test(t) ? 'ol' : 'ul';
        if (list !== type) { closeList(); html += '<' + type + '>'; list = type; }
        html += '<li>' + inline(m[1]) + '</li>';
        return;
      }
      closeList();
      para.push(t);
    });
    flushPara(); closeList();
    return html;
  }

  /**
   * Styles as a constructed stylesheet: it is not inline style, so a host page whose CSP has no
   * 'unsafe-inline' in style-src does not block it in current browsers. Older browsers without
   * constructable stylesheets get a <style> element, as before.
   */
  function applyStyles(shadow, css) {
    try {
      if ('adoptedStyleSheets' in shadow && typeof CSSStyleSheet === 'function' && 'replaceSync' in CSSStyleSheet.prototype) {
        var sheet = new CSSStyleSheet();
        sheet.replaceSync(css);
        shadow.adoptedStyleSheets = [sheet];
        return;
      }
    } catch (e) { /* fall back to a <style> element */ }
    var style = document.createElement('style');
    style.textContent = css;
    shadow.appendChild(style);
  }

  // ---------- DOM (Shadow DOM isolates styles from the host site) ----------
  var host = document.createElement('div');
  host.setAttribute('data-ai-assistant', '');
  document.body.appendChild(host);
  var root = host.attachShadow({ mode: 'open' });
  var CSS =
    ':host{all:initial}' +
    '*{box-sizing:border-box;font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}' +
    '.w{--accent:#1f5fae;--accent-ink:#fff;--bg:#fff;--panel:#f4f6f9;--ink:#1c2430;--muted:#5d6878;--line:#dfe4ea;--user:#1f5fae;--user-ink:#fff;--error:#b3261e;' +
    'position:fixed;z-index:2147483000;bottom:20px;' + POSITION + ':20px;color:var(--ink);font-size:15px;line-height:1.45}' +
    '@media (prefers-color-scheme:dark){.w{--accent:#6aa3ec;--accent-ink:#0b1622;--bg:#161b22;--panel:#0f1318;--ink:#e6e9ee;--muted:#9aa4b2;--line:#2c3440;--user:#2d5c96;--user-ink:#fff;--error:#ff8a80}}' +
    '.launch{width:58px;height:58px;border-radius:50%;border:0;background:var(--accent);color:var(--accent-ink);cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.25);display:grid;place-items:center;transition:transform .15s}' +
    '.launch:hover{transform:scale(1.06)}.launch:focus-visible,button:focus-visible,textarea:focus-visible,a:focus-visible{outline:3px solid #f5b700;outline-offset:2px}' +
    '.panel{position:absolute;bottom:72px;' + POSITION + ':0;width:380px;height:min(600px,calc(100vh - 110px));background:var(--bg);border:1px solid var(--line);border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.22);display:flex;flex-direction:column;overflow:hidden}' +
    '.panel[hidden]{display:none}' +
    '.head{display:flex;align-items:center;gap:8px;padding:12px 12px 12px 16px;background:var(--accent);color:var(--accent-ink)}' +
    '.head h2{margin:0;font-size:16px;font-weight:600;flex:1}.head small{display:block;font-size:12px;font-weight:400;opacity:.85}' +
    '.icon{background:transparent;border:0;color:inherit;cursor:pointer;width:34px;height:34px;border-radius:8px;display:grid;place-items:center}.icon:hover{background:rgba(255,255,255,.15)}' +
    '.log{flex:1;overflow-y:auto;padding:14px;background:var(--panel);display:flex;flex-direction:column;gap:10px;overscroll-behavior:contain}' +
    '.msg{max-width:88%;padding:9px 12px;border-radius:12px;word-wrap:break-word;overflow-wrap:anywhere}' +
    '.msg.assistant{align-self:flex-start;background:var(--bg);border:1px solid var(--line);border-bottom-left-radius:4px}' +
    '.msg.user{align-self:flex-end;background:var(--user);color:var(--user-ink);border-bottom-right-radius:4px;white-space:pre-wrap}' +
    '.msg.error{border-color:var(--error);color:var(--error)}' +
    '.msg p{margin:0 0 8px}.msg p:last-child{margin-bottom:0}.msg ul,.msg ol{margin:4px 0 8px;padding-left:20px}.msg a{color:var(--accent)}' +
    '.msg code{background:var(--panel);padding:1px 4px;border-radius:4px;font-family:ui-monospace,Consolas,monospace;font-size:13px}' +
    '.sources{margin-top:8px;padding-top:8px;border-top:1px solid var(--line);font-size:13px;color:var(--muted)}' +
    '.sources ul{margin:4px 0 0;padding-left:18px}.sources a{color:var(--accent)}' +
    '.retry{margin-top:8px;font-size:13px;background:transparent;border:1px solid var(--error);color:var(--error);border-radius:8px;padding:4px 10px;cursor:pointer}' +
    '.typing{display:inline-flex;gap:4px;padding:4px 0}.typing i{width:7px;height:7px;border-radius:50%;background:var(--muted);animation:b 1.2s infinite ease-in-out}' +
    '.typing i:nth-child(2){animation-delay:.15s}.typing i:nth-child(3){animation-delay:.3s}' +
    '@keyframes b{0%,80%,100%{opacity:.3;transform:translateY(0)}40%{opacity:1;transform:translateY(-3px)}}' +
    '@media (prefers-reduced-motion:reduce){.typing i{animation:none;opacity:.6}.launch{transition:none}}' +
    'form{display:flex;gap:8px;padding:10px;border-top:1px solid var(--line);background:var(--bg);align-items:flex-end}' +
    'textarea{flex:1;resize:none;border:1px solid var(--line);border-radius:10px;padding:9px 11px;font-size:15px;max-height:120px;min-height:40px;background:var(--bg);color:var(--ink)}' +
    '.send{min-width:44px;height:40px;border:0;border-radius:10px;background:var(--accent);color:var(--accent-ink);cursor:pointer;padding:0 12px;font-size:14px;font-weight:600}' +
    '.send:disabled{opacity:.5;cursor:default}.note{font-size:11px;color:var(--muted);text-align:center;padding:0 10px 8px;background:var(--bg)}' +
    '@media (max-width:520px){.w{bottom:14px;' + POSITION + ':14px}.panel{position:fixed;inset:0;width:auto;height:auto;border-radius:0;border:0;padding-bottom:env(safe-area-inset-bottom)}}' +
    '';
  applyStyles(root, CSS);
  root.innerHTML +=
    '<div class="w">' +
    '<div class="panel" role="dialog" aria-modal="false" aria-labelledby="ai-title" hidden>' +
    '<div class="head"><h2 id="ai-title"></h2>' +
    '<button class="icon reset" type="button" aria-label="' + escapeHtml(TEXT.newChat) + '" title="' + escapeHtml(TEXT.newChat) + '"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg></button>' +
    '<button class="icon close" type="button" aria-label="' + escapeHtml(TEXT.close) + '"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button></div>' +
    '<div class="log" aria-live="polite"></div>' +
    '<form><textarea rows="1" maxlength="' + MAX_CHARS + '" placeholder="' + escapeHtml(TEXT.placeholder) + '" aria-label="' + escapeHtml(TEXT.inputLabel) + '"></textarea>' +
    '<button class="send" type="submit" aria-label="' + escapeHtml(TEXT.send) + '">➤</button></form>' +
    '<div class="note">' + escapeHtml(TEXT.note) + '</div>' +
    '</div>' +
    '<button class="launch" type="button" aria-label="' + escapeHtml(TEXT.open) + '" aria-expanded="false"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></button>' +
    '</div>';

  var $ = function (sel) { return root.querySelector(sel); };
  var panel = $('.panel'), log = $('.log'), form = $('form'), input = $('textarea'), send = $('.send'), launch = $('.launch');
  var titleEl = $('#ai-title'), resetBtn = $('.reset'), closeBtn = $('.close'), note = $('.note');

  // Site pack drives the widget: title, accent, limits and the UI texts come from /api/ai/site, not from
  // this file. ?lang= carries data-lang (or <html lang>); without it the server answers in the site language.
  fetch(API + '/api/ai/site' + (LANG ? '?lang=' + encodeURIComponent(LANG) : ''), { headers: { accept: 'application/json' } })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (s) {
      if (!s) return;
      if (s.ui) mergeTexts(s.ui.widget);
      serverTitle = (s.branding && s.branding.title) || s.name || '';
      if (s.limits && s.limits.maxMessageChars) { MAX_CHARS = s.limits.maxMessageChars; }
      if (s.branding && /^#[0-9a-f]{6}$/i.test(s.branding.color || '')) {
        var wrap = root.querySelector('.w');
        if (wrap) wrap.style.setProperty('--accent', s.branding.color);
      }
      applyTexts();
    })
    .catch(function () { /* branding and texts are optional */ });

  var controller = null;

  // ---------- texts ----------
  function mergeTexts(src) {
    if (!src || typeof src !== 'object') return;
    Object.keys(TEXT).forEach(function (k) { if (typeof src[k] === 'string' && src[k]) TEXT[k] = src[k]; });
  }
  // data-greeting and data-title override the texts; the server title (branding, else site name) comes next.
  function greeting() { return ds.greeting || TEXT.greeting; }
  // Re-applies every label on the DOM that is already built, after the texts have changed.
  function applyTexts() {
    titleEl.innerHTML = escapeHtml(ds.title || serverTitle || TEXT.title) + '<small>' + escapeHtml(TEXT.subtitle) + '</small>';
    resetBtn.setAttribute('aria-label', TEXT.newChat);
    resetBtn.setAttribute('title', TEXT.newChat);
    closeBtn.setAttribute('aria-label', TEXT.close);
    launch.setAttribute('aria-label', state.open ? TEXT.close : TEXT.open);
    send.setAttribute('aria-label', controller ? TEXT.stop : TEXT.send);
    input.setAttribute('placeholder', TEXT.placeholder);
    input.setAttribute('aria-label', TEXT.inputLabel);
    note.textContent = TEXT.note;
    if (!state.messages.length) render();
  }

  // ---------- rendering ----------
  function nearBottom() { return log.scrollHeight - log.scrollTop - log.clientHeight < 80; }
  function scrollDown(force) { if (force || nearBottom()) log.scrollTop = log.scrollHeight; }

  function renderMessage(m) {
    var el = document.createElement('div');
    el.className = 'msg ' + m.role + (m.error ? ' error' : '');
    if (m.role === 'user') {
      el.textContent = m.text;
    } else if (m.pending && !m.text) {
      el.innerHTML = '<span class="typing" aria-label="' + escapeHtml(TEXT.typing) + '"><i></i><i></i><i></i></span>';
    } else {
      el.innerHTML = markdown(m.text);
      if (m.sources && m.sources.length) {
        var box = document.createElement('div');
        box.className = 'sources';
        box.innerHTML = escapeHtml(TEXT.sources) + '<ul>' + m.sources.map(function (s) {
          var href = safeUrl(s.url || '');
          var title = escapeHtml(s.title || s.url || TEXT.sourceFallback);
          var external = /^https?:/i.test(s.url || '') && (s.url || '').indexOf(location.origin) !== 0;
          return '<li>' + (href ? '<a href="' + href + '"' + (external ? ' target="_blank" rel="noopener noreferrer"' : '') + '>' + title + '</a>' : title) + '</li>';
        }).join('') + '</ul>';
        el.appendChild(box);
      }
      if (m.error && m.retry) {
        var btn = document.createElement('button');
        btn.className = 'retry';
        btn.type = 'button';
        btn.textContent = TEXT.retry;
        btn.addEventListener('click', function () { ask(m.retry, true); });
        el.appendChild(btn);
      }
    }
    return el;
  }

  function render() {
    log.innerHTML = '';
    if (!state.messages.length) log.appendChild(renderMessage({ role: 'assistant', text: greeting() }));
    state.messages.forEach(function (m) { m.el = renderMessage(m); log.appendChild(m.el); });
    scrollDown(true);
  }

  var frame = 0;
  function update(m) {
    if (frame) return;
    frame = requestAnimationFrame(function () {
      frame = 0;
      var stick = nearBottom();
      var el = renderMessage(m);
      if (m.el && m.el.parentNode) m.el.parentNode.replaceChild(el, m.el);
      m.el = el;
      if (stick) scrollDown(true);
    });
  }

  function setBusy(busy) {
    send.textContent = busy ? '■' : '➤';
    send.setAttribute('aria-label', busy ? TEXT.stop : TEXT.send);
    input.disabled = busy;
  }

  function toggle(open) {
    state.open = open;
    panel.hidden = !open;
    launch.setAttribute('aria-expanded', String(open));
    launch.setAttribute('aria-label', open ? TEXT.close : TEXT.open);
    persist();
    if (open) { render(); setTimeout(function () { input.focus(); }, 30); }
  }

  // ---------- networking: POST + Server-Sent Events over fetch ----------
  function parseEvents(buffer, onEvent) {
    var parts = buffer.split('\n\n');
    var rest = parts.pop();
    parts.forEach(function (block) {
      var event = 'message', data = '';
      block.split('\n').forEach(function (line) {
        if (line.indexOf('event:') === 0) event = line.slice(6).trim();
        else if (line.indexOf('data:') === 0) data += line.slice(5).trim();
      });
      if (data) { try { onEvent(event, JSON.parse(data)); } catch (e) { /* malformed event */ } }
    });
    return rest;
  }

  function fail(m, message, question) {
    m.pending = false;
    m.error = true;
    m.text = message || TEXT.failed;
    m.retry = question;
    update(m);
  }

  function ask(question, isRetry) {
    if (isRetry) state.messages = state.messages.filter(function (m) { return !m.error; });
    if (!isRetry) state.messages.push({ role: 'user', text: question });
    var answer = { role: 'assistant', text: '', pending: true };
    state.messages.push(answer);
    render();
    setBusy(true);

    controller = new AbortController();
    var buffer = '';
    var finished = false;
    fetch(API + '/api/ai/chat/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(state.conversationId ? { message: question, conversation_id: state.conversationId } : { message: question }),
      signal: controller.signal
    }).then(function (res) {
      if (!res.ok) {
        return res.json().catch(function () { return {}; }).then(function (body) { fail(answer, body.message, question); finished = true; });
      }
      var reader = res.body.getReader();
      var decoder = new TextDecoder();
      function pump() {
        return reader.read().then(function (chunk) {
          if (chunk.done) return;
          buffer = parseEvents(buffer + decoder.decode(chunk.value, { stream: true }), function (event, data) {
            if (event === 'start') { state.conversationId = data.conversation_id; }
            else if (event === 'token') { answer.text += data.text; update(answer); }
            else if (event === 'done') {
              finished = true;
              answer.pending = false;
              answer.text = data.answer;
              answer.sources = data.sources;
              state.conversationId = data.conversation_id;
              update(answer);
              persist();
            } else if (event === 'error') { finished = true; fail(answer, data.message, question); }
          });
          return pump();
        });
      }
      return pump();
    }).catch(function (e) {
      if (e && e.name === 'AbortError') {
        finished = true;
        answer.pending = false;
        if (!answer.text) answer.text = TEXT.stopped;
        update(answer);
        persist();
      } else { finished = true; fail(answer, null, question); }
    }).then(function () {
      if (!finished) fail(answer, TEXT.connectionLost, question);
      controller = null;
      setBusy(false);
      input.focus();
    });
  }

  // ---------- events ----------
  launch.addEventListener('click', function () { toggle(!state.open); });
  $('.close').addEventListener('click', function () { toggle(false); launch.focus(); });
  $('.reset').addEventListener('click', function () {
    if (controller) controller.abort();
    state.messages = [];
    state.conversationId = null;
    persist();
    render();
    input.focus();
  });
  root.addEventListener('keydown', function (e) { if (e.key === 'Escape' && state.open) { toggle(false); launch.focus(); } });
  input.addEventListener('input', function () {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 120) + 'px';
  });
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit')); }
  });
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (controller) { controller.abort(); return; }
    var question = input.value.trim().slice(0, MAX_CHARS);
    if (!question) return;
    input.value = '';
    input.style.height = 'auto';
    ask(question, false);
  });

  applyTexts();
  if (state.open) toggle(true);
})();
