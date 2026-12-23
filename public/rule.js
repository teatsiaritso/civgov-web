// The editor for a nation's own rules. The rule is kept here and saved in one go; "Finish" lets the plugin check it and
// fix its text. Nothing on this page starts a rule.
(() => {
  const root = document.querySelector('#rule');
  if (!root) return;
  const D = JSON.parse(document.querySelector('#rule-data').textContent), W = ruleWords;
  let { doc, rev } = D, dirty = false, saving = false;
  function el(tag, props = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) if (k.startsWith('aria-') || k.startsWith('data-')) e.setAttribute(k, v); else if (v !== undefined) e[k] = v;
    e.append(...kids.flat().filter(k => k || k === 0));
    return e;
  }
  const field = (text, control, cls = '') => el('label', { className: cls }, el('span', {}, text), control);
  /** A select. `values` are [value, text] or { group, items }. `again` redraws the page, as other fields depend on it. */
  const pick = (o, k, values, again, usual) => {
    const opt = ([v, t]) => new Option(t, v), s = el('select', { onchange: () => { o[k] = s.value; touch(); if (again) { if (again !== true) again(); render(); } } }, values.map(v => v.group ? el('optgroup', { label: v.group }, v.items.map(opt)) : opt(v)));
    s.value = o[k] ?? usual ?? '';
    if (s.selectedIndex < 0) { s.prepend(new Option('Choose', '')); s.selectedIndex = 0; }
    return s;
  };
  const text = (o, k, attrs = {}, again) => el('input', { value: o[k] ?? '', ...attrs, oninput: e => { o[k] = e.target.value; touch(); }, onchange: again ? () => render() : undefined });
  const days = (o, k, ph) => text(o, k, { type: 'number', min: 0, max: 9999, placeholder: ph });
  const button = (t, act, cls = 'plain') => el('button', { type: 'button', className: cls, onclick: act }, t);
  const remove = (list, i) => { const b = button('Remove', () => { list.splice(i, 1); touch(); render(); }, 'quiet'); b.setAttribute('aria-label', 'Remove this line'); return b; };
  const card = (title, hint, ...kids) => el('section', { className: 'card' }, el('h2', {}, title), hint && el('p', { className: 'hint' }, hint), ...kids);

  // ---------------------------------------------------------------- the form
  const TYPES = [['yesno', 'Yes or no'], ['choice', 'One of several answers'], ['number', 'A number'], ['text', 'Their own words']];
  const questions = () => card('The form', 'What people answer when they ask. The game can check every answer except their own words, which an official reads.',
    doc.form.map((q, i) => el('div', { className: 'ruleline' }, el('b', { className: 'no' }, String(i + 1)), field('Question', text(q, 'q', { maxLength: 200, placeholder: 'Will you follow our laws?' }, true), 'grow'), field('Answered with', pick(q, 'type', TYPES, () => { if (q.type === 'choice') q.options ||= []; else delete q.options; })),
      q.type === 'choice' && field('Answers, with commas between them', el('input', { value: (q.options || []).join(', '), placeholder: 'Trade, Tourism, Family', oninput: e => { q.options = e.target.value.split(',').map(x => x.trim()).filter(Boolean); touch(); }, onchange: () => render() }), 'grow'),
      button('Remove', () => { doc.form.splice(i, 1); shift(i); touch(); render(); }, 'quiet'))),
    button('Add a question', () => { doc.form.push({ q: '', type: 'yesno' }); touch(); render(); }));
  /** After a question goes, conditions about later ones follow them, and conditions about it go too. */
  function shift(gone) {
    const fix = g => { g.when = (g.when || []).filter(c => { if (c.when) { fix(c); return true; } const m = (c.v || '').match(/^answer\.(\d+)$/); if (!m) return true; if (Number(m[1]) > gone) c.v = 'answer.' + (m[1] - 1); return Number(m[1]) !== gone; }); };
    fix(doc);
  }

  // ---------------------------------------------------------------- the conditions
  const forms = () => { const all = { ...D.others }; if (doc.start === 'request' && doc.name) all[W.slug(doc.name)] = doc; return Object.entries(all).filter(([, b]) => b.start === 'request'); };
  /** What a condition can look at. The value holds everything the choice decides. */
  function subjects() {
    const answers = doc.form.map((q, i) => ['answer.' + i, `${i + 1}. ${q.q || 'Question ' + (i + 1)}`]).filter((_, i) => doc.form[i].type !== 'text');
    return [doc.start === 'request' && answers.length && { group: 'This form', items: answers },
      { group: 'Statistics', items: D.stats.filter(s => !/_30$/.test(s[0])).map(s => [s[0], s[1]]) },
      { group: 'Earlier forms', items: forms().map(([k, b]) => ['from|form:' + k, b === doc ? 'Their earlier requests under this rule' : `Their requests under “${b.name}”`]).concat(forms().filter(([, b]) => b !== doc).map(([k, b]) => ['accepted.' + k, `Was ever accepted under “${b.name}”`])) },
      { group: 'Earlier records', items: Object.entries(D.records).filter(([k]) => k !== 'form').map(([k, s]) => ['from|' + k, { permit: 'Their permits', licence: 'Their licences', fine: 'Their fines', tax: 'Their tax bills', case: 'Their criminal cases', office: 'Offices they held', note: 'Notes officials made' }[k] || W.cap(s.label)]) },
      { group: 'Offices', items: D.offices.map(r => ['office.' + r.name.toLowerCase(), 'Holds: ' + W.nice(r.name)]) }].filter(g => g && g.items.length);
  }
  const usual = s => !s ? '' : { yesno: 'yes', flag: 'yes', level: 'resident', choice: s.options?.[0] || '' }[s.type] ?? '';
  /** After the subject changes, whatever does not fit it any more gets its usual value. */
  function settle(c) {
    const s = W.subject(c, doc, D), exact = s && !['number', 'level'].includes(s.type);
    if (!s || c.kind !== s.type) { c.op = s?.type === 'number' || s?.type === 'level' ? '>=' : '='; c.x = usual(s); }
    if (exact && !['=', '!='].includes(c.op)) c.op = '=';
    if (s) c.kind = s.type;
  }
  function line(c, list, i) {
    const now = { s: c.v === 'from' ? 'from|' + c.src : c.v || '' };
    const what = pick(now, 's', subjects(), () => {
      for (const k of Object.keys(c)) delete c[k];
      if (now.s.startsWith('from|')) Object.assign(c, { v: 'from', src: now.s.slice(5), pick: 'latest', state: '', within: '', f: 'state' }); else c.v = now.s;
      settle(c);
    });
    const parts = [field('Looks at', what, 'grow')];
    if (c.v === 'from') {
      const form = c.src.startsWith('form:'), s = D.records[form ? 'form' : c.src], other = form && forms().find(([k]) => k === c.src.slice(5))?.[1];
      parts.push(field('Which', pick(c, 'pick', Object.entries(W.PICKS), () => settle(c))), field('Only those that were', pick(c, 'state', [['', 'Anything'], ...Object.entries(s.states)])), field('From the last days', days(c, 'within', 'ever'), 'short'));
      if (c.pick !== 'count') parts.push(field('Compare', pick(c, 'f', [['state', 'The outcome'], ...Object.entries(s.fields).map(([k, f]) => [k, f[0]]), ...(other?.form || []).filter(q => q.type !== 'text' && q.q).map(q => ['q:' + W.slug(q.q), `Answer to “${q.q}”`])], () => settle(c))), field('If there is none', pick(c, 'none', [['', 'Not met'], ['yes', 'Counts as met']])));
    }
    if (W.TIMED.includes(c.v)) {
      const m = String(c.over || '').match(/^(last|first):(\d*)$/), o = { k: m ? m[1] : c.over || '', n: m ? m[2] : '' };
      const put = () => { c.over = ['last', 'first'].includes(o.k) ? `${o.k}:${o.n || 7}` : o.k; };
      parts.push(field('Counted', pick(o, 'k', [['', 'Ever'], ['last', 'In the last … days'], ['first', 'In their first … days here'], ['permit', 'Since the present permit'], ['citizen', 'Since becoming a citizen']], put)));
      if (m) parts.push(field('Days', el('input', { type: 'number', min: 1, max: 9999, value: o.n, oninput: e => { o.n = e.target.value; put(); touch(); } }), 'short'));
    }
    const s = W.subject(c, doc, D);
    if (s) {
      const number = s.type === 'number', order = number || s.type === 'level';
      parts.push(field('Has to be', pick(c, 'op', order ? [['>=', 'At least'], ['<=', 'At most'], ['=', 'Exactly'], ['!=', 'Not']] : [['=', 'Is'], ['!=', 'Is not']]), 'short'));
      const x = { yesno: [['yes', 'Yes'], ['no', 'No']], flag: [['yes', 'Yes'], ['no', 'No']], level: Object.entries(W.LEVELS).map(([k, l]) => [k, W.cap(l)]), choice: (s.options || []).map(o => [o, o]), state: Object.entries(s.states || {}) }[s.type];
      parts.push(field(number ? 'Number or sum' : 'Value', x ? pick(c, 'x', x) : text(c, 'x', number ? { placeholder: '10', maxLength: 120, title: 'A number, or a sum of statistics such as days_citizen / 2' } : { maxLength: 60 }), number ? 'short' : ''));
    }
    return el('div', { className: 'ruleline' }, parts, remove(list, i));
  }
  const match = g => pick(g, 'match', [['all', 'All of these are true'], ['any', 'At least one of these is true']], false, 'all');
  const conditions = () => card('Conditions', doc.start === 'watch' ? 'It happens to whoever meets these.' : 'Who can get it. Without conditions, anyone can ask.', match(doc),
    doc.when.map((c, i) => c.when ? el('div', { className: 'rulegroup' }, el('div', { className: 'row' }, match(c), remove(doc.when, i)), c.when.map((x, j) => line(x, c.when, j)), button('Add a condition here', () => { c.when.push({}); touch(); render(); })) : line(c, doc.when, i)),
    el('div', { className: 'row' }, button('Add a condition', () => { doc.when.push({}); touch(); render(); }), button('Add a group', () => { doc.when.push({ match: 'any', when: [{}] }); touch(); render(); })));

  // ---------------------------------------------------------------- what happens, and who decides
  function outcome(r, i) {
    const free = D.offices.filter(o => !o.powers), money = `Amount, ${D.currency}`;
    return el('div', { className: 'ruleline' }, field('What happens', pick(r, 'do', Object.entries(W.DOES).filter(([k]) => doc.start !== 'watch' || ['notify', 'tell', 'record'].includes(k)), true)),
      r.do === 'status' && [field('Permit', pick(r, 'level', [['visitor', 'Visitor'], ['work', 'Work'], ['resident', 'Residence']])), field('Days', days(r, 'days', 'usual'), 'short'), field(`Fee, ${D.currency}`, text(r, 'fee', { placeholder: 'free', maxLength: 120 }), 'short')],
      r.do === 'office' && (free.length ? field('Title', pick(r, 'role', free.map(o => [o.name, W.nice(o.name)]))) : el('p', { className: 'hint' }, 'Every office here has powers or is elected, so a rule cannot give any. Create an office without powers first.')),
      r.do === 'fee' && field(money, text(r, 'amount', { placeholder: '5, or a sum such as answer_2 * 3', maxLength: 120 }), 'grow'), ['notify', 'tell'].includes(r.do) && field('Text', text(r, 'text', { maxLength: 300 }), 'grow'), remove(doc.result, i));
  }
  const results = () => card('What happens', doc.start === 'watch' ? 'A rule that checks by itself only sends notices and keeps a record. It never charges anyone or takes anything away.' : 'When the request is accepted.', doc.result.map(outcome), button('Add another', () => { doc.result.push({ do: 'notify' }); touch(); render(); }));
  const deciding = () => card('Who decides', '', el('div', { className: 'fields' }, field('Decision', pick(doc, 'decide', [['official', 'An official decides'], ['auto', 'Nobody: the conditions are enough']], true)),
    doc.decide !== 'auto' && [field('Which official', pick(doc, 'by', [['', 'Anyone in the department'], ...D.offices.map(o => [o.name, W.nice(o.name)])])), field('Within days', days(doc, 'within', 'no limit'), 'short'), field('If nobody decides in time', pick(doc, 'missed', [['wait', 'Remind them'], ['approve', 'It is granted'], ['refuse', 'It is refused']])), field('Days to appeal to a judge', days(doc, 'appeal', 'no appeal'), 'short'), field('Days before asking again', days(doc, 'again', 'at once'), 'short')]));

  // ---------------------------------------------------------------- the page
  const preview = document.querySelector('#rule-words'), status = el('span', { className: 'muted small', role: 'status' }), verdict = el('div');
  const say = (t, bad) => { status.textContent = t; status.className = bad ? 'err small' : 'muted small'; };
  const list = xs => el('ul', { className: 'steps' }, xs.map(c => c.list ? el('li', {}, c.any ? 'one of these:' : 'all of these:', el('ul', {}, c.list.map(x => el('li', {}, x.text)))) : el('li', {}, c.text)));
  function words() {
    const conds = W.conditions(doc, doc, D);
    preview.replaceChildren(el('p', {}, el('span', { className: 'pill' }, W.label(doc))), ...(doc.start === 'record' ? [el('p', { className: 'small' }, 'The game does nothing about this rule. Officials can write down who follows or breaks it, and courts can read that.')]
      : [el('p', {}, el('b', {}, doc.start === 'watch' ? 'If ' : 'Who can get it')), conds.length ? el('div', {}, conds.length > 1 && el('p', { className: 'muted small' }, doc.match === 'any' ? 'At least one of these:' : 'All of these:'), list(conds)) : el('p', {}, 'Anyone who asks.'), el('p', {}, el('b', {}, 'What happens')), list(doc.result.map(r => ({ text: W.result(r, D) }))), ...W.decision(doc).map(t => el('p', { className: 'small' }, t))]));
  }
  function touch() { dirty = true; verdict.replaceChildren(); say('Not saved yet.'); words(); }
  function render() {
    root.replaceChildren(...[card('The rule', '', el('div', { className: 'fields' }, field('Name', text(doc, 'name', { maxLength: 48, placeholder: 'Residency' })), field('Belongs to', pick(doc, 'area', D.areas.map(a => [a, W.cap(W.nice(a))]))), field('How it works', pick(doc, 'start', Object.entries(W.STARTS), () => { if (doc.start === 'watch') doc.result = doc.result.filter(r => ['notify', 'tell', 'record'].includes(r.do)); if (!doc.result.length) doc.result.push({ do: doc.start === 'request' ? 'status' : 'notify' }); }))),
      field(doc.start === 'record' ? 'What the rule says' : 'Explanation for the people it is for', el('textarea', { rows: doc.start === 'record' ? 6 : 3, maxLength: 2000, value: doc.about || '', oninput: e => { doc.about = e.target.value; touch(); } }), 'full')),
      doc.start === 'request' && questions(), doc.start !== 'record' && conditions(), doc.start !== 'record' && results(), doc.start === 'request' && deciding(),
      doc.start === 'watch' && card('How often', '', el('div', { className: 'fields' }, field('Days before it happens to the same person again', days(doc, 'again', '7'))))].filter(Boolean));
    words();
  }
  /** What is sent: only what the way the rule works uses, so nothing hidden can surprise a reader. */
  function clean() {
    const d = structuredClone(doc), strip = g => (g.when || []).forEach(c => { delete c.kind; if (c.when) strip(c); });
    strip(d);
    if (d.start !== 'request') for (const k of ['form', 'decide', 'by', 'within', 'missed', 'appeal']) delete d[k];
    if (d.start === 'record') for (const k of ['when', 'match', 'result', 'again']) delete d[k];
    return d;
  }
  async function send(path, data) { const res = await fetch(`/rule/${D.id}/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CivGov': '1' }, body: JSON.stringify(data) }); return res.json(); }
  async function store() {
    if (saving) return false;
    saving = true; dirty = false; say('Saving…');
    let r;
    try { r = await send('save', { rev, doc: clean() }); } catch { r = { ok: false, text: 'The website could not be reached. Your changes are still here: try again.' }; }
    saving = false;
    if (!r.ok) { dirty = true; say(r.text, true); return false; }
    rev = r.rev;
    if (!dirty) say(`Saved at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`);
    return true;
  }
  const save = button('Save', store), finish = button('Finish the rule', async () => {
    finish.disabled = true;
    try {
      if (!await store()) return;
      say('Checking…');
      const r = await send('ready', {});
      if (r.ok) { dirty = false; location.href = r.go; return; }
      say('Saved, but not finished.');
      verdict.replaceChildren(el('p', { className: 'err' }, el('b', {}, 'Fix this first')), el('ul', { className: 'notes' }, r.detail.map(t => el('li', {}, t))));
    } catch { say('The website could not be reached. Try again.', true); } finally { finish.disabled = false; }
  }, '');
  addEventListener('beforeunload', e => { if (dirty) e.preventDefault(); });
  document.addEventListener('keydown', e => { if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); store(); } });
  doc.form ||= []; doc.when ||= []; doc.result ||= [{ do: 'status', level: 'visitor' }]; doc.decide ||= 'official'; doc.match ||= 'all'; doc.missed ||= 'wait';
  const mark = g => g.when.forEach(c => { if (c.when) mark(c); else c.kind = W.subject(c, doc, D)?.type; });
  mark(doc);
  document.querySelector('#rule-save').replaceChildren(el('div', { className: 'row' }, save, finish), el('p', {}, status), verdict, el('p', { className: 'hint' }, 'A finished rule can no longer be changed, so what is voted on stays what everyone read. It starts when a law or its department starts it.'));
  say('All changes saved.');
  render();
})();
