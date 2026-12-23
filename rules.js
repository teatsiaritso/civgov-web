// The pages for a nation's own rules: the list, one rule with its form and requests, the editor, and what is counted
// about a person. Drafts are saved here (gov_rules.draft); the plugin checks them, runs them and decides who may do what.
const W = require('./public/rulewords');

const yes = q => ({ q, type: 'yesno' }), own = q => ({ q, type: 'text' });
const official = { decide: 'official', by: '', within: '2', missed: 'wait', appeal: '3', again: '3' };
/** Ready-made rules to start from. Everything in them can be changed. */
const TEMPLATES = [
  ['', 'An empty rule', { start: 'request', area: 'interior' }],
  ['visitor', 'Visitor stay', { name: 'Visitor stay', area: 'immigration', start: 'request', about: 'For people who want to look around. It is given at once.', form: [own('Why are you visiting?'), yes('Will you follow our laws?')],
    when: [{ v: 'answer.1', op: '=', x: 'yes' }, { v: 'from', src: 'permit', pick: 'count', state: 'revoked', within: '30', op: '=', x: '0' }], result: [{ do: 'status', level: 'visitor', days: '10', fee: '' }], decide: 'auto' }],
  ['wait', 'Visitor stay with a wait between visits', { name: 'Visitor stay', area: 'immigration', start: 'request', about: 'For people who want to look around. After one visit ends, the next can begin a week later.', form: [yes('Will you follow our laws?')],
    when: [{ v: 'answer.0', op: '=', x: 'yes' }, { v: 'days_since_permit', op: '>=', x: '7' }], result: [{ do: 'status', level: 'visitor', days: '10', fee: '' }], decide: 'auto' }],
  ['residency', 'Residency', { name: 'Residency', area: 'immigration', start: 'request', about: 'For visitors who want to live here.', form: [yes('Will you follow our laws?'), own('Why do you want to live here?')],
    when: [{ v: 'answer.0', op: '=', x: 'yes' }, { v: 'days_permit', op: '>=', x: '10' }, { v: 'days_here', op: '>=', x: '5' }], result: [{ do: 'status', level: 'resident', days: '', fee: '5' }], ...official }],
  ['citizenship', 'Citizenship', { name: 'Citizenship', area: 'immigration', start: 'request', about: 'For residents who want to become citizens.', form: [yes('Will you be loyal to this nation and follow its laws?'), own('Why do you want to be a citizen?')],
    when: [{ v: 'answer.0', op: '=', x: 'yes' }, { v: 'status', op: '>=', x: 'resident' }, { v: 'days_permit', op: '>=', x: '7' }, { v: 'from', src: 'case', pick: 'count', state: 'guilty', within: '90', op: '=', x: '0' }, { v: 'unpaid', op: '=', x: '0' }],
    result: [{ do: 'citizen' }], ...official, within: '7', again: '14' }],
  ['asylum', 'Asylum', { name: 'Asylum', area: 'immigration', start: 'request', about: 'For people who would be in danger elsewhere. The officials check the story, and a refusal can be appealed.', form: [own('What are you fleeing from?'), yes('Are you wanted for a crime in another nation?')], when: [], result: [{ do: 'status', level: 'resident', days: '30', fee: '' }], ...official }],
  ['refugee', 'Refugee protection', { name: 'Refugee protection', area: 'immigration', start: 'record', about: 'Nobody who was given asylum is sent back to the nation they fled from, while the danger there lasts.' }],
  ['fines', 'Reminder of unpaid fines', { name: 'Reminder of unpaid fines', area: 'treasury', start: 'watch', when: [{ v: 'from', src: 'fine', pick: 'first', state: 'unpaid', within: '', f: 'days', op: '>=', x: '3' }], result: [{ do: 'notify', text: 'You have a fine that has been unpaid for three days or more.' }], again: '3' }],
];

