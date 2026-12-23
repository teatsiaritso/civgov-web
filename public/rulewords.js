// Custom rules in plain words, for the pages (server) and the editor (browser). It must say what the plugin does:
// Rules.java, Records.java and Stats.java decide, and publish the statistics and kinds of records listed here.
(function (root, make) { if (typeof module === 'object') module.exports = make(); else root.ruleWords = make(); })(this, () => {
  const nice = s => String(s ?? '').replaceAll('_', ' ').trim(), low = s => s ? s[0].toLowerCase() + s.slice(1) : s, cap = s => s ? s[0].toUpperCase() + s.slice(1) : s;
  const slug = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_|_$/g, '');
  const plural = (n, w) => `${n} ${w}${String(n) === '1' ? '' : 's'}`;
  const LEVELS = { none: 'no permit', visitor: 'a visitor\'s permit', work: 'a work permit', resident: 'a residence permit', citizen: 'citizenship' };
  const PICKS = { latest: 'The latest', first: 'The first', any: 'At least one', every: 'Every one', count: 'How many' };
  const TIMED = ['days_here', 'minutes_here', 'hours_online'];
  const STARTS = { request: 'People ask for it with a form', watch: 'The game checks it by itself', record: 'It is only written down' };
  const DOES = { status: 'Give a permit', citizen: 'Make them a citizen', office: 'Give a title', fee: 'Charge money', notify: 'Send them a notice', tell: 'Tell the officials', record: 'Only add it to the record' };

  /** Which label a rule carries: who makes it happen. */
  const label = b => b.start === 'record' ? 'On record only' : b.start === 'watch' || b.decide === 'auto' ? 'Automatic' : 'Decided by an official';

  /** What a condition compares: { type, title, options }. Type is number, level, yesno, choice, text, flag, state or word. */
  function subject(c, b, D) {
    const v = c.v || '';
    let m = v.match(/^answer\.(\d+)$/);
    if (m) { const q = (b.form || [])[m[1]]; return q && { type: q.type, title: `“${q.q}”`, options: q.options }; }
    if (v === 'from') {
      const form = /^form:/.test(c.src || ''), s = D.records?.[form ? 'form' : c.src], other = form && (slug(b.name) === c.src.slice(5) ? b : D.others?.[c.src.slice(5)]);
      if (!s || (form && !other)) return null;
      const what = form ? `request under “${other.name}”` : s.label;
      if (c.pick === 'count') return { type: 'number', title: '', what, states: s.states };
      const q = form && /^q:/.test(c.f || '') && (other.form || []).find(x => slug(x.q) === c.f.slice(2));
      const f = q ? { type: q.type, title: `answer to “${q.q}”`, options: q.options } : c.f === 'state' ? { type: 'state', title: 'outcome', options: Object.keys(s.states) } : s.fields[c.f] && { type: s.fields[c.f][1], title: low(s.fields[c.f][0]) };
      return f && { ...f, what, states: s.states };
    }
    if ((m = v.match(/^(accepted|office)\.(.+)$/))) return { type: 'flag', title: m[1] === 'office' ? `holds the office of ${nice(m[2])}` : `was accepted under “${D.others?.[m[2]]?.name || cap(nice(m[2]))}”` };
    const s = (D.stats || []).find(x => x[0] === v);
    return s && { type: v === 'status' ? 'level' : 'number', title: s[1], unit: s[2] };
  }

  const OPS = { '>=': 'at least', '<=': 'at most', '=': 'exactly', '!=': 'not' };
  const over = o => !o ? '' : o === 'permit' ? ' since the present permit began' : o === 'citizen' ? ' since becoming a citizen' : o.startsWith('last') ? ` in the last ${o.slice(5)} days` : ` in their first ${o.slice(6)} days here`;
  function condition(c, b, D) {
    const s = subject(c, b, D);
    if (!s) return 'a condition that is not finished';
    const number = s.type === 'number' || s.type === 'level', x = s.type === 'level' ? LEVELS[c.x] || c.x : s.type === 'state' ? (s.states[c.x] || nice(c.x)).toLowerCase() : c.x || '…';
    if (s.type === 'flag') return `${(c.x === 'yes') === (c.op !== '!=') ? '' : 'not: '}${s.title}`;
    const must = `${number || c.op === '!=' ? (s.type === 'level' && c.op === '=' ? '' : OPS[c.op] || '') + ' ' : ''}${/^[\d.]+$/.test(x) || !number || s.type === 'level' ? x : `(${nice(x)})`}`.trim();
    if (c.v === 'from') {
      const which = `${s.what}${c.state ? ` that was ${(s.states[c.state] || '').toLowerCase()}` : ''}${Number(c.within) ? ` in the last ${c.within} days` : ''}`;
      return c.pick === 'count' ? `how many times: ${which}: ${must}` : `${low(PICKS[c.pick] || '…')} ${which}: ${s.title} is ${must}${c.none === 'yes' ? ' (or there is none)' : ''}`;
    }
    return /^answer/.test(c.v) ? `${s.title} is answered ${must}` : `${low(s.title)}${over(c.over)}: ${must}${s.unit === 'days' && !/days/i.test(s.title) ? ' days' : ''}`;
  }
  /** The conditions as [{ text }] and [{ any, list }] for groups. */
  const conditions = (g, b, D) => (g.when || []).map(c => c.when ? { any: c.match === 'any', list: conditions(c, b, D) } : { text: condition(c, b, D) });

  const amount = (x, D) => /^\d+$/.test(x || '') ? `${x} ${D.currency || ''}`.trim() : `${nice(x || '…')} ${D.currency || ''}`.trim();
  function result(r, D) {
    switch (r.do) {
      case 'status': return `They get ${LEVELS[r.level] || 'a permit'}${Number(r.days) ? ` for ${plural(r.days, 'day')}` : ', for the usual time'}${r.fee && r.fee !== '0' ? `, once they pay ${amount(r.fee, D)}` : ''}`;
      case 'citizen': return 'They become a citizen';
      case 'office': return `They get the title of ${nice(r.role) || '…'}`;
      case 'fee': return `They owe ${amount(r.amount, D)}`;
      case 'notify': return `They get a notice: “${r.text || '…'}”`;
      case 'tell': return `The officials are told: “${r.text || '…'}”`;
      case 'record': return 'It is added to the record';
      default: return '…';
    }
  }
  /** How a request is decided, as sentences. */
  function decision(b) {
    if (b.start === 'watch') return [`Checked every ten minutes for people who are online and here, or have a permit or citizenship. It happens at most once in ${plural(Number(b.again) || 7, 'day')} for each person.`];
    if (b.start !== 'request') return [];
    const by = b.by ? `the ${nice(b.by)}` : 'an official of the department', out = [];
    out.push(b.decide === 'auto' ? 'It happens at once, without anybody deciding.' : `${cap(by)} decides${Number(b.within) ? ` within ${plural(b.within, 'day')}` : ''}. A refusal needs a written reason.`);
    if (b.decide !== 'auto' && Number(b.within)) out.push(b.missed === 'approve' ? 'If nobody decides in time, it is granted.' : b.missed === 'refuse' ? 'If nobody decides in time, it is refused.' : 'If nobody decides in time, they and the head of state are reminded every day.');
    if (b.decide !== 'auto') out.push(Number(b.appeal) ? `A refusal can be appealed to a judge for ${plural(b.appeal, 'day')}.` : 'A refusal cannot be appealed.');
    if (Number(b.again)) out.push(`After a refusal one can ask again in ${plural(b.again, 'day')}.`);
    return out;
  }
  return { slug, nice, cap, label, subject, condition, conditions, result, decision, LEVELS, PICKS, TIMED, STARTS, DOES };
});
