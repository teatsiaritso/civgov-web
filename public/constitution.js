// The constitution editor. The whole document is kept here, changed in place and saved in one go; the plugin then says
// whether it could be ratified as it stands. Nothing on this page changes the game.
(() => {
  const root = document.querySelector('#constitution');
  if (!root) return;
  const D = JSON.parse(document.querySelector('#constitution-data').textContent);
  let { doc, rev, name } = D, dirty = false, saving = false, tab = location.hash.slice(1) || 'offices', find = '', changedOnly = false;
  const open = new Set(), RULES = Object.fromEntries(D.settings.map(s => [s.key, s]));
  const nice = s => String(s || '').replaceAll('_', ' '), cap = s => s ? s[0].toUpperCase() + s.slice(1) : s;
  const under = s => s.trim().replace(/\s+/g, '_'), same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

  // ---------------------------------------------------------------- small pieces
  function el(tag, props = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) if (k.startsWith('aria-') || k.startsWith('data-') || k === 'colspan' || k === 'list') e.setAttribute(k, v); else if (v !== undefined) e[k] = v;
    e.append(...kids.flat().filter(k => k !== null && k !== undefined && k !== false && k !== ''));
    return e;
  }
  const field = (text, control, cls = '', hint = '') => el('label', { className: cls }, el('span', {}, text), control, hint && el('span', { className: 'hint' }, hint));
  const pick = (values, value, set) => { const s = el('select', { onchange: () => { set(s.value); touch(); } }, values.map(([v, t]) => new Option(t, v))); s.value = value ?? ''; return s; };
  const number = (value, set, attrs = {}) => el('input', { type: 'number', min: 0, value: value ?? '', ...attrs, oninput: e => { set(e.target.value === '' ? null : Number(e.target.value)); touch(); } });
  const tick = (text, on, set) => el('label', { className: 'check' }, el('input', { type: 'checkbox', checked: on, onchange: e => { set(e.target.checked); touch(); } }), el('span', {}, text));
  const button = (text, act, cls = 'plain') => el('button', { type: 'button', className: cls, onclick: act }, text);
  const ticks = (title, values, chosen, words = v => cap(nice(v))) => el('div', { className: 'checks' }, el('span', {}, title), values.map(v => tick(words(v), chosen.includes(v), on => { if (on) chosen.push(v); else chosen.splice(chosen.indexOf(v), 1); })));
  /** A name that must be unique in its list. A bad one is explained and not applied. */
  function naming(item, list, set, office) {
    const note = el('span', { className: 'hint err', hidden: true });
    const input = el('input', { value: nice(item.name), maxLength: office ? 32 : 48, onchange: () => {
      const v = office ? under(input.value) : input.value.trim().replace(/\s+/g, ' ');
      const bad = !(office ? /^[A-Za-z][A-Za-z0-9_]{1,31}$/ : /^[A-Za-z0-9' ]{2,48}$/).test(v) ? 'Use letters, digits and spaces, at least two.' : list.some(x => x !== item && same(x.name, v)) || (office && same(v, 'Citizen')) ? 'That name is already used.' : '';
      note.hidden = !bad; note.textContent = bad;
      if (!bad && v !== item.name) { set(v); touch(); render(); }
    } });
    return el('label', {}, el('span', {}, 'Name'), input, note);
  }

  // ---------------------------------------------------------------- offices and what refers to them
  const offices = () => doc.offices.filter(o => !same(o.name, 'Citizen'));
  const officePairs = () => offices().map(o => [o.name, nice(o.name)]);
  const fillers = me => [['SOVEREIGN', 'The head of state'], ['LEGISLATURE', 'The legislature'], ['ELECTION', 'Election'], ...offices().filter(o => o !== me).map(o => ['ROLE:' + o.name, 'The ' + nice(o.name)])];
  const isOffice = key => RULES[key]?.kind === 'role' || key.startsWith('access_');
  /** Points everything that names an office at its new name, or lets go of it when the office is removed. */
  function repoint(from, to) {
    for (const o of doc.offices) {
      if (same(o.appointed_by, 'ROLE:' + from)) o.appointed_by = to ? 'ROLE:' + to : 'SOVEREIGN';
      if (same(o.eligible, from)) o.eligible = to;
    }
    for (const d of doc.departments) if (same(d.head, from)) d.head = to;
    for (const c of doc.courts) if (same(c.judge, from)) c.judge = to;
    for (const [k, v] of Object.entries(doc.settings)) if (isOffice(k) && same(v, from)) { if (to) doc.settings[k] = to; else delete doc.settings[k]; }
  }
  const drop = (list, item) => list.splice(list.indexOf(item), 1);
  /** A row of a list that opens into its fields. */
  function entry(key, title, about, side, fields) {
    const d = el('details', { className: 'fold entry', open: open.has(key) }, el('summary', {}, el('b', {}, title), ' ', el('span', { className: 'muted' }, about)));
    const fill = () => { if (d.childElementCount === 1) d.append(el('div', {}, fields())); };
    if (d.open) fill();
    d.addEventListener('toggle', () => { if (d.open) { open.add(key); fill(); } else open.delete(key); });
    return el('div', { className: 'entryrow' + (side ? ' two' : ''), 'data-row': '' }, d, side);
  }
  const remove = (what, act) => { const b = button(`Remove this ${what}`, () => { if (b.dataset.sure) { act(); touch(); render(); return; } b.dataset.sure = 1; b.textContent = 'Click again to remove it'; setTimeout(() => { delete b.dataset.sure; b.textContent = `Remove this ${what}`; }, 4000); }, 'plain dangerous'); return b; };

  function officeRow(o) {
    const citizen = same(o.name, 'Citizen'), sovereign = same(value('sovereign_role'), o.name);
    const by = fillers(o).find(([v]) => same(v, o.appointed_by))?.[1];
    const about = citizen ? 'Everyone in the group' : [sovereign && 'Head of state', by && (sovereign && same(o.appointed_by, 'SOVEREIGN') ? 'Names a successor' : by === 'Election' ? 'Elected' : 'Filled by ' + by[0].toLowerCase() + by.slice(1)), o.seats && plural(o.seats, 'seat'), plural(o.perms.length, 'power')].filter(Boolean).join(' · ');
    const first = citizen ? null : el('input', { value: o.officials.join(', '), placeholder: 'First official', 'aria-label': `First officials: ${nice(o.name)}`, title: 'Minecraft names, separated by commas', oninput: e => { o.officials = e.target.value.split(/[\s,]+/).filter(Boolean); touch(); } });
    return entry(o, nice(o.name), about, first, () => [
      citizen ? el('p', { className: 'muted' }, 'What every member may do without holding an office.') : el('div', { className: 'fields' },
        naming(o, doc.offices, v => { repoint(o.name, v); o.name = v; }, true),
        field('Filled by', pick(fillers(o), fillers(o).find(([v]) => same(v, o.appointed_by))?.[0], v => { o.appointed_by = v; })),
        field('Department', pick([['', 'None'], ...doc.departments.map(d => [d.name, d.name])], o.department, v => { o.department = v || null; })),
        field('Must already be', pick([['', 'Anyone'], ...doc.offices.filter(x => x !== o).map(x => [x.name, nice(x.name)])], o.eligible, v => { o.eligible = v || null; })),
        field('Seats', number(o.seats, v => { o.seats = v || 0; }, { max: 9999 }), 'short'), field('Days in a term', number(o.term_days, v => { o.term_days = v || 0; }, { max: 9999 }), 'short'), field('Most terms', number(o.max_terms, v => { o.max_terms = v || 0; }, { max: 9999 }), 'short'),
        field('Counting terms', pick([['consecutive', 'In a row'], ['lifetime', 'Ever served']], o.term_limit_mode, v => { o.term_limit_mode = v; }), 'short'),
        el('p', { className: 'hint' }, '0 means no limit.'), tick('Loses the office when convicted of a crime', o.remove_on_conviction, v => { o.remove_on_conviction = v; })),
      ticks('Powers', D.perms.map(p => p.key), o.perms, k => D.perms.find(p => p.key === k).description),
      citizen ? null : remove('office', () => { drop(doc.offices, o); repoint(o.name, null); })]);
  }

  // ---------------------------------------------------------------- rules
  const value = key => doc.settings[key] ?? RULES[key]?.default ?? '';
  const setRule = (key, v) => { if (v === RULES[key].default) delete doc.settings[key]; else doc.settings[key] = v; };
  function ruleRow(s) {
    const kind = s.key.startsWith('access_') ? 'access' : s.kind;
    const control = ruleControl(kind, value(s.key), offices().map(o => o.name).concat(kind === 'access' ? ['Citizen'] : []));
    // Office names in the saved document may differ in case from the list.
    if (control.tagName === 'SELECT' && control.selectedIndex < 0) control.value = [...control.options].find(o => same(o.value, value(s.key)))?.value ?? '';
    control.setAttribute('aria-label', s.label);
    const row = el('div', { className: 'rule' + (s.key in doc.settings ? ' set' : ''), 'data-row': '' }, el('div', {}, el('b', {}, s.label), el('span', { className: 'muted small' }, s.description)), el('div', {}, control));
    control.addEventListener(control.tagName === 'SELECT' ? 'change' : 'input', () => { setRule(s.key, control.value.trim()); row.classList.toggle('set', s.key in doc.settings); touch(); });
    return row;
  }

  // ---------------------------------------------------------------- the four parts
  const adder = (what, make) => { const input = el('input', { placeholder: `New ${what}`, maxLength: what === 'office' ? 32 : 48, 'aria-label': `Name of the new ${what}` }), note = el('p', { className: 'hint err', hidden: true });
    const go = () => { const bad = make(input.value.trim().replace(/\s+/g, ' ')); note.hidden = !bad; note.textContent = bad || ''; if (!bad) { touch(); render(); } };
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
    return el('div', { className: 'adder' }, input, button(`Add ${what}`, go), note); };
  const free = (list, name, ok) => !ok.test(name) ? 'Use letters, digits and spaces, at least two.' : list.some(x => same(nice(x.name), name)) ? 'That name is already used.' : null;
  const TITLE = /^[A-Za-z0-9' ]{2,48}$/;
  const PARTS = {
    offices: ['Offices', () => [
      el('p', { className: 'muted' }, 'Open an office to change its powers and terms. Write the Minecraft names of its first officials beside it: they take office the moment you ratify.'),
      el('div', { className: 'entries' }, doc.offices.slice().sort((a, b) => same(b.name, value('sovereign_role')) - same(a.name, value('sovereign_role'))).map(officeRow)),
      adder('office', n => { const bad = free(doc.offices, n, /^[A-Za-z][A-Za-z0-9 ]{1,31}$/); if (bad) return bad; const o = { name: under(n), appointed_by: 'SOVEREIGN', eligible: null, seats: 0, term_days: 0, max_terms: 0, term_limit_mode: 'consecutive', remove_on_conviction: true, department: null, perms: [], officials: [] }; doc.offices.push(o); open.add(o); })]],
    departments: ['Departments', () => [
      el('p', { className: 'muted' }, 'A department groups offices and says what part of government they run.'),
      el('div', { className: 'entries' }, doc.departments.map(d => entry(d, d.name, [d.head && 'Headed by the ' + nice(d.head), d.jurisdictions.map(nice).join(', ')].filter(Boolean).join(' · '), null, () => [
        el('div', { className: 'fields' }, naming(d, doc.departments, v => { for (const o of doc.offices) if (same(o.department, d.name)) o.department = v; d.name = v; }),
          field('Headed by', pick([['', 'Nobody'], ...officePairs()], officePairs().find(([v]) => same(v, d.head))?.[0], v => { d.head = v || null; })), field('Budget per payday', number(d.budget, v => { d.budget = v; }, { placeholder: 'No limit' }))),
        field('Its policies are changed by', pick([['head', 'Its head'], ['vote', 'A vote of the department'], ['law', 'The legislature only']], d.policies || 'head', v => { d.policies = v; })),
        ticks('Runs', D.jurisdictions, d.jurisdictions), remove('department', () => { drop(doc.departments, d); for (const o of doc.offices) if (same(o.department, d.name)) o.department = null; })]))),
      adder('department', n => { const bad = free(doc.departments, n, TITLE); if (bad) return bad; const d = { name: n, jurisdictions: [], head: null, budget: null, policies: 'head' }; doc.departments.push(d); open.add(d); })]],
    courts: ['Courts', () => [
      el('p', { className: 'muted' }, 'Courts are optional. Without any, every judge can hear every case.'),
      el('div', { className: 'entries' }, doc.courts.map(c => entry(c, c.name, [cap(nice(c.kind)), c.judge ? 'judges: ' + nice(c.judge) : 'choose its judges', c.appeals_to && 'appeals go to the ' + c.appeals_to].filter(Boolean).join(' · '), null, () => [
        el('div', { className: 'fields' }, naming(c, doc.courts, v => { for (const x of doc.courts) if (same(x.appeals_to, c.name)) x.appeals_to = v; c.name = v; }),
          field('Kind', pick(D.kinds.map(k => [k, cap(nice(k))]), c.kind, v => { c.kind = v; })), field('Judges', pick([['', 'Choose an office'], ...officePairs()], officePairs().find(([v]) => same(v, c.judge))?.[0], v => { c.judge = v || null; })),
          field('Appeals go to', pick([['', 'The highest appeals court'], ...doc.courts.filter(x => x !== c).map(x => [x.name, x.name])], c.appeals_to, v => { c.appeals_to = v || null; })),
          field('Jury', pick([['default', 'As the rules say'], ['always', 'Always'], ['never', 'Never: judge only']], c.jury, v => { c.jury = v; })), field('Most damages', number(c.max_damages, v => { c.max_damages = v; }, { placeholder: 'No limit' }), 'short'), field('Order', number(c.priority, v => { c.priority = v || 0; }, { max: 999 }), 'short'),
          el('p', { className: 'hint' }, 'When several courts hear a subject, the lowest order gets the case.')),
        ticks('Hears (none ticked: the usual subjects for its kind)', D.subjects, c.subjects), remove('court', () => { drop(doc.courts, c); for (const x of doc.courts) if (same(x.appeals_to, c.name)) x.appeals_to = null; })]))),
      offices().length ? adder('court', n => { const bad = free(doc.courts, n, TITLE); if (bad) return bad; const judge = offices().find(o => same(o.name, 'Judge')) || offices().find(o => o.perms.includes('JUDGE')); const c = { name: n, kind: 'general', judge: judge?.name || null, jury: 'default', max_damages: null, priority: doc.courts.length, appeals_to: null, subjects: [] }; doc.courts.push(c); open.add(c); }) : el('p', {}, 'Add an office for its judges first.')]],
    rules: ['Rules', () => {
      const list = el('div'), search = el('input', { type: 'search', value: find, placeholder: `Search ${D.settings.length} rules`, 'aria-label': 'Search the rules', oninput: () => { find = search.value; draw(); } });
      const draw = () => { const t = find.trim().toLowerCase(), shown = D.settings.filter(s => (!changedOnly || s.key in doc.settings) && (!t || `${s.label} ${s.description}`.toLowerCase().includes(t)));
        const groups = [...new Set(D.settings.map(s => s.group))].map(g => [g, shown.filter(s => s.group === g)]).filter(([, xs]) => xs.length);
        list.replaceChildren(...groups.map(([g, xs]) => { const key = 'rules:' + g, all = Boolean(t || changedOnly), n = D.settings.filter(s => s.group === g && s.key in doc.settings).length;
          const d = el('details', { className: 'fold', open: all || open.has(key) }, el('summary', {}, el('b', {}, g), ' ', el('span', { className: 'muted' }, `${plural(xs.length, 'rule')}${n ? `, ${n} changed` : ''}`)));
          const fill = () => { if (d.childElementCount === 1) d.append(el('div', {}, xs.map(ruleRow))); };
          if (d.open) fill();
          d.addEventListener('toggle', () => { if (d.open) fill(); if (!all) open[d.open ? 'add' : 'delete'](key); });
          return d; }));
        if (!groups.length) list.replaceChildren(el('p', { className: 'muted' }, 'No rule matches.')); };
      draw();
      const only = el('label', { className: 'check' }, el('input', { type: 'checkbox', checked: changedOnly, onchange: e => { changedOnly = e.target.checked; draw(); } }), el('span', {}, 'Only the ones I changed'));
      return [el('div', { className: 'finder' }, search, only), list]; }],
  };

  // ---------------------------------------------------------------- the page
  const parts = el('div', { className: 'areas', role: 'tablist' }), body = el('section', { className: 'card' }), status = el('p', { role: 'status' }), verdict = el('div');
  const save = button('Save', store, '');
  const group = el('input', { value: name, maxLength: 32, list: 'groups', oninput: () => { name = group.value.trim(); touch(); }, 'aria-label': 'Name of the nation' });
  const type = el('select', { onchange: () => { again.hidden = type.value === doc.type; } }, D.types.map(t => new Option(t.name, t.key)));
  type.value = doc.type;
  const again = el('div', { className: 'again', hidden: true }, el('p', {}, 'Start over from this kind of government? This replaces the offices, departments, courts and rules.'), el('div', { className: 'row' },
    button('Start over', () => { doc = structuredClone(D.presets[type.value]); const top = doc.offices.find(o => same(o.name, value('sovereign_role'))); if (top) top.officials = [D.me]; again.hidden = true; open.clear(); touch(); render(); }, ''),
    button('Keep my text', () => { doc.type = type.value; again.hidden = true; touch(); }), button('Cancel', () => { type.value = doc.type; again.hidden = true; }, 'quiet')));

  function render() {
    if (!PARTS[tab]) tab = 'offices';
    parts.replaceChildren(...Object.entries(PARTS).map(([k, [title]]) => el('button', { type: 'button', role: 'tab', 'aria-selected': k === tab, className: k === tab ? 'current' : '', onclick: () => { tab = k; history.replaceState(null, '', '#' + k); render(); } }, title, ' ', el('span', {}, k === 'rules' ? '' : k === 'offices' ? offices().length : doc[k].length))));
    body.replaceChildren(...PARTS[tab][1]());
  }
  function say(text, bad) { status.textContent = text; status.className = bad ? 'err' : 'muted'; }
  function touch() { dirty = true; verdict.classList.add('old'); say('Not saved yet.'); }

  async function send(path, data) {
    const res = await fetch(`/constitution/${D.id}/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CivGov': '1' }, body: JSON.stringify(data) });
    return res.json();
  }
  async function store() {
    if (saving) return;
    saving = true; save.disabled = true; dirty = false; say('Saving…');
    let r;
    try { r = await send('save', { rev, name, doc }); } catch { r = { ok: false, text: 'The website could not be reached. Your changes are still here: try again.' }; }
    saving = false; save.disabled = false;
    if (!r.ok) { dirty = true; return say(r.text, true); }
    rev = r.rev;
    if (!dirty) say(`Saved at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`);
    document.querySelectorAll('[data-name]').forEach(x => { x.textContent = r.name; });
    check();
  }
  async function check() {
    const asked = rev;
    verdict.replaceChildren(el('p', { className: 'muted' }, 'Checking…'));
    let r;
    try { r = await send('check', {}); } catch { r = { ok: false }; }
    if (asked !== rev) return;
    verdict.classList.toggle('old', dirty);
    const items = (title, xs) => xs.length ? [el('h3', {}, title), el('ul', { className: 'notes' }, xs.map(x => el('li', {}, x)))] : [];
    verdict.replaceChildren(...(!r.ok ? [el('p', { className: 'muted' }, 'It is saved, but the game server did not answer, so it has not been checked yet. '), button('Check again', check)]
      : [el('p', { className: r.ready ? 'good' : 'err' }, el('b', {}, r.ready ? 'Ready to ratify' : 'Not ready to ratify yet')), ...items('Fix first', r.fixes), ...items('Worth knowing', r.notes)]));
  }

  addEventListener('beforeunload', e => { if (dirty) e.preventDefault(); });
  document.addEventListener('keydown', e => { if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); document.activeElement?.blur(); store(); } });
  document.querySelector('#constitution-head').replaceChildren(field('Nation (your NameLayer group)', group), field('Government', type), again);
  document.querySelector('#constitution-save').replaceChildren(el('div', { className: 'row' }, save, status), verdict);
  root.replaceChildren(parts, body);
  say('All changes saved.');
  render();
  check();
})();