module.exports = h => {
  const { app, q, one, db, wrap, needUser, loadNation, nationCtx, powers, page, missing, card, fold, table, form, hid, label, select, input, cmd, act, actRoute, esc, who, pill, none, plural, prose, N, tok, line, nice, word, words, meta, lawDesk, currency, date, options } = h;
  const MOST_DRAFTS = 20, MOST_TEXT = 60_000;
  const json = (v, usual) => { try { return JSON.parse(v); } catch { return usual; } };
  const kindPill = b => `<span class="pill">${W.label(b)}</span>`;
  const seal = o => JSON.stringify(o).replace(/</g, '\\u003c');

  /** Everything the wording and the editor need to know about a nation. */
  async function known(ctx) {
    const rows = await q("SELECT id, name, body, status FROM gov_rules WHERE nation_id=? AND status<>'draft' ORDER BY status='active', id", [ctx.n.id]);
    return { stats: meta.stats || [], records: meta.records || {}, currency: currency(ctx), others: Object.fromEntries(rows.map(r => [W.slug(r.name), json(r.body, {})])) };
  }
  /** The people who decide about a rule, as the plugin finds them. */
  function officials(ctx, b, depts) {
    const by = b.by && ctx.roles.find(r => r.name.toLowerCase() === b.by.toLowerCase()), out = new Set();
    const of = f => ctx.roles.filter(r => r.name !== 'Citizen' && f(r)).forEach(r => r.holders.forEach(x => out.add(x)));
    if (by) of(r => r === by);
    else {
      for (const d of depts.filter(d => d.jurisdictions.split(',').includes(b.area))) of(r => r.department === d.name || r.name === d.head_role);
      if (b.area === 'immigration') of(r => r.perms.includes('IMMIGRATION') || r.perms.includes('REGISTRAR'));
    }
    if (!out.size) of(r => r.name === ctx.settings.sovereign_role);
    return out;
  }
  const departments = ctx => q('SELECT * FROM gov_departments WHERE nation_id=?', [ctx.n.id]);
  const inDepartment = (ctx, depts, me) => ctx.roles.some(r => r.name !== 'Citizen' && r.holders.includes(me) && depts.some(d => r.department === d.name || r.name === d.head_role));
  const runsOne = (ctx, depts, me) => ctx.roles.some(r => r.name !== 'Citizen' && r.holders.includes(me) && depts.some(d => r.name === d.head_role || (r.department === d.name && r.perms.includes('SET_POLICY'))));
  const isWriter = (ctx, depts, me) => Boolean(me) && ctx.settings.custom_rules !== 'false' && (ctx.p.has('PROPOSE') || ctx.p.has('AMEND') || runsOne(ctx, depts, me));
  const byLaw = b => (b.result || []).some(r => ['citizen', 'office'].includes(r.do));

  /** The rule in words: who can get it, what happens, who decides. */
  function inWords(b, D) {
    if (b.start === 'record') return '<p class="muted small">The game does nothing about this rule by itself. Officials can write down who followed or broke it, and courts can read that.</p>';
    const items = xs => `<ul class="steps">${xs.map(c => c.list ? `<li>${c.any ? 'at least one of these:' : 'all of these:'}${items(c.list)}</li>` : `<li>${esc(c.text)}</li>`).join('')}</ul>`;
    const conds = W.conditions(b, b, D);
    return `${conds.length ? `<h3>${b.start === 'watch' ? 'If' : 'Who can get it'}</h3>${conds.length > 1 ? `<p class="muted small">${b.match === 'any' ? 'At least one of these' : 'All of these'}</p>` : ''}${items(conds)}` : '<p>Anyone can ask.</p>'}
<h3>What happens</h3>${items((b.result || []).map(r => ({ text: W.result(r, D) })))}${W.decision(b).map(t => `<p class="small">${esc(t)}</p>`).join('')}`;
  }
  const noteRow = (n, req) => [`<b>${who(n.player)}</b> ${Number(n.broke) ? '<span class="bad">broke</span>' : '<span class="good">followed</span>'} ${n.name ? `“${esc(n.name)}”` : `§${esc(n.target)}`}<br><span class="small">${esc(n.body)}</span>${n.reply ? `<br><span class="small"><b>Answer:</b> ${esc(n.reply)}</span>` : ''}`,
    `<span class="muted small">${who(n.author)}<br>${new Date(Number(n.at)).toISOString().slice(0, 10)}</span>`, req.user?.uuid === n.player && !n.reply ? fold('Answer', form(req, '/do/rulereply', hid('id', n.id) + label('Your side', input('text', 'required maxlength="500"'), 'grow'), 'Answer'), { cls: 'mini' }) : ''];
  const NOTES = "SELECT t.*, r.name FROM gov_rule_notes t LEFT JOIN gov_rules r ON t.target REGEXP '^[0-9]+$' AND r.id=t.target WHERE t.nation_id=?";
  const noteForm = (req, ctx, target) => form(req, '/do/rulenote', hid('g', ctx.n.grp) + target + label('Player', input('player', 'required maxlength="16"')) + label('They', select('how', [['broke', 'broke it'], ['followed', 'followed it']])) + label('What happened', '<textarea name="text" rows="2" required minlength="5" maxlength="500"></textarea>', 'full'), 'Write it down', 'stack');

  app.get('/n/:g/rules', wrap(async (req, res) => {
    const ctx = await loadNation(req, res); if (!ctx) return;
    const me = req.user?.uuid, g = hid('g', ctx.n.grp), judge = ctx.p.has('JUDGE') || ctx.p.has('APPEALS_JUDGE');
    const [rows, depts, waiting, plain] = await Promise.all([q("SELECT * FROM gov_rules WHERE nation_id=? AND (status IN ('active','ready') OR (status='draft' AND author=?)) ORDER BY name, id", [ctx.n.id, me || '']), departments(ctx),
      q("SELECT rule_id, state, COUNT(*) n FROM gov_rule_cases WHERE nation_id=? AND state IN ('pending','appealed') GROUP BY rule_id, state", [ctx.n.id]), q("SELECT code, heading FROM gov_sections WHERE nation_id=? AND status='active' ORDER BY code", [ctx.n.id])]);
    const staff = me && inDepartment(ctx, depts, me), writer = isWriter(ctx, depts, me), active = rows.filter(r => r.status === 'active').map(r => ({ ...r, b: json(r.body, {}) }));
    const notes = staff || judge ? await q(NOTES + ' ORDER BY t.id DESC LIMIT 30', [ctx.n.id]) : me ? await q(NOTES + ' AND t.player=? ORDER BY t.id DESC LIMIT 30', [ctx.n.id, me]) : [];
    const open = r => { const n = s => waiting.find(w => w.rule_id === r.id && w.state === s)?.n; return [officials(ctx, r.b, depts).has(me) && n('pending') && `<b>${plural(n('pending'), 'request')} to decide</b>`, judge && n('appealed') && `<b>${plural(n('appealed'), 'appeal')}</b>`].filter(Boolean).join('<br>'); };
    const row = r => [`<a href="/rule/${r.id}"><b>${esc(r.name)}</b></a><br><span class="muted small">${esc(word(r.b.area))}</span>`, kindPill(r.b), open(r)];
    const ready = rows.filter(r => r.status === 'ready').map(r => ({ ...r, b: json(r.body, {}) })), drafts = rows.filter(r => r.status === 'draft');
    res.send(page(req, `Rules of ${ctx.n.grp}`, `<div class="cols"><div>${ctx.settings.custom_rules === 'false' ? card('Rules', none('The constitution does not allow custom rules here.')) : card('Rules', table(null, active.map(row), 'This nation has not made any rules of its own yet.'))}
${ready.length ? card('Finished, not in force', table(null, ready.map(row))) : ''}${drafts.length ? card('Your drafts', table(null, drafts.map(r => [`<a href="/rule/${r.id}/edit"><b>${esc(r.name)}</b></a>`, `<a href="/rule/${r.id}/edit">Edit</a>`]))) : ''}
${notes.length || staff ? card(staff || judge ? 'Who followed and broke the rules' : 'Notes about you', table(null, notes.map(n => noteRow(n, req)), 'Nothing written down yet.')) : ''}</div>
<aside>${writer ? card('Write a rule', form(req, '/do/newrule', g + label('Start from', select('from', TEMPLATES.map(([k, l]) => [k || 'empty', l]))), 'Write it', 'stack') + '<p class="hint">Made from forms, conditions and results. It does nothing until a law or its department starts it.</p>') : ''}
${me ? card('Statistics', `<form action="${N(ctx.n.grp)}/statistics" class="stack">${label('Player', input('player', `required maxlength="16" value="${esc(req.user.name)}"`))}<button class="plain">Look up</button></form><p class="hint">What is counted about someone here, which rules can use. Time counts on the nation's registered land, since tracking began.</p>`) : ''}
${staff ? card('Write down what happened', noteForm(req, ctx, label('Rule or law', select('target', active.map(r => [r.id, r.name]).concat(plain.map(s => [s.code, `§${s.code} ${word(s.heading)}`])), { ph: 'Choose' }))) + '<p class="hint">For rules the game cannot check. It has no effect by itself; the player is told and can answer.</p>') : ''}</aside></div>`, ctx));
  }));

  app.get('/n/:g/statistics', wrap(async (req, res) => {
    if (!needUser(req, res)) return;
    const ctx = await loadNation(req, res); if (!ctx) return;
    const player = tok(req.query.player || req.user.name), reply = await act(req.user, `rule stats ${ctx.n.grp} ${player}`, null, req.real);
    const rows = String(reply.response || '').split('\n').slice(1).map(l => l.match(/^(.*): (.+)$/)).filter(Boolean);
    res.send(page(req, `Statistics: ${player}`, card(`${esc(player)} in ${esc(ctx.n.grp)}`, (reply.status === 'done' && Number(reply.ok) && rows.length ? table(null, rows.map(([, k, v]) => [esc(k), `<b>${esc(W.cap(v))}</b>`])) : none(words.outcome(reply, meta.perms).text))
      + `<p class="hint">A day counts as active after ${esc(ctx.settings.activity_minutes || 10)} minutes on this nation's registered land. Standing idle does not count. Nothing is known from before tracking began. <a href="${N(ctx.n.grp)}/rules">Back to the rules</a></p>`, { cls: 'narrow' }), ctx, '/rules'));
  }));

  const STATES = { pending: 'Waiting', granted: 'Accepted', refused: 'Refused', final: 'Refused, appeal lost', appealed: 'Appealed', withdrawn: 'Withdrawn', closed: 'Closed', noted: 'Noted' };
  app.get('/rule/:id', wrap(async (req, res) => {
    const r = await one('SELECT r.*, n.grp FROM gov_rules r JOIN gov_nations n ON n.id=r.nation_id WHERE r.id=?', [Number(req.params.id) || 0]), me = req.user?.uuid;
    if (!r || (r.status === 'draft' && r.author !== me)) return missing(req, res, 'rule');
    if (r.status === 'draft') return res.redirect(`/rule/${r.id}/edit`);
    const ctx = await nationCtx(r.grp);
    ctx.p = await powers(ctx, req.user);
    const b = json(r.body, {}), [D, depts, all, versions] = await Promise.all([known(ctx), departments(ctx), q('SELECT x.*, r.body FROM gov_rule_cases x JOIN gov_rules r ON r.id=x.rule_id WHERE x.nation_id=? AND r.name=? ORDER BY x.id', [ctx.n.id, r.name]),
      q("SELECT id, status, started, ended FROM gov_rules WHERE nation_id=? AND name=? AND status<>'draft' AND id<>? ORDER BY id DESC", [ctx.n.id, r.name, r.id])]);
    const replaced = r.replaces && await one("SELECT origin FROM gov_rules WHERE id=? AND status='active'", [r.replaces]);
    const judge = ctx.p.has('JUDGE') || ctx.p.has('APPEALS_JUDGE'), chief = officials(ctx, b, depts).has(me), staff = me && inDepartment(ctx, depts, me), active = r.status === 'active', request = b.start === 'request';
    const mine = all.filter(x => x.player === me), waits = mine.find(x => ['pending', 'appealed'].includes(x.state));
    // Asking "do I qualify?" runs the plugin's own check, so the page never guesses.
    let check = '';
    if (req.query.check && me && active && request) {
      const reply = await act(req.user, `rule check ${r.id}`, null, req.real), lines = String(reply.response || '').split('\n');
      check = !Number(reply.ok) ? `<p class="err">${esc(words.outcome(reply, meta.perms).text)}</p>` : lines.length === 1 ? '<p class="met">✓ You meet every condition that does not depend on your answers.</p>' : `<p><b>Still missing</b></p><ul class="steps">${lines.slice(1).map(l => `<li>${esc(l.replace(/^- /, ''))}</li>`).join('')}</ul>`;
    }
    const time = t => Number(t) ? new Date(Number(t)).toISOString().slice(0, 10) : '';
    const answers = x => { const f = json(x.body, {}).form || [], a = json(x.answers, []); return a.map((v, i) => `<p class="small"><span class="muted">${esc(f[i]?.q || 'Question ' + (i + 1))}</span><br>${esc(f[i]?.type === 'yesno' ? W.cap(v) : v)}</p>`).join(''); };
    const story = x => `${x.reason ? `<p class="small"><b>${x.state === 'granted' && !x.ruling ? 'Note' : 'Why'}:</b> ${esc(x.reason)}${x.decided_by ? ` <span class="muted">${who(x.decided_by)}</span>` : ''}</p>` : ''}${x.appeal ? `<p class="small"><b>Appeal:</b> ${esc(x.appeal)}</p>` : ''}${x.ruling ? `<p class="small"><b>Ruling:</b> ${esc(x.ruling)} <span class="muted">${who(x.judge)}</span></p>` : ''}`;
    const reasoned = (what, id, title, text, cls = '') => form(req, '/do/withreason', hid('do', what) + hid('id', id) + label(text, input('reason', 'required minlength="5" maxlength="500"'), 'grow'), title, cls);
    const title = x => `<b>${who(x.player)}</b> <span class="muted small">asked ${time(x.created)}${Number(x.due) && x.state === 'pending' ? ` · decide by ${time(x.due)}` : ''}</span>`;
    const todo = chief ? all.filter(x => x.state === 'pending' && x.player !== me) : [], appeals = judge ? all.filter(x => x.state === 'appealed' && x.player !== me && x.decided_by !== me) : [];
    // Responses can be narrowed: whose, with what outcome, and only the first or latest of each person.
    const f = { who: tok(req.query.who).toLowerCase(), state: STATES[req.query.state] ? req.query.state : '', pick: ['first', 'latest'].includes(req.query.pick) ? req.query.pick : '' };
    let found = all.filter(x => (!f.state || x.state === f.state || (f.state === 'refused' && x.state === 'final')) && (!f.who || h.name(x.player).toLowerCase().includes(f.who)));
    if (f.pick) { const per = new Map(); for (const x of found) if (f.pick === 'latest' || !per.has(x.player)) per.set(x.player, x); found = [...per.values()]; }
    const desk = active || r.status === 'ready' ? (active ? r.origin === 'law' : byLaw(b) || replaced?.origin === 'law') ? (ctx.p.has('AMEND') ? { hid: hid('via', 'direct'), label: '' } : ctx.p.has('PROPOSE') ? { hid: hid('via', 'vote'), label: '', vote: true } : null) : await lawDesk(ctx, me, b.area, 'rules') : null;
    const notes = await q(NOTES + ' AND t.target=? ORDER BY t.id DESC LIMIT 30', [ctx.n.id, String(r.id)]), seen = notes.filter(n => staff || judge || n.player === me);
    const ask = !request || !active ? '' : !me ? card('Ask for it', '<p><a href="/login">Sign in</a> to use this form.</p>') : waits ? card('Your request', `<p><b>${waits.state === 'appealed' ? 'A judge will decide about your appeal.' : 'Waiting for a decision.'}</b> <span class="muted">Asked ${time(waits.created)}${Number(waits.due) ? `, decision due ${time(waits.due)}` : ''}</span></p>${answers(waits)}${story(waits)}${waits.state === 'pending' ? cmd(req, `rule withdraw ${waits.id}`, 'Withdraw it', 'plain') : ''}`, { cls: 'callout' })
      : card('Ask for it', `${check}${form(req, '/do/ruleapply', hid('id', r.id) + hid('count', (b.form || []).length) + (b.form || []).map((x, i) => label(x.q, x.type === 'yesno' ? select('a' + i, [['yes', 'Yes'], ['no', 'No']], { ph: 'Choose' }) : x.type === 'choice' ? select('a' + i, x.options, { ph: 'Choose' }) : x.type === 'number' ? input('a' + i, 'type="number" min="0" max="999999999" step="1" required') : `<textarea name="a${i}" rows="3" maxlength="600" required></textarea>`)).join(''), 'Ask for it', 'stack')}${check ? '' : `<p class="hint"><a href="/rule/${r.id}?check=1">Check if I meet the conditions</a></p>`}`);
    res.send(page(req, `${r.name}: ${ctx.n.grp}`, `<header class="billhead"><h1>${esc(r.name)}</h1><p class="muted">${kindPill(b)} ${pill(active ? 'in force' : r.status === 'ready' ? 'not started' : 'ended')} ${esc(word(b.area))} · written by ${who(r.author)}${active && r.started ? ` · since ${time(r.started)}${r.origin === 'department' ? ', started by its department' : ''}` : ''}</p></header>
<div class="cols"><div>${todo.length ? card('Requests to decide', todo.map(x => `<div class="vote"><p>${title(x)}</p>${answers(x)}<div class="row">${form(req, '/do/ruleapprove', hid('id', x.id) + label('Note, if any', input('note', 'maxlength="500"')), 'Accept')}</div>${fold('Refuse', reasoned('rule refuse', x.id, 'Refuse', 'Reason they will read', 'danger'), { id: 'refuse-' + x.id })}</div>`).join(''), { cls: 'callout' }) : ''}
${appeals.length ? card('Appeals to decide', appeals.map(x => `<div class="vote"><p>${title(x)}</p>${answers(x)}${story(x)}${form(req, '/do/ruledecide', hid('id', x.id) + label('Decision', select('choice', [['uphold', 'The refusal stands'], ['grant', 'Accept the request']])) + label('Reason', input('reason', 'required minlength="5" maxlength="500"'), 'grow'), 'Decide')}</div>`).join(''), { cls: 'callout' }) : ''}
${card('The rule', `${b.about ? `<p class="preamble-plain">${prose(b.about)}</p>` : ''}${inWords(b, D)}`)}${ask}
${mine.some(x => x !== waits) ? card('Your earlier requests', mine.filter(x => x !== waits).reverse().map(x => `<div class="vote"><p>${pill(STATES[x.state] || x.state)} <span class="muted small">${time(x.created)}</span></p>${story(x)}${x.state === 'refused' && Number(b.appeal) && Date.now() < Number(x.decided) + b.appeal * 864e5 ? fold('Appeal to a judge', reasoned('rule appeal', x.id, 'Appeal', 'Why the refusal is wrong'), { id: 'appeal-' + x.id }) : ''}</div>`).join('')) : ''}
${chief && all.length ? card(request ? 'All responses' : 'When it happened', `<form class="finder">${label('Player', input('who', `value="${esc(req.query.who || '')}" maxlength="16" placeholder="Anyone"`))}${label('Outcome', `<select name="state">${options([['', 'Any'], ...['granted', 'refused', 'pending', 'appealed', 'withdrawn', 'closed', 'noted'].map(k => [k, STATES[k]])], f.state)}</select>`)}${label('Show', `<select name="pick">${options([['', 'Every response'], ['first', 'The first of each person'], ['latest', 'The latest of each person']], f.pick)}</select>`)}<button class="plain">Filter</button></form>`
      + table(null, found.slice(-100).reverse().map(x => [`${who(x.player)} <span class="muted small">${time(x.created)}</span>`, pill(STATES[x.state] || x.state), fold('Read', (answers(x) + story(x)) || none('No answers.'), { cls: 'mini' })]), 'No response matches.')) : ''}</div>
<aside>${desk ? card(active ? 'End this rule' : 'Start this rule', form(req, '/do/ruleset', hid('g', ctx.n.grp) + hid('id', r.id) + hid('area', b.area) + hid('on', active ? 'off' : 'on') + desk.hid, desk.vote ? (active ? 'Put ending it to a vote' : 'Put it to a vote') : active ? 'End it' : 'Start it', active ? 'danger' : '') + `<p class="hint">${active ? 'Requests that are still waiting are closed.' + (r.origin === 'law' ? ' A law started it, so only a law can end it.' : '') : byLaw(b) ? 'It gives citizenship or a title, so only a law can start it.' : replaced?.origin === 'law' ? 'It replaces a rule that a law started, so only a law can start it.' : ''}${desk.vote ? '' : ' It takes effect at once.'} It can also be a change in a bill.</p>`) : r.status === 'ready' ? card('Not in force', none('It starts when a law or its department starts it.')) : ''}
${isWriter(ctx, depts, me) ? card('Change it', form(req, '/do/newrule', hid('g', ctx.n.grp) + hid('copy', r.id), 'Make a changed copy', 'one plain') + '<p class="hint">When the copy starts, it takes the place of this one.</p>') : ''}
${r.status === 'ready' && r.author === me ? cmd(req, `rule drop ${r.id}`, 'Set this rule aside', 'quiet') : ''}
${seen.length || (staff && active) ? card('Who followed and broke it', table(null, seen.map(n => noteRow({ ...n, name: r.name }, req)), 'Nothing written down yet.') + (staff && active ? fold('Write down what happened', noteForm(req, ctx, hid('target', r.id)), { id: 'note' }) : '')) : ''}
${versions.length ? card('Other versions', `<ul class="list">${versions.map(v => `<li><a href="/rule/${v.id}">${v.status === 'active' ? 'In force' : v.status === 'ready' ? 'Not started' : 'Ended'}${v.started ? `, from ${time(v.started)}` : ''}</a></li>`).join('')}</ul>`) : ''}</aside></div>`, ctx, '/rules'));
  }));

  // ---------------------------------------------------------------- writing one
  const answer = (req, res, r) => req.get('X-CivGov') ? res.json(r) : r.ok ? res.redirect(r.go) : res.status(400).send(page(req, 'Not saved', card('Not saved', none(r.text))));
  app.post('/do/newrule', wrap(async (req, res) => {
    if (!needUser(req, res)) return;
    const ctx = await nationCtx(tok(req.body.g)), refuse = text => answer(req, res, { ok: false, text });
    if (!ctx) return refuse('There is no such nation.');
    ctx.p = await powers(ctx, req.user);
    if (!isWriter(ctx, await departments(ctx), req.user.uuid)) return refuse('Only people who can propose laws or who run a department write rules.');
    const count = await one("SELECT COUNT(*) n FROM gov_rules WHERE nation_id=? AND author=? AND status='draft'", [ctx.n.id, req.user.uuid]);
    if (Number(count?.n) >= MOST_DRAFTS) return refuse(`You can keep ${MOST_DRAFTS} drafts at once. Delete one first.`);
    const old = req.body.copy && await one("SELECT * FROM gov_rules WHERE id=? AND nation_id=? AND status<>'draft'", [Number(req.body.copy) || 0, ctx.n.id]);
    const doc = old ? json(old.body, {}) : structuredClone((TEMPLATES.find(([k]) => k && k === req.body.from) || TEMPLATES[0])[2]);
    const [r] = await db.query("INSERT INTO gov_rules (nation_id, author, name, area, draft, replaces) VALUES (?, ?, ?, ?, ?, ?)", [ctx.n.id, req.user.uuid, doc.name || 'New rule', doc.area || '', JSON.stringify(doc), old && old.status !== 'ended' ? old.id : null]);
    answer(req, res, { ok: true, text: 'Draft started. Change anything you like.', go: `/rule/${r.insertId}/edit` });
  }));
  const draftOf = req => one("SELECT r.*, n.grp FROM gov_rules r JOIN gov_nations n ON n.id=r.nation_id WHERE r.id=? AND r.author=?", [Number(req.params.id) || 0, req.user.uuid]);
  app.get('/rule/:id/edit', wrap(async (req, res) => {
    if (!needUser(req, res)) return;
    const r = await draftOf(req);
    if (!r) return missing(req, res, 'rule');
    if (r.status !== 'draft') return res.redirect('/rule/' + r.id);
    const ctx = await nationCtx(r.grp);
    ctx.p = await powers(ctx, req.user);
    const data = { id: r.id, rev: r.rev, doc: json(r.draft, {}), areas: meta.jurisdictions || [], ...await known(ctx),
      offices: ctx.roles.filter(x => x.name !== 'Citizen').map(x => ({ name: x.name, powers: x.perms.length > 0 || x.appointed_by === 'ELECTION' || x.name === ctx.settings.sovereign_role })) };
    res.send(page(req, `Rule: ${r.name}`, `<div class="pagetitle"><h1>A rule for ${esc(ctx.n.grp)}</h1></div><div class="cols"><div id="rule"><noscript>The editor needs JavaScript.</noscript></div>
<aside class="sticky">${card('', '<div id="rule-save"></div>', { cls: 'callout' })}${card('In words', '<div id="rule-words"></div>')}${form(req, `/rule/${r.id}/delete`, '', 'Delete this draft', 'one quiet')}</aside></div>
<script type="application/json" id="rule-data">${seal(data)}</script><script src="/static/rulewords.js" defer></script><script src="/static/rule.js" defer></script>`, ctx, '/rules'));
  }));
  app.post('/rule/:id/save', require('express').json({ limit: '200kb' }), wrap(async (req, res) => {
    if (!needUser(req, res)) return;
    const { rev, doc } = req.body || {}, refuse = text => res.json({ ok: false, text }), r = await draftOf(req);
    if (!r || r.status !== 'draft') return refuse(r ? 'This rule is finished, so it can no longer be changed. Make a changed copy.' : 'This draft was deleted.');
    const text = doc && typeof doc === 'object' && !Array.isArray(doc) && JSON.stringify(doc);
    if (!text || text.length > MOST_TEXT) return refuse(text ? 'This rule is too long.' : 'This rule could not be read. Reload the page and try again.');
    const [done] = await db.query("UPDATE gov_rules SET name=?, area=?, draft=?, rev=rev+1 WHERE id=? AND rev=? AND status='draft'", [line(doc.name).slice(0, 48) || 'New rule', tok(doc.area).slice(0, 16), text, r.id, Number(rev) || 0]);
    if (!done.affectedRows) return refuse('It was saved from another window since you opened it. Reload the page to see that version.');
    res.json({ ok: true, rev: Number(rev) + 1 });
  }));
  app.post('/rule/:id/ready', wrap(async (req, res) => {
    if (!needUser(req, res)) return;
    const r = await draftOf(req);
    if (!r) return res.json({ ok: false, detail: ['This draft was deleted.'] });
    const reply = await act(req.user, `rule ready ${r.id}`, null, req.real);
    if (reply.status !== 'done') return res.json({ ok: false, detail: [words.outcome(reply).text] });
    res.json(Number(reply.ok) ? { ok: true, go: '/rule/' + r.id } : { ok: false, detail: String(reply.response || '').split('\n').filter(Boolean) });
  }));
  app.post('/rule/:id/delete', wrap(async (req, res) => {
    if (!needUser(req, res)) return;
    const r = await draftOf(req);
    if (!r || r.status !== 'draft') return answer(req, res, { ok: false, text: 'That is not a draft of yours.' });
    await q("DELETE FROM gov_rules WHERE id=? AND author=? AND status='draft'", [r.id, req.user.uuid]);
    answer(req, res, { ok: true, text: 'Draft deleted.', go: N(r.grp) + '/rules' });
  }));

  // ---------------------------------------------------------------- using one
  app.post('/do/ruleapply', actRoute(async r => {
    const n = Math.min(12, Number(r.body.count) || 0), given = Array.from({ length: n }, (_, i) => line(r.body['a' + i]).slice(0, 600)), text = JSON.stringify(given);
    return tok(r.body.id) && given.every(Boolean) && text.length <= 1900 ? `rule apply ${tok(r.body.id)} ${text}` : null;
  }));
  app.post('/do/ruleapprove', actRoute(async r => tok(r.body.id) ? `rule approve ${tok(r.body.id)} ${line(r.body.note)}`.trim() : null));
  app.post('/do/ruledecide', actRoute(async r => ['uphold', 'grant'].includes(r.body.choice) && line(r.body.reason) ? `rule decide ${tok(r.body.id)} ${r.body.choice} ${line(r.body.reason)}` : null));
  app.post('/do/rulenote', actRoute(async r => tok(r.body.target) && tok(r.body.player) && line(r.body.text) && ['followed', 'broke'].includes(r.body.how) ? `rule note ${tok(r.body.g)} ${tok(r.body.target)} ${tok(r.body.player)} ${r.body.how} ${line(r.body.text)}` : null));
  app.post('/do/rulereply', actRoute(async r => line(r.body.text) ? `rule reply ${tok(r.body.id)} ${line(r.body.text)}` : null));
  app.post('/do/ruleset', actRoute(async r => {
    const id = tok(r.body.id), on = r.body.on === 'on';
    return !/^\d+$/.test(id) ? null : r.body.via === 'vote' ? `leg propose ${tok(r.body.g)} ruleset ${tok(r.body.area)}.${id} ${on ? 'on' : 'off'}` : `rule ${on ? 'start' : 'stop'} ${id}`;
  }));
  return { TEMPLATES };
};
