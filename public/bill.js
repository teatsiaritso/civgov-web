// The bill editor: one page of text that arranges itself into sections, penalties and changes while it is written.
// Grey text shows what goes where, and Tab accepts it. Everything saves itself; the plugin answers with what is missing.
(() => {
  // ---------------------------------------------------------------- ready-made law, offered as grey text
  const COMMON = [
    ['Crimes against persons', 'Murder', 'Killing another player without lawful cause.', { min: 5, max: 30, maxf: 64, jury: 'required', cls: 'felony' }],
    ['Crimes against persons', 'Assault', 'Attacking another player without lawful cause.', { min: 0, max: 3, maxf: 16, cls: 'misdemeanor' }],
    ['Crimes against persons', 'Unlawful imprisonment', 'Pearling or trapping a player without lawful authority.', { min: 3, max: 21, maxf: 64, jury: 'required', cls: 'felony' }],
    ['Theft', 'Grand theft', 'Taking property worth more than 64 diamonds without the owner\'s consent.', { min: 1, max: 14, maxf: 128, jury: 'required', cls: 'felony' }],
    ['Theft', 'Petty theft', 'Taking property worth 64 diamonds or less without the owner\'s consent.', { min: 0, max: 3, maxf: 32, cls: 'misdemeanor' }],
    ['Property', 'Griefing', 'Breaking, burning or defacing another person\'s build without consent.', { min: 1, max: 14, maxf: 128, cls: 'felony' }],
    ['Property', 'Trespass', 'Entering or staying on private land after being told to leave.', { min: 0, max: 1, maxf: 8, ticket: 4, cls: 'infraction' }],
    ['Property', 'Breaking reinforcements', 'Breaking a reinforced block that belongs to another person.', { min: 1, max: 7, maxf: 64, cls: 'misdemeanor' }],
    ['Commerce', 'Fraud', 'Gaining property by lying about a material fact.', { min: 1, max: 10, maxf: 128, jury: 'required', cls: 'felony' }],
    ['Commerce', 'Smuggling', 'Moving goods across the border to avoid a tariff or a ban.', { min: 0, max: 5, maxf: 64, cls: 'misdemeanor' }],
    ['Taxation', 'Tax evasion', 'Hiding income or property to avoid a tax.', { min: 0, max: 7, maxf: 128, cls: 'misdemeanor' }],
    ['Government', 'Bribery', 'Giving or taking something of value to influence an official act.', { min: 2, max: 14, maxf: 128, jury: 'required', cls: 'felony' }],
    ['Government', 'Treason', 'Helping an enemy in war or trying to overthrow the government by force.', { min: 10, max: 30, maxf: 256, jury: 'required', convict: 100, nobail: true, cls: 'felony' }],
    ['Government', 'Impersonating an official', 'Claiming an office you do not hold in order to be obeyed.', { min: 0, max: 5, maxf: 32, cls: 'misdemeanor' }],
    ['Justice', 'Perjury', 'Lying to a court under oath.', { min: 1, max: 7, maxf: 64, cls: 'felony' }],
    ['Justice', 'Resisting arrest', 'Fleeing or fighting an officer who is making a lawful arrest.', { min: 0, max: 5, maxf: 32, cls: 'misdemeanor' }],
    ['Justice', 'Escape from custody', 'Leaving lawful custody without permission.', { min: 1, max: 10, maxf: 32, cls: 'felony' }],
    ['Justice', 'Harbouring a fugitive', 'Hiding a person you know to be wanted.', { min: 0, max: 5, maxf: 64, cls: 'misdemeanor' }],
    ['Senate', 'Weekly meetings', 'The Senate meets every Saturday.'], ['Senate', 'Quorum', 'The Senate can only vote when at least half of its members take part.'], ['Senate', 'Oath of office', 'Each member swears to uphold the constitution before taking a seat.'],
    ['Taxation', 'Purpose of taxes', 'Taxes pay for roads, courts and defence.'], ['Taxation', 'Collection', 'Taxes are collected every week.'], ['Roads', 'Public roads', 'Every public road is free for all to use.'],
  ].map(([title, heading, body, pen]) => ({ title, heading, body, pen }));
  const PENALTY = ['min', 'max', 'minf', 'maxf', 'ticket', 'jury', 'convict', 'cls', 'nobail', 'nosuspend'], BLANK = { min: 0, max: 0, minf: 0, maxf: 0, ticket: '', jury: '', convict: '', cls: '', nobail: false, nosuspend: false };
  const CLASSES = ['felony', 'misdemeanor', 'infraction'];

  let D, doc, seen, state; // state: 'saved', 'typing', 'saving'
  const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase(), cap = s => s ? s[0].toUpperCase() + s.slice(1) : s, calm = s => cap(s.toLowerCase());
  function el(tag, props = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) if (/^(aria|data)-|^role$/.test(k)) e.setAttribute(k, v); else if (v !== undefined) e[k] = v;
    e.append(...kids.flat().filter(k => k || k === 0));
    return e;
  }
  const button = (text, onclick, className = 'plain') => el('button', { type: 'button', className, onclick }, text);
  const law = code => D.laws.find(l => l.code === String(code || '').replace('§', '').trim());
  const blank = s => !s.title.trim() && !s.heading.trim() && !s.body.trim();
  const section = (from = {}) => ({ code: '', title: '', heading: '', body: '', offence: false, ...BLANK, ...from });

  // ---------------------------------------------------------------- text that grows, and grey text that completes it
  /** A one-line field as wide as its text. `suggest` gives the full text to offer for what is typed; Tab takes it. */
  function lineField(value, placeholder, name, set, suggest = () => null) {
    const ghost = el('span', { className: 'ghost', 'aria-hidden': 'true' }), input = el('input', { value, size: 1, 'aria-label': name, autocomplete: 'off', spellcheck: true }), box = el('span', { className: 'field' }, ghost, input);
    const offer = () => { const t = input.value, full = suggest(t); return full && full.toLowerCase().startsWith(t.toLowerCase()) && full.length > t.length ? full : null; };
    const draw = () => { const full = document.activeElement === input || !input.value ? offer() : null; ghost.replaceChildren(el('i', {}, input.value), full ? full.slice(input.value.length) : input.value ? '' : placeholder); };
    input.addEventListener('input', () => { set(input.value); draw(); touch(); });
    input.addEventListener('focus', draw); input.addEventListener('blur', draw);
    box.put = v => { input.value = v; set(v); draw(); touch(); };
    box.accept = () => { const full = offer(); if (!full || (document.activeElement === input && input.selectionStart < input.value.length)) return false; box.put(full); return true; };
    Object.assign(box, { input, draw });
    draw();
    return box;
  }
  /** A text area as tall as its text. Lists continue themselves, and § opens the laws to refer to. */
  function textField(value, placeholder, name, set) {
    const area = el('textarea', { value, rows: 1, 'aria-label': name, spellcheck: true }), box = el('div', { className: 'grow' }, area);
    const draw = () => { const p = typeof placeholder === 'function' ? placeholder() : placeholder; area.placeholder = p; box.dataset.text = (area.value || p) + '\n'; };
    area.addEventListener('input', () => { set(area.value); draw(); touch(); cite(area); });
    area.addEventListener('keydown', e => {
      if (e.key !== 'Enter' || e.shiftKey || pop.open) return;
      const at = area.selectionStart, from = area.value.lastIndexOf('\n', at - 1) + 1, now = area.value.slice(from, at), m = now.match(/^(\s*)(?:\((\w{1,3})\)|(\d{1,3})\.|([-•]))\s+(.*)$/);
      if (!m) return;
      e.preventDefault();
      if (!m[5].trim()) { area.setSelectionRange(from, at); return write(area, ''); }
      const up = x => /^\d+$/.test(x) ? String(Number(x) + 1) : x.length === 1 && !/z/i.test(x) ? String.fromCharCode(x.charCodeAt(0) + 1) : x;
      write(area, `\n${m[1]}${m[2] ? `(${up(m[2])})` : m[3] ? up(m[3]) + '.' : m[4]} `);
    });
    Object.assign(box, { area, draw });
    draw();
    return box;
  }
  /** Types text at the cursor, so it can be undone like any typing. */
  function write(area, text) {
    area.focus();
    if (text ? !document.execCommand('insertText', false, text) : !document.execCommand('delete')) { area.setRangeText(text, area.selectionStart, area.selectionEnd, 'end'); area.dispatchEvent(new Event('input')); }
  }

  // ---------------------------------------------------------------- menus
  const pop = el('div', { className: 'pop', hidden: true });
  Object.defineProperty(pop, 'open', { get: () => !pop.hidden });
  let back = null;
  function shut(focus) { if (pop.hidden) return; pop.hidden = true; pop.replaceChildren(); $$('.plus[aria-expanded=true]').forEach(b => b.setAttribute('aria-expanded', 'false')); if (focus) back?.focus(); }
  function show(anchor, content, from = document.activeElement) {
    back = from; pop.replaceChildren(...content); if (anchor.classList.contains('grow')) anchor.append(pop); else anchor.after(pop); pop.hidden = false;
    if (anchor.classList.contains('plus')) anchor.setAttribute('aria-expanded', 'true');
    pop.scrollIntoView({ block: 'nearest' });
  }
  const move = (e, items) => { const i = items.indexOf(document.activeElement), n = items.length, to = { ArrowDown: (i + 1) % n, ArrowUp: (i - 1 + n) % n }[e.key]; if (to !== undefined && n) { e.preventDefault(); items[to].focus(); } };
  pop.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); shut(true); } else move(e, $$('button, input', pop)); });
  document.addEventListener('pointerdown', e => { if (!pop.hidden && !pop.contains(e.target) && !e.target.closest('.plus')) shut(); });
  const lawRow = (l, act) => el('button', { type: 'button', onclick: () => act(l) }, el('b', {}, `§${l.code} ${l.heading}`), el('span', {}, [l.title, l.penalty].filter(Boolean).join(' · ')));
  /** Laws whose number or name has these words, then those that only mention them. */
  const matches = (t, xs = D.laws) => { const w = t.trim().toLowerCase(), named = l => l.code.startsWith(w) || l.heading.toLowerCase().includes(w); return [...xs.filter(named), ...xs.filter(l => !named(l) && `${l.title} ${l.body}`.toLowerCase().includes(w))].slice(0, 8); };
  /** Asks for a law, then does something with it. */
  function pickLaw(anchor, title, act, xs = D.laws) {
    const list = el('div'), find = el('input', { type: 'search', placeholder: 'Number, name or words in it', 'aria-label': title });
    const draw = () => list.replaceChildren(...matches(find.value, xs).map(l => lawRow(l, x => { shut(); act(x); })));
    find.addEventListener('input', draw);
    find.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('button', list)?.click(); } });
    draw();
    show(anchor, [el('p', { className: 'pophead' }, title), ...(xs.length ? [find, list] : [el('p', { className: 'muted' }, 'There are no laws to choose from yet.')])], back || undefined);
    find.focus();
  }
  /** While typing "§5" or "§thef" in a text, offers the laws that match; choosing one writes its number and name. */
  function cite(area) {
    const at = area.selectionStart, m = area.value.slice(0, at).match(/§\s?([\w.]*(?: [a-z]+)?)$/i), found = m && matches(m[1]);
    if (!m || !found.length || (law(m[1]) && found.length === 1)) { if (pop.dataset.cite) shut(); delete pop.dataset.cite; return; }
    const put = l => { shut(); delete pop.dataset.cite; area.focus(); area.setSelectionRange(at - m[0].length, at); write(area, `§${l.code} (${l.heading})`); };
    show(area.closest('.grow'), [el('p', { className: 'pophead' }, 'Refer to a law'), ...found.map(l => lawRow(l, put))], area);
    pop.dataset.cite = 1;
    pop.first = () => put(found[0]);
  }

  // ---------------------------------------------------------------- one section
  const chapters = () => [...new Set([...doc.sections.map(s => s.title), ...D.laws.map(l => l.title), ...COMMON.map(c => c.title)].filter(Boolean).map(t => t.trim()))];
  const known = s => COMMON.find(c => same(c.heading, s.heading));
  const token = s => `${s.code || '…'}_${s.heading.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 32).replace(/_$/, '')}`;

  function sectionView(s) {
    const root = el('section', { className: 'sec' }), fix = el('p', { className: 'fix', hidden: true }), note = el('p', { className: 'was', hidden: true }), pen = el('div');
    const code = el('input', { className: 'num', value: s.code, placeholder: '§', 'aria-label': 'Section number, automatic if empty', title: 'Leave empty to number it automatically', tabIndex: -1, oninput: () => { s.code = code.value.replace('§', '').trim(); touch(); notes(); } });
    const before = () => { const i = doc.sections.indexOf(s); return i > 0 ? doc.sections[i - 1].title : ''; };
    const title = lineField(s.title, 'Chapter', 'Chapter', v => { s.title = v; }, t => t ? chapters().find(c => c.length > t.length && c.toLowerCase().startsWith(t.toLowerCase())) : before());
    const heading = lineField(s.heading, 'Heading', 'Heading', v => { s.heading = v; body.draw(); notes(); }, t => t && [...COMMON.filter(c => same(c.title, s.title)), ...COMMON].map(c => c.heading).find(h => h.toLowerCase().startsWith(t.toLowerCase())));
    const body = textField(s.body, () => known(s)?.body || 'Write what the law says. Type § to refer to another law.', 'Text of the law', v => { s.body = v; });
    const plus = el('button', { type: 'button', className: 'plus', 'aria-label': 'Add to this section', 'aria-expanded': 'false', title: 'Add a penalty, a reference or a change', onclick: () => pop.open ? shut(true) : menu() }, '+');

    title.input.addEventListener('keydown', e => {
      if (e.key === ':' || (e.key === 'Enter')) { e.preventDefault(); title.accept(); heading.input.focus(); }
      if (e.key === 'Backspace' && !title.input.value && blank(s) && doc.sections.length > 1) { e.preventDefault(); const i = doc.sections.indexOf(s); remove(); const to = doc.sections[Math.max(0, i - 1)]?.view; (to?.body.area || $('.sheet textarea')).focus(); }
    });
    heading.input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); heading.accept(); body.area.focus(); } });
    body.area.addEventListener('keydown', e => { if (e.key === '/' && !s.body) { e.preventDefault(); menu(); } });
    // "Penalty: 1-7 days, fine 0-64" on a line of its own becomes the penalty.
    const lift = () => { const m = s.body.match(/(?:^|\n)[ \t]*penalt(?:y|ies)\s*:[ \t]*([^\n]*\d[^\n]*)(?:\n|$)/i); if (!m) return; const at = m.index; body.area.value = (s.body.slice(0, at) + (at ? '\n' : '') + s.body.slice(at + m[0].length)).trim(); s.body = body.area.value; body.draw(); setPenalty(Law.penalty(m[1])); };
    body.area.addEventListener('blur', lift);
    body.area.addEventListener('keyup', e => { if (e.key === 'Enter') lift(); });
    // A whole law pasted here becomes sections of its own.
    root.addEventListener('paste', e => { const found = Law.parse(e.clipboardData.getData('text')); if (!found.length) return; e.preventDefault(); const i = doc.sections.indexOf(s), empty = blank(s); doc.sections.splice(i + (empty ? 0 : 1), empty ? 1 : 0, ...found.map(x => section({ ...x, title: calm(x.title), heading: calm(x.heading) }))); touch(); drawSections(); doc.sections[Math.min(doc.sections.length - 1, i + found.length - (empty ? 1 : 0))].view.body.area.focus(); });

    function remove() { doc.sections.splice(doc.sections.indexOf(s), 1); if (!doc.sections.length) doc.sections.push(section()); touch(); drawSections(); }
    function setPenalty(p) { Object.assign(s, BLANK, p, { offence: true }); touch(); penalty(); notes(); }
    function notes() {
      const old = law(s.code);
      note.hidden = !old;
      if (old) note.replaceChildren(`This replaces §${old.code} ${old.heading}${old.penalty ? ` (${old.penalty})` : ''}, now in force. `, s.body.trim() !== old.body.trim() && button('Start from its text', () => { Object.assign(s, section({ ...old, code: s.code })); touch(); drawSections(); s.view.body.area.focus(); }, 'quiet') || '');
      const inGame = $('.ingame', pen);
      if (inGame) inGame.replaceChildren(...!s.heading.trim() ? [] : ['In Minecraft, Tab suggests this charge as ', el('code', {}, token(s))]);
    }
    function penalty() {
      if (!s.offence) return pen.replaceChildren();
      const num = (k, name, ph = '0') => { const i = el('input', { type: 'number', min: 0, value: s[k] || '', placeholder: ph, 'aria-label': name, oninput: () => { s[k] = i.value === '' ? BLANK[k] : Number(i.value); touch(); } }); return i; };
      const pick = (k, name, xs) => { const all = xs.some(x => String(x[0]) === String(s[k] ?? '')) ? xs : [...xs, [s[k], k === 'convict' ? s[k] + '%' : cap(String(s[k]))]]; const i = el('select', { 'aria-label': name, onchange: () => { s[k] = i.value; touch(); } }, all.map(([v, t]) => new Option(t, v))); i.value = s[k] ?? ''; return i; };
      const bit = (text, ...kids) => el('span', { className: 'bit' }, text, ...kids);
      pen.replaceChildren(el('div', { className: 'pen', role: 'group', 'aria-label': 'Penalty' }, el('b', {}, 'Penalty'),
        bit('Prison', num('min', 'Shortest sentence'), 'to', num('max', 'Longest sentence'), D.unit), bit('Fine', num('minf', 'Smallest fine'), 'to', num('maxf', 'Largest fine'), D.currency), bit('Ticket', num('ticket', 'Ticket on the spot', 'none')),
        bit('Decided by', pick('jury', 'Who decides', [['', 'the usual court'], ['required', 'a jury'], ['none', 'a judge alone']])), bit('Votes to convict', pick('convict', 'Votes to convict', [['', 'as usual'], ['51', 'majority'], ['60', '60%'], ['75', '75%'], ['100', 'all']])),
        bit('Class', pick('cls', 'Class', [['', 'none'], ...CLASSES.map(c => [c, cap(c)])])), el('label', { className: 'bit' }, el('input', { type: 'checkbox', checked: Boolean(s.nobail), onchange: e => { s.nobail = e.target.checked; touch(); } }), 'No bail'),
        el('label', { className: 'bit', title: 'A judge may not suspend the sentence' }, el('input', { type: 'checkbox', checked: Boolean(s.nosuspend), onchange: e => { s.nosuspend = e.target.checked; touch(); } }), 'No suspension'),
        el('p', { className: 'ingame' })));
      notes();
    }
    function menu() {
      const item = (name, about, act) => el('button', { type: 'button', onclick: () => { shut(); act(); } }, el('b', {}, name), el('span', {}, about));
      const like = known(s)?.pen, group = (name, ...xs) => [el('p', { className: 'pophead' }, name), ...xs];
      show(plus, [...group('This section',
        s.offence ? item('Remove the penalty', 'Make it a rule that nobody can be charged with', () => { Object.assign(s, BLANK, { offence: false }); touch(); penalty(); }) : item('Penalty', 'Make it an offence people can be charged with', () => { setPenalty(like || {}); $('input', pen).focus(); }),
        item('Same penalty as another law', 'Copy its prison time, fine and trial', () => pickLaw(plus, 'Copy the penalty of', l => { setPenalty(Object.fromEntries(PENALTY.map(k => [k, l[k]]))); }, D.laws.filter(l => l.offence))),
        item('Refer to a law', 'Or type § in the text', () => pickLaw(plus, 'Refer to', l => { body.area.focus(); const end = body.area.selectionEnd; write(body.area, `${end && !/\s$/.test(s.body.slice(0, end)) ? ' ' : ''}§${l.code} (${l.heading})`); })),
        item('Remove this section', 'Take it out of the bill', () => { remove(); $('.sec textarea')?.focus(); })),
      ...group('The bill', item('New section', 'Or press Tab at the end of a section', () => add(s)),
        item('Change a law in force', 'Write its new version here', () => pickLaw(plus, 'Which law should change?', l => { const n = section(l); add(s, n); n.view.body.area.focus(); })),
        item('Repeal a law', 'End it when this bill passes', () => pickLaw(plus, 'Which law should end?', l => change({ kind: 'repeal', code: l.code })))),
      ...group('When it becomes law', ...[['taxset', 'Set a tax'], ['taxset', 'How often taxes are collected', { key: 'period.hours' }], ['rentset', 'Limit rents'], ['licenseset', 'Require a licence'], ['immigrationset', 'Set an immigration rule'], ['ruleset', 'Start or end a custom rule'], ['salary', 'Set a salary'], ['createrole', 'Create an office'], ['grant', 'Give an office a power'], ['amend', 'Amend the constitution'], ['', 'Something else…']].map(([kind, name, set]) => item(name, '', () => openChange(kind, set))))], document.activeElement);
      $('button', pop).focus();
    }
    // Hovering or writing in a section shows its plus sign; it is always there on touch screens.
    root.append(plus, el('div', { className: 'sechead' }, code, title, el('span', { className: 'colon', 'aria-hidden': 'true' }, ':'), heading), note, body, pen, fix);
    s.view = { root, code, title, heading, body, fix, pen, sync: () => { code.value = s.code; notes(); } };
    penalty(); notes();
    return root;
  }

  function add(after, s = section()) {
    doc.sections.splice(after ? doc.sections.indexOf(after) + 1 : doc.sections.length, 0, s);
    drawSections();
    if (!blank(s)) touch();
    s.view.title.input.focus();
    s.view.root.scrollIntoView({ block: 'nearest' });
    return s;
  }
  /** Tab takes the grey text if there is any; at the end of the last section it starts a new one. Otherwise it moves on as usual. */
  function tab(e) {
    if (e.key !== 'Tab' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
    const s = doc.sections.find(x => x.view?.root.contains(e.target));
    if (pop.open && pop.dataset.cite) { e.preventDefault(); return pop.first(); }
    if (!s || pop.contains(e.target)) return;
    const { title, heading, body, pen } = s.view, stop = f => { e.preventDefault(); f?.focus(); };
    if (e.target === title.input) { if (title.accept() || title.input.value) stop(heading.input); return; }
    if (e.target === heading.input) { heading.accept(); return stop(body.area); }
    if (e.target === body.area && !s.body && known(s)) { e.preventDefault(); return write(body.area, known(s).body); }
    const last = [...$$('input, select', pen)].pop() || body.area;
    if (e.target !== last || blank(s)) return;
    const next = doc.sections[doc.sections.indexOf(s) + 1];
    e.preventDefault();
    if (next) next.view.title.input.focus(); else add(s);
  }

  // ---------------------------------------------------------------- changes when it becomes law
  let changeForm;
  function drawChanges() {
    $('#changes ol').replaceChildren(...doc.actions.map(a => { a.fix = el('span', { className: 'fix', hidden: true }); const ended = a.type === 'repeal' && law(a.arg1); return el('li', {}, a.text, ended ? ` ${ended.heading}` : '', ' ', button('Remove', () => { doc.actions.splice(doc.actions.indexOf(a), 1); touch(); drawChanges(); }, 'quiet'), a.fix); }));
    $('#changes .none').hidden = doc.actions.length > 0;
    // Offices this bill creates can be given powers, pay and holders by the same bill.
    for (const a of doc.actions) if (a.type === 'createrole') for (const list of $$('select[name=role]', changeForm)) if (![...list.options].some(o => o.value === a.arg1)) list.append(new Option(`${a.arg1.replaceAll('_', ' ')} (new)`, a.arg1));
  }
  function openChange(kind, set = {}) {
    const box = $('#bill-change'), pick = $('select[name=kind]', changeForm), to = (s, v) => { s.value = v; s.dispatchEvent(new Event('change')); };
    box.hidden = false;
    to(pick, kind);
    for (const [k, v] of Object.entries(set)) to($(`fieldset:not([hidden]) select[name="${k}"]`, changeForm), v);
    box.scrollIntoView({ block: 'nearest' });
    (kind ? $('fieldset:not([hidden]) :is(select, input)', changeForm) || pick : pick).focus();
  }
  async function change(fields) {
    let r;
    try { r = await (await fetch(`/bill/${D.id}/change`, { method: 'POST', headers: { 'X-CivGov': '1' }, body: new URLSearchParams(fields) })).json(); } catch { r = { ok: false, text: 'The website could not be reached. Try again.' }; }
    if (r.ok) { doc.actions.push(r.change); touch(); drawChanges(); }
    return r;
  }

  // ---------------------------------------------------------------- saving
  let timer = 0, writing = null;
  function touch() { state = 'typing'; status(); clearTimeout(timer); timer = setTimeout(save, 1200); }
  function status(text, bad) {
    const s = $('#bill-state'), done = state === 'saved' && !doc.fixes.length;
    s.textContent = text || { typing: 'Writing…', saving: 'Saving…', saved: doc.fixes.length ? 'Kept, but not finished' : 'Saved' }[state];
    s.className = bad ? 'err' : done ? 'good' : 'muted';
    const n = doc.sections.filter(x => !blank(x)).length, any = n || doc.actions.length;
    $('#bill-count').textContent = any ? [n && `${n} section${n === 1 ? '' : 's'}`, doc.actions.length && `${doc.actions.length} change${doc.actions.length === 1 ? '' : 's'}`].filter(Boolean).join(' and ') + '.' : 'Write a section or add a change first.';
    for (const b of $$('#bill-submit button')) b.disabled = !done || !any;
  }
  function save() {
    clearTimeout(timer);
    if (writing) return writing.then(() => state === 'typing' && save());
    writing = send().finally(() => { writing = null; if (state === 'typing' && !$('#bill-state').classList.contains('err')) { clearTimeout(timer); timer = setTimeout(save, 800); } });
    return writing;
  }
  async function send() {
    const sections = doc.sections.filter(s => !blank(s)), actions = [...doc.actions];
    state = 'saving'; status();
    const body = { seen, doc: { title: doc.title, preamble: doc.preamble, sunset: doc.sunset, sections: sections.map(({ view, ...s }) => s), actions: actions.map(({ type, arg1, arg2 }) => ({ type, arg1, arg2 })) } };
    let r;
    try { r = await (await fetch(`/bill/${D.id}/save`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CivGov': '1' }, body: JSON.stringify(body) })).json(); } catch { r = { ok: false, text: 'The website could not be reached. Your text is still here: it will try again when you write.' }; }
    if (r.seen) seen = r.seen;
    const newer = state === 'typing';
    if (!r.ok) { state = 'typing'; return status(r.text, true); }
    r.codes.forEach((c, i) => { if (sections[i] && !sections[i].code) { sections[i].code = c; sections[i].view.sync(); } });
    doc.fixes = r.fixes;
    state = newer ? 'typing' : 'saved';
    for (const f of $$('.fix')) f.hidden = true;
    $('#bill-fixes').replaceChildren(...r.fixes.map(({ at, text }) => {
      const [, kind, i, field] = at.match(/^([sa])(\d+)\.?(\w*)$/) || [null, at], s = kind === 's' && sections[i], a = kind === 'a' && actions[i], line = s ? s.view.fix : a ? a.fix : null;
      if (line) { line.textContent = [line.hidden ? '' : line.textContent, text].filter(Boolean).join(' '); line.hidden = false; }
      const go = () => { if (a) return a.fix.scrollIntoView({ block: 'center' }); (s ? { title: s.view.title.input, heading: s.view.heading.input, code: s.view.code, body: s.view.body.area }[field] || $('input', s.view.pen) : $(`#bill-${at}`))?.focus(); };
      return el('li', {}, button(`${s ? `${s.heading.trim() || `Section ${Number(i) + 1}`}: ` : a ? `${a.text}: ` : ''}${text}`, go, 'quiet'));
    }));
    status();
  }

  // ---------------------------------------------------------------- the page
  function drawSections() { shut(); $('#sections').replaceChildren(...doc.sections.map(sectionView)); if (doc.fixes.length) status(); }
  function start() {
    const data = $('#bill-data');
    if (!data) { D = null; return; }
    D = JSON.parse(data.textContent);
    doc = { ...D.doc, sections: D.doc.sections.map(section), fixes: [] };
    if (!doc.sections.length) doc.sections.push(section());
    seen = D.seen; state = 'saved';
    changeForm = $('#bill-change form');
    const title = textField(doc.title, 'Title of the bill', 'Title of the bill', v => { doc.title = v.replace(/\n/g, ' '); });
    title.area.id = 'bill-title'; title.area.maxLength = 128;
    title.area.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('#bill-preamble').focus(); } });
    const preamble = textField(doc.preamble, 'Whereas… say why this bill exists, or leave this empty.', 'Preamble', v => { doc.preamble = v; });
    preamble.area.id = 'bill-preamble';
    $('#bill-head').replaceChildren(title, preamble);
    const days = $('#bill-sunset');
    days.value = doc.sunset || '';
    days.addEventListener('input', () => { doc.sunset = days.value === '' ? null : Number(days.value); touch(); });
    changeForm.addEventListener('submit', async e => { e.preventDefault(); const b = $('button:not([type=button])', changeForm); b.disabled = true; $('.formnote', changeForm)?.remove(); const r = await change(new FormData(changeForm)); b.disabled = false;
      if (r.ok) { changeForm.reset(); $('select[name=kind]', changeForm).dispatchEvent(new Event('change')); $('#bill-change').hidden = true; $('#add-change').focus(); } else changeForm.append(el('p', { className: 'formnote', role: 'alert' }, r.text)); });
    $('#bill-change .cancel').addEventListener('click', () => { $('#bill-change').hidden = true; });
    $('#add-change').addEventListener('click', () => openChange(''));
    $('#add-section').addEventListener('click', () => add());
    $('.sheet').addEventListener('keydown', tab);
    drawSections(); drawChanges(); status();
    if (D.unsaved) save();
    if (!doc.title.trim()) title.area.focus(); else if (blank(doc.sections[0]) && !doc.actions.length) doc.sections[0].view.title.input.focus();
  }
  document.addEventListener('keydown', e => { if (D && (e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); save(); } });
  addEventListener('beforeunload', e => { if (D && state !== 'saved') { save(); e.preventDefault(); } });
  // After an action, app.js swaps the page's content: pick the editor up again if it is still there.
  document.addEventListener('fresh', start);
  start();
})();
