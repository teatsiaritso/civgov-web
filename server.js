// CivGov website: the public face of the Government plugin.
//
// Everything here is read straight from the plugin's database. Nothing here changes game state directly: every
// action is turned into the same command a player would type, queued in gov_web_requests, and run by the plugin
// as that player, with all of the constitution's rules and permission checks. The one exception is a nation's
// website theme, which only affects how the site looks.
//
// Players never see those commands or their chat replies: words.js turns each result into a plain sentence.
//
// Run: node server.js   (env: PORT, BASE_URL, DB_HOST, DB_PORT, DB_USER, DB_PASS)

const express = require('express');
const mysql = require('mysql2/promise');
const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const words = require('./words');
const { nice, word, rule, change, field: fieldLabel, CIVIC } = words;

const PORT = Number(process.env.PORT || 3000);
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const db = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'mariadb', password: process.env.DB_PASS || 'mariadb',
  database: 'government', dateStrings: true, connectionLimit: 8,
});

const app = express();
app.use(express.urlencoded({ extended: false, limit: '100kb' }));
app.use('/static', express.static(path.join(__dirname, 'public')));


const UPLOAD_TYPES = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'video/mp4': '.mp4', 'video/webm': '.webm', 'application/pdf': '.pdf' };
const upload = multer({
  storage: multer.diskStorage({
    destination: path.join(__dirname, 'uploads'),
    filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex') + UPLOAD_TYPES[file.mimetype]),
  }),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, Boolean(UPLOAD_TYPES[file.mimetype])),
});

// ------------------------------------------------------------------ helpers

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const tok = s => String(s ?? '').replace(/\s+/g, '');                 // one command word
const line = s => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();     // free text on one line
const under = s => line(s).replace(/\s+/g, '_');                       // a name with spaces, as one command word
const list = v => [].concat(v ?? []).map(tok).filter(Boolean).join(',');
const q = async (sql, params = []) => (await db.query(sql, params))[0];
const one = async (sql, params = []) => (await q(sql, params))[0];
const date = d => d ? String(d).slice(0, 16) : '-';
/** A time from the database, which keeps UTC, in milliseconds; and back to the way the database writes it. */
const msOf = d => Date.parse(String(d).replace(' ', 'T') + 'Z'), dbTime = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const day = d => d ? String(d).slice(0, 10) : '-';
const N = g => '/n/' + encodeURIComponent(g);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

let names = new Map();
async function loadNames() {
  try { names = new Map((await q('SELECT uuid, name FROM gov_names')).map(r => [r.uuid, r.name])); } catch (e) { /* plugin not migrated yet */ }
}
if (require.main === module) setInterval(loadNames, 30_000);
const name = u => u ? (names.get(u) || String(u).slice(0, 8)) : 'nobody';
const NOBODY = '00000000-0000-0000-0000-000000000000';
const who = u => u === NOBODY ? '<span class="muted">nobody</span>' : u ? esc(name(u)) : '<span class="muted">nobody</span>';

let meta = {};
async function loadMeta() {
  try { for (const r of await q('SELECT k, v FROM gov_meta')) meta[r.k] = JSON.parse(r.v); } catch (e) { /* not yet */ }
}
if (require.main === module) setInterval(loadMeta, 60_000);

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

app.use(async (req, res, next) => {
  const token = parseCookies(req).civgov;
  if (token) {
    const s = await one('SELECT player, name FROM gov_web_sessions WHERE token=? AND expires > NOW()', [token]).catch(() => null);
    if (s) req.user = { uuid: s.player, name: s.name };
  }
  next();
});

// Demo nations: their operator can browse and act as any of their citizens (personas). The plugin runs persona
// actions as that citizen, fenced to the demo nation.
app.use(async (req, res, next) => {
  if (!req.user) return next();
  try {
    const demos = await q('SELECT d.nation_id, n.grp FROM gov_demo d JOIN gov_nations n ON n.id=d.nation_id WHERE d.operator=?', [req.user.uuid]);
    if (demos.length) {
      req.personas = await q(`SELECT p.player, p.name, n.grp, (SELECT GROUP_CONCAT(h.role ORDER BY h.role SEPARATOR ', ') FROM gov_role_holders h
        WHERE h.nation_id=p.nation_id AND h.player=p.player) roles FROM gov_demo_personas p JOIN gov_nations n ON n.id=p.nation_id
        WHERE p.nation_id IN (?) ORDER BY roles IS NULL, roles, p.name`, [demos.map(d => d.nation_id)]);
      const as = parseCookies(req).civgov_as;
      const persona = as && req.personas.find(x => x.player === as);
      if (persona) {
        req.real = req.user;
        req.user = { uuid: persona.player, name: persona.name, persona: persona.grp };
      }
    }
  } catch (e) { /* demo tables not migrated yet */ }
  next();
});

/** Requests sent by app.js want JSON: { ok, text, detail?, go? }. Plain form posts get a redirect. */
const scripted = req => Boolean(req.headers && req.headers['x-civgov']);
const wrap = fn => (req, res) => fn(req, res).catch(err => {
  console.error(err);
  if (scripted(req)) return res.status(500).json({ ok: false, text: 'Something went wrong on the website. Try again in a moment.' });
  res.status(500).send(page(req, 'Error', card('Something went wrong', '<p>The website could not load this page. Try again in a moment.</p>')));
});
const needUser = (req, res) => {
  if (req.user) return true;
  if (scripted(req)) res.status(401).json({ ok: false, text: 'You are signed out. Sign in again to do this.', go: '/login' });
  else res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  return false;
};
const local = p => typeof p === 'string' && /^\/(?![\/\\])/.test(p) ? p : '/';

/**
 * Queues a command for the plugin to run as the logged-in player and waits briefly for the reply. Each rendered form
 * carries a one-time request key, so a double click or a resubmitted page queues the command only once.
 */
const requestKey = k => typeof k === 'string' && /^[0-9a-f-]{36}$/.test(k) ? k : null;
const MAX_COMMAND = 2000;
async function act(user, command, key = null, real = null) {
  // Acting as a demo persona: the request is the operator's, run as the persona.
  const by = real || user;
  const r = await db.query('INSERT IGNORE INTO gov_web_requests (player, name, command, request_key, as_player) VALUES (?, ?, ?, ?, ?)',
    [by.uuid, by.name, line(command), requestKey(key), real ? user.uuid : null]);
  let id = r[0].insertId;
  if (!r[0].affectedRows) {
    const prior = await one('SELECT id FROM gov_web_requests WHERE player=? AND request_key=?', [by.uuid, requestKey(key)]);
    if (!prior) throw new Error('The request was not saved');
    id = prior.id;
  }
  let row;
  for (let i = 0; i < 80; i++) {
    row = await one('SELECT * FROM gov_web_requests WHERE id=?', [id]);
    if (row && row.status === 'done') break;
    await new Promise(ok => setTimeout(ok, 125));
  }
  return { ...row, id };
}

/** The key for the i-th command of a form that queues several, so a retry repeats none of them. */
const derived = (key, i) => requestKey(key) && crypto.createHash('sha256').update(key + i).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');

/** A form handler. `build` returns the command to run, several commands to run in order, or null if the form is incomplete. */
function actRoute(build) {
  return wrap(async (req, res) => {
    if (!needUser(req, res)) return;
    const back = local(req.body.back), built = [].concat(await build(req) ?? []);
    const refuse = text => scripted(req) ? res.json({ ok: false, text }) : res.redirect(back);
    if (!built.length) return refuse('Fill in every field, then try again.');
    if (built.some(c => line(c).length > MAX_COMMAND)) return refuse('That text is too long. Split it into shorter parts (about 1,800 characters each).');
    const rows = [];
    for (const [i, command] of built.entries()) rows.push(await act(req.user, command, i ? derived(req.body.rk, i) : req.body.rk, req.real));
    const last = rows[rows.length - 1], results = rows.map(r => words.outcome(r, meta.perms || []));
    const bad = results.filter(r => !r.ok), go = bad.length ? null : words.next(last);
    if (!scripted(req)) return res.redirect((go || back.split('?')[0]) + '?r=' + last.id + (req.body.area && !go ? '&area=' + encodeURIComponent(req.body.area) : ''));
    if (rows.length === 1) return res.json({ ...results[0], go, pending: last.status !== 'done' });
    const done = rows.length - bad.length;
    res.json({ ok: done > 0, text: `${done} of ${rows.length} added.`, detail: bad.map(r => r.text), go: null });
  });
}

// ------------------------------------------------------------------ nation context and permissions

async function nationCtx(group) {
  const n = await one('SELECT * FROM gov_nations WHERE grp=?', [group]);
  if (!n) return null;
  const roles = await q('SELECT * FROM gov_roles WHERE nation_id=? ORDER BY name', [n.id]);
  const perms = await q('SELECT role, perm FROM gov_role_perms WHERE nation_id=?', [n.id]);
  const holders = await q('SELECT role, player FROM gov_role_holders WHERE nation_id=?', [n.id]);
  for (const r of roles) {
    r.perms = perms.filter(p => p.role === r.name).map(p => p.perm);
    r.holders = holders.filter(h => h.role === r.name).map(h => h.player);
  }
  const settings = Object.fromEntries((await q('SELECT k, v FROM gov_settings WHERE nation_id=?', [n.id])).map(s => [s.k, s.v]));
  for (const s of meta.settings || []) if (!(s.key in settings)) settings[s.key] = s.default;
  const theme = await one('SELECT * FROM gov_web_themes WHERE nation_id=?', [n.id]);
  // The wording of bills and votes names custom rules by their number. A finished rule never changes its name.
  for (const r of await q("SELECT id, name FROM gov_rules WHERE nation_id=? AND status<>'draft'", [n.id])) words.ruleNames[r.id] = r.name;
  return { n, roles, settings, theme };
}

async function isCitizen(ctx, uuid) {
  if (!uuid) return false;
  // Being in the group is not enough where the constitution wants people accepted first; the plugin records who was.
  const accepted = Number(ctx.n.ratified) && ctx.settings.citizenship_by_approval !== 'false';
  const r = await one(`SELECT COUNT(*) c FROM namelayer.faction_member fm JOIN namelayer.faction_id f ON f.group_id = fm.group_id
                       WHERE f.group_name = ? AND fm.member_name = ?${accepted ? ' AND EXISTS (SELECT 1 FROM gov_membership m WHERE m.nation_id=? AND m.player=fm.member_name)' : ''}`, [ctx.n.grp, uuid, ...(accepted ? [ctx.n.id] : [])]).catch(() => ({ c: 0 }));
  return r.c > 0;
}

async function powers(ctx, user) {
  const set = new Set();
  if (!user) return set;
  const citizen = await isCitizen(ctx, user.uuid);
  if (!ctx.n.ratified && ctx.n.founder === user.uuid) for (const p of meta.perms || []) set.add(p.key);
  for (const r of ctx.roles) {
    if (r.holders.includes(user.uuid) || (r.name === 'Citizen' && citizen)) r.perms.forEach(p => set.add(p));
  }
  set.citizen = citizen;
  return set;
}

// ------------------------------------------------------------------ building blocks

const FONTS = { serif: 'Georgia, "Times New Roman", serif', palatino: '"Palatino Linotype", Palatino, serif', garamond: 'Garamond, "EB Garamond", serif',
  mono: '"Courier New", monospace', modern: 'system-ui, -apple-system, "Segoe UI", sans-serif', humanist: '"Trebuchet MS", "Gill Sans", sans-serif' };

function themeVars(theme) {
  if (!theme) return '';
  return `--accent:${esc(theme.accent)};--paper:${esc(theme.paper)};--ink:${esc(theme.ink)};--font:${FONTS[theme.font] || FONTS.serif};`;
}

const TABS = [['', 'Overview'], ['/code', 'Laws'], ['/bills', 'Bills'], ['/leg', 'Votes'], ['/court', 'Courts'], ['/elections', 'Elections'], ['/treasury', 'Treasury'],
  ['/land', 'Land'], ['/business', 'Business'], ['/immigration', 'Immigration'], ['/rules', 'Rules'], ['/departments', 'Departments'], ['/services', 'Services'], ['/diplomacy', 'Diplomacy'], ['/war', 'War']];

function page(req, title, body, ctx, tab) {
  const u = req.user, here = req.path === undefined ? '' : decodeURIComponent(req.path);
  const bar = ctx ? `<div class="nation"><div class="wrap"><a class="who" href="${N(ctx.n.grp)}">${ctx.theme?.seal ? `<span class="seal">${esc(ctx.theme.seal)}</span>` : ''}<b>${esc(ctx.n.grp)}</b></a>
<span class="motto">${esc(ctx.theme?.motto || word(ctx.n.gov_type))}${ctx.n.ratified ? '' : ' · draft constitution'}</span>
<nav class="sub" aria-label="${esc(ctx.n.grp)}">${TABS.map(([p, l]) => `<a href="${N(ctx.n.grp)}${p}"${(tab ?? here.slice(3 + ctx.n.grp.length)) === p ? ' class="current" aria-current="page"' : ''}>${l}</a>`).join('')}</nav></div></div>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · CivGov</title><link rel="stylesheet" href="/static/style.css"></head>
<body style="${ctx ? themeVars(ctx.theme) : ''}">
<header class="top"><div class="wrap"><a class="brand" href="/">CivGov</a>
<nav><a href="/">Nations</a><a href="/search?q=bill">Bills</a><a href="/search?q=case">Cases</a></nav>
<form class="search" method="get" action="/search"><input name="q" value="${esc(req.query.q || '')}" placeholder="Search bills, laws and cases" aria-label="Search bills, laws and cases"></form>
<div class="user">${u ? `${personaMenu(req)}<a href="/me">${esc(u.name)}</a><form method="post" action="/logout"><button class="link">Sign out</button></form>` : '<a href="/login">Sign in</a>'}</div></div></header>
${req.real ? `<div class="persona-banner">You are acting as <b>${esc(u.name)}</b> in the demo nation <a href="${N(u.persona)}">${esc(u.persona)}</a>.</div>` : ''}
${bar}<main>${req.flash || ''}${body}</main>
<footer><div class="wrap">CivGov · the public record of player-run governments</div></footer>
<div id="toasts" role="status" aria-live="polite"></div><script src="/static/app.js"></script></body></html>`;
}

const SAID = { uphold: 'Upheld', strike: 'Struck down', affirm: 'Affirmed', reverse: 'Reversed', remand: 'Sent back', awaiting_assent: 'Awaiting assent' };
const pill = s => `<span class="pill ${esc(String(s).replace(/[^a-z_]/gi, ''))}">${esc(SAID[s] || nice(s))}</span>`;
/** A status with its outcome, unless both say the same. */
const pills = (a, b) => pill(a) + (b && (SAID[b] || nice(b)).toLowerCase() !== nice(a) ? ' ' + pill(b) : '');
const card = (title, body, { cls = '', id = '', side = '' } = {}) => `<section class="card ${cls}"${id ? ` id="${id}"` : ''}>${title ? `<h2>${title}${side ? `<span class="side">${side}</span>` : ''}</h2>` : ''}${body}</section>`;
const fold = (label, body, { id = '', open = false, cls = '' } = {}) => body ? `<details class="fold ${cls}"${id ? ` id="${id}"` : ''}${open ? ' open' : ''}><summary>${label}</summary><div>${body}</div></details>` : '';
const none = text => `<p class="muted">${esc(text)}</p>`;
/** A table from rows of cells (already HTML), or a line saying there is nothing. */
const table = (heads, rows, empty = 'Nothing here yet.', cls = '') => rows.length
  ? `<div class="tw"><table class="${cls}">${heads ? `<thead><tr>${heads.map(h => `<th>${h}</th>`).join('')}</tr></thead>` : ''}<tbody>${rows.map(r => Array.isArray(r) ? `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>` : r).join('')}</tbody></table></div>`
  : none(empty);
const facts = pairs => `<dl class="facts">${pairs.filter(Boolean).map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('')}</dl>`;

/** The "act as" menu for operators of demo nations. */
function personaMenu(req) {
  if (!req.personas || !req.personas.length) return '';
  const current = req.real ? req.user.uuid : '';
  const opts = [`<option value="">Yourself (${esc((req.real || req.user).name)})</option>`].concat(req.personas.map(p =>
    `<option value="${esc(p.player)}"${p.player === current ? ' selected' : ''}>${esc(p.name)}: ${esc(nice(p.roles || 'citizen'))}</option>`));
  return `<form method="post" action="/as" class="persona"><select name="as" aria-label="Act as" onchange="this.form.submit()">${opts.join('')}</select>`
    + `<input type="hidden" name="back" value="${esc(req.originalUrl)}"><noscript><button class="link">Switch</button></noscript></form>`;
}

app.post('/as', wrap(async (req, res) => {
  if (!needUser(req, res)) return;
  const back = local(req.body.back);
  const pick = (req.personas || []).find(p => p.player === req.body.as);
  res.set('Set-Cookie', pick ? `civgov_as=${pick.player}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 86400}` : 'civgov_as=; Path=/; Max-Age=0');
  res.redirect(pick && !back.startsWith('/n/') ? N(pick.grp) : back);
}));

const flash = r => `<div class="flash ${r.ok ? 'ok' : 'bad'}" role="status"><b>${esc(r.text)}</b>${r.detail?.length ? `<ul>${r.detail.map(d => `<li>${esc(d)}</li>`).join('')}</ul>` : ''}</div>`;

/** Without scripting, the result of the action that just happened is shown at the top of the page. */
app.use((req, res, next) => {
  if (!req.query.r || !req.user) return next();
  one('SELECT * FROM gov_web_requests WHERE id=? AND player=?', [req.query.r, (req.real || req.user).uuid]).then(r => {
    if (r) req.flash = flash(words.outcome(r, meta.perms || []));
    next();
  }, next);
});

const hid = (n, v) => `<input type="hidden" name="${n}" value="${esc(v)}">`;
const hidden = req => hid('back', req.originalUrl.split('?')[0]) + hid('rk', crypto.randomUUID()) + (req.query.area ? hid('area', req.query.area) : '');
const form = (req, action, inner, label, cls = '') => `<form method="post" action="${action}" class="${cls}">${hidden(req)}${inner}<button>${esc(label)}</button></form>`;
const options = (values, selected) => values.map(v => Array.isArray(v) ? `<option value="${esc(v[0])}"${String(v[0]) === String(selected) ? ' selected' : ''}>${esc(v[1])}</option>`
  : `<option value="${esc(v)}"${String(v) === String(selected) ? ' selected' : ''}>${esc(nice(v))}</option>`).join('');
const cmd = (req, command, label, cls = '') => form(req, '/act', hid('cmd', command), label, 'one ' + cls);
const label = (text, control, cls = '') => `<label class="${cls}"><span>${esc(text)}</span>${control}</label>`;
const select = (n, values, { ph, sel, extra = '' } = {}) => `<select name="${n}" required ${extra}>${ph ? `<option value="">${esc(ph)}</option>` : ''}${options(values, sel)}</select>`;
const input = (n, attrs = '') => `<input name="${n}" ${attrs}>`;
const text = (n, ph, rows = 3, value = '', attrs = 'required') => `<textarea name="${n}" rows="${rows}" placeholder="${esc(ph)}" maxlength="1700" ${attrs}>${esc(value)}</textarea>`;
/** Part of a form shown only while the select called `of` has one of these values; the hidden parts are not sent. */
const when = (of, values, inner, on = false) => `<fieldset data-of="${of}" data-is="${esc([].concat(values).join(' '))}"${on ? '' : ' hidden disabled'}>${inner}</fieldset>`;

app.post('/act', actRoute(async req => req.body.cmd));

const power = key => { const d = (meta.perms || []).find(p => p.key === key)?.description; return d ? d[0].toLowerCase() + d.slice(1).replace(/\s*\(.*\)$/, '') : nice(key).toLowerCase(); };
const sentence = a => esc(change(a, name, power));
/** Log lines and notices: no chat commands, player ids as names, and "case #12" as a link. */
const LINKS = { case: '/case/', bill: '/bill/', proposal: '/proposal/', election: '/election/', treaty: '/treaty/', review: '/review/', incident: '/incident/' };
const prose = s => esc(words.notice(String(s || '').replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, name)))
  .replace(/\b(case|bill|proposal|election|treaty|review|incident) #(\d+)/gi, (m, k, id) => `<a href="${LINKS[k.toLowerCase()]}${id}">${m}</a>`);
/** A line of the public record as a sentence. */
function record(l, titles = {}) {
  const d = String(l.details || ''), vote = /^(PASSED|FAILED)$/.test(l.type) && d.match(/^#(\d+) (\w+) (\S+) ?(.*)$/);
  if (vote) return `${word(l.type)}: <a href="/proposal/${vote[1]}">${titles[vote[3]] && /^(bill|override)$/.test(vote[2]) ? (vote[2] === 'override' ? 'Override the veto of ' : '') + esc(titles[vote[3]]) : sentence({ type: vote[2], arg1: vote[3], arg2: vote[4] })}</a>`;
  if (l.type === 'AMENDED') return esc(d.replace(/^(\S+) = (.*)$/, (m, k, v) => `${rule(k)} set to ${nice(v)}`));
  const lead = { CERTIFIED: 'Election', ELECTION: 'Election', PROPOSED: 'Proposal' }[l.type] || word(l.type);
  return prose((d.startsWith('#') ? lead + ' ' : '') + d.replace(/: (STRIKE|UPHOLD)$/, (m, x) => ': ' + SAID[x.toLowerCase()].toLowerCase()).replace(/\b[a-z]+(?:_[a-z]+)+\b/g, nice).replace(/\b(as|became|left|of|by the) ([A-Z][a-z]+(?:_[A-Za-z]+)+)/g, (m, a, b) => a === 'of' || a === 'by the' ? m : `${a} ${nice(b)}`));
}
const unitOf = ctx => ({ mc_days: 'Minecraft days', hours: 'hours' }[ctx.settings.penalty_unit] || 'days');
const currency = ctx => nice(ctx.settings.fine_currency || 'diamond').toLowerCase().replace(/(diamond|emerald|ingot)$/, '$1s');
const isOffence = s => s.offence == null || Boolean(Number(s.offence));
/** What breaking a section can cost, as short labels. Empty for a rule. */
function penalties(s, ctx) {
  if (!isOffence(s)) return [];
  const range = (a, b) => Number(a) === Number(b) ? `${b}` : `${a}–${b}`;
  return [Number(s.max_days) ? `Prison ${range(s.min_days, s.max_days)} ${unitOf(ctx)}` : 'No prison', Number(s.max_fine) && `Fine ${range(s.min_fine, s.max_fine)} ${currency(ctx)}`,
    s.ticket_fine != null && `Ticket ${s.ticket_fine}`, s.jury === 'required' ? 'Jury required' : s.jury === 'none' && 'Judge only',
    s.convict_percent != null && (s.convict_percent >= 100 ? 'Unanimous jury' : `${s.convict_percent}% to convict`), s.bailable != null && !Number(s.bailable) && 'No bail', s.suspendable != null && !Number(s.suspendable) && 'No suspended sentence', s.offense_class && word(s.offense_class)].filter(Boolean);
}
const chips = xs => xs.length ? `<p class="chips">${xs.map(x => `<span>${esc(x)}</span>`).join('')}</p>` : '';
/** "§5.1 THEFT: GRAND THEFT" as "§5.1 Grand theft". */
const charged = l => esc(String(l).replace(/^(§\S+) [^:]*: (.*)$/, (m, a, b) => `${a} ${word(b)}`));
const lawTitle = s => `§${esc(s.code)} ${esc(word(s.heading))}`;

// ------------------------------------------------------------------ changes to the government (bills and proposals)

/** Everything the change form needs to offer only valid choices. */
async function changeData(ctx, bill) {
  const id = ctx.n.id;
  const [rules, courts, active, depts, planned] = await Promise.all([q("SELECT id, name, area, status FROM gov_rules WHERE nation_id=? AND status IN ('active','ready') ORDER BY name, id", [id]),
    q('SELECT * FROM gov_courts WHERE nation_id=? ORDER BY name', [id]), q("SELECT code, title, heading FROM gov_sections WHERE nation_id=? AND status='active' ORDER BY code", [id]),
    q('SELECT * FROM gov_departments WHERE nation_id=? ORDER BY name', [id]), bill ? q("SELECT arg1 FROM gov_bill_actions WHERE bill_id=? AND type='courtcreate'", [bill]) : []]);
  // A court this bill creates can be set up further by the same bill.
  return { rules, courts: courts.map(c => c.name).concat(planned.map(p => nice(p.arg1))), active, depts: depts.map(d => d.name) };
}

const officeNames = ctx => ctx.roles.map(r => r.name).filter(r => r !== 'Citizen');
const YES_NO = [['true', 'Yes'], ['false', 'No']];

/** The rule picker: app.js swaps the plain field for one that suits the rule and shows its current value. */
function ruleFields(ctx) {
  const all = (meta.settings || []).filter(s => s.key !== 'discord_webhook');
  const main = all.filter(s => !s.key.startsWith('access_')), access = all.filter(s => s.key.startsWith('access_'));
  const data = Object.fromEntries(all.map(s => [s.key, [s.key.startsWith('access_') ? 'access' : s.kind, ctx.settings[s.key], s.description]]));
  return label('Rule', `<select name="key" required data-rules><option value="">Choose a rule</option><optgroup label="Constitution">${options(main.map(s => [s.key, rule(s.key)]))}</optgroup>
<optgroup label="Who may use a service">${options(access.map(s => [s.key, rule(s.key).replace(/^Who may use: /, '')]))}</optgroup></select>`)
    + label('New value', '<span class="value"><input name="value" required></span>') + '<p class="hint" data-hint></p>'
    + `<script type="application/json" data-rule-data>${JSON.stringify({ rules: data, roles: ctx.roles.map(r => r.name) }).replace(/</g, '\\u003c')}</script>`;
}

/** The change picker. `only` limits it to some kinds of change; with one kind there is nothing to pick. */
function changeFields(ctx, d, only) {
  d ||= { courts: [], active: [], depts: [] };
  const roles = ctx.roles.map(r => r.name), offices = officeNames(ctx), perms = (meta.perms || []).map(p => [p.key, p.description]);
  const appointers = [['SOVEREIGN', 'The sovereign appoints'], ['LEGISLATURE', 'The legislature votes'], ['ELECTION', 'Election'], ...offices.map(r => ['ROLE:' + r, `The ${nice(r)} appoints`])];
  const office = (values = offices) => label('Office', select('role', values, { ph: 'Choose an office' }));
  const player = label('Player', input('player', 'required maxlength="16" placeholder="Minecraft name"'));
  const num = (attrs = 'min="0"') => label('New value', input('value', `type="number" ${attrs} required`));
  const entries = o => Object.entries(o);
  const kinds = [
    ['Powers', [['grant', 'Give an office a power', office(roles) + label('Power', select('perm', perms, { ph: 'Choose a power' }), 'grow')],
      ['revoke', 'Take a power away', office(roles) + label('Power', select('perm', perms, { ph: 'Choose a power' }), 'grow')]]],
    ['Offices', [['createrole', 'Create an office', label('Name', input('name', 'required pattern="[A-Za-z][A-Za-z0-9_ ]{1,31}" placeholder="Mayor"')) + label('Filled by', select('appointer', appointers))],
      ['roleset', 'Change an office', office() + label('What changes', select('field', entries(words.OFFICE_FIELDS), { extra: 'data-switch="field"' }))
        + when('field', ['seats', 'term_days', 'max_terms'], num() + '<p class="hint">0 means no limit.</p>', true)
        + when('field', 'term_limit_mode', label('New value', select('value', [['consecutive', 'Terms in a row'], ['lifetime', 'Terms ever served']])))
        + when('field', 'appointed_by', label('New value', select('value', appointers))) + when('field', 'eligible', label('New value', select('value', [['none', 'Anyone'], ...roles.map(r => [r, `Only a ${nice(r)}`])])))
        + when('field', 'remove_on_conviction', label('New value', select('value', YES_NO)))],
      ['deleterole', 'Abolish an office', office()], ['appoint', 'Appoint someone', office() + player], ['remove', 'Remove someone from office', office() + player], ['impeach', 'Impeach an official', office() + player]]],
    ['Constitution and laws', [['amend', 'Amend the constitution', ruleFields(ctx)],
      ['repeal', 'Repeal a law', label('Law', select('code', d.active.map(x => [x.code, `§${x.code} ${word(x.heading)}`]), { ph: 'Choose a law' }), 'grow')]]],
    ['Money', [['salary', 'Set a salary', office() + label('Per payday', input('amount', 'type="number" min="0" required'))],
      ['casepay', 'Pay a bonus for won cases', office() + label('Per win', input('amount', 'type="number" min="0" required placeholder="0 ends it"')) + label('Decided within (days)', input('within', 'type="number" min="0" placeholder="any time"')) + '<label class="check"><input type="checkbox" name="noappeal"> Only if nobody appeals</label>'],
      ['taxset', 'Set a tax', label('Tax', select('key', entries(words.TAX_FIELDS).concat((meta.zones || []).map(z => ['property.rate.' + z, `Property tax rate, ${z} land`])), { extra: 'data-switch="tax"' }))
        + when('tax', 'income.brackets', label('Brackets', input('value', 'required placeholder="0:0, 50:10, 200:20"')) + '<p class="hint">Each pair is an income and the percentage paid above it. Write none to end the tax.</p>', true)
        + when('tax', ['head.amount', 'property.rate', 'business.flat', 'business.revenue_percent', ...(meta.zones || []).map(z => 'property.rate.' + z)], num() + '<p class="hint">0 ends the tax.</p>')
        + when('tax', 'property.method', label('New value', select('value', [['flat', 'The same for every plot'], ['area', 'By area'], ['value', 'By assessed value']])))
        + when('tax', 'period.hours', label('Collect taxes every', input('every', 'type="number" min="0" max="8760" value="1" required')) + label('Unit', select('unit', [['days', 'Days'], ['weeks', 'Weeks'], ['hours', 'Hours']], { sel: 'weeks' })) + `<p class="hint">0 goes back to the constitution's schedule, ${words.every(ctx.settings.tax_period_hours)}.</p>`)
        + when('tax', 'exempt.roles', checks('value', offices))],
      ['rentset', 'Limit rents', label('Limit', select('key', entries(words.RENT_FIELDS).concat((meta.zones || []).map(z => ['rent.max.' + z, words.rentField('rent.max.' + z)])), { extra: 'data-switch="rent"' }))
        + when('rent', ['rent.max', ...(meta.zones || []).map(z => 'rent.max.' + z)], label(`At most, ${currency(ctx)} a week`, input('value', 'type="number" min="0" placeholder="no limit"')), true)
        + when('rent', ['rent.value_percent', 'rent.increase_percent'], label('Percent', input('value', 'type="number" min="0" placeholder="no limit"')))
        + when('rent', ['rent.min_hours', 'rent.notice_hours'], label('Hours', input('value', 'type="number" min="1" max="8760" placeholder="no limit"')))
        + '<p class="hint">Leave it empty to lift the limit. It also binds rents people have already agreed to.</p>']]],
    ['Courts', [['courtcreate', 'Establish a court', label('Name', input('name', 'required maxlength="48" placeholder="District Court"')) + label('Kind', select('ckind', meta.courts || [])) + label('Judges', select('role', offices)) + '<p class="hint">A supreme court has the last word.</p>'],
      ['courtset', 'Change a court', d.courts.length ? label('Court', select('court', d.courts)) + label('What changes', select('field', entries(words.COURT_FIELDS), { extra: 'data-switch="courtfield"' }))
        + when('courtfield', 'priority', num('min="0" max="999"') + '<p class="hint">Of the courts that hear a subject, the lowest number gets the case.</p>', true)
        + when('courtfield', 'appeals_to', label('New value', select('value', [['none', 'Nowhere: its rulings are final'], ...d.courts.map(c => [under(c), c])])))
        + when('courtfield', 'subjects', checks('value', ['criminal', 'civil', 'small_claims', 'tax', 'appeal', 'constitutional']) + '<p class="hint">Leave all unticked to use the usual subjects for its kind.</p>')
        + when('courtfield', 'jury', label('New value', select('value', [['default', 'As the constitution says'], ['always', 'Always'], ['never', 'Never: judge only']])))
        + when('courtfield', 'judge', label('New value', select('value', offices))) + when('courtfield', 'kind', label('New value', select('value', meta.courts || [])))
        + when('courtfield', 'max_damages', num() + '<p class="hint">Suits for more than this go to another court.</p>') + when('courtfield', 'delete', hid('value', 'yes')) : none('There are no courts yet. Establish one first.')]]],
    ['Departments', [['deptcreate', 'Create a department', label('Name', input('name', 'required maxlength="48" placeholder="Treasury"')) + checks('juris', meta.jurisdictions || [], 'Jurisdiction')],
      ['deptset', 'Change a department', d.depts.length ? label('Department', select('dept', d.depts)) + label('What changes', select('field', entries(words.DEPT_FIELDS), { extra: 'data-switch="deptfield"' }))
        + when('deptfield', 'head', label('New value', select('value', [['none', 'Nobody'], ...offices])), true) + when('deptfield', 'jurisdiction', checks('value', meta.jurisdictions || []))
        + when('deptfield', 'policies', label('New value', select('value', [['head', 'Its head decides'], ['vote', 'The department votes'], ['law', 'Only the legislature']])))
        + when('deptfield', ['reserve', 'release'], label('Policy', select('value', (meta.policies || []).map(([k]) => [k, rule(k)]).concat([['licenses', 'Licences'], ['immigration', 'Permits and immigration rules'], ['rules', 'Custom rules']]))))
        + when('deptfield', 'budget', num()) + when('deptfield', 'delete', hid('value', 'yes')) : none('There are no departments yet.')],
      ['roledept', 'Move an office', office() + label('To', select('dept', [['none', 'No department'], ...d.depts]))]]],
  ];
  kinds.push(['Licences and permits', [['licenseset', 'Set a licence', label('Licence', input('name', 'required maxlength="24" pattern="[A-Za-z][A-Za-z0-9 _]{1,23}" placeholder="Banking"')) + licenseFields(ctx) + '<label class="check"><input type="checkbox" name="end" value="1"> End this licence</label>'],
    ['immigrationset', 'Set an immigration rule', label('Rule', select('key', entries(words.PERMITS).concat(entries(words.STATUS_RULES)), { extra: 'data-switch="imm"' })) + when('imm', Object.keys(words.PERMITS), permitFields(ctx), true) + levelFields()]]]);
  kinds.push(['Rules of our own', [['ruleset', 'Start or end a custom rule', d.rules?.length ? label('Rule', select('rule', d.rules.map(r => [`${r.area}.${r.id}`, `${r.name} (${r.status === 'active' ? 'in force' : 'not in force'})`]), { ph: 'Choose a rule' }), 'grow') + label('What happens', select('on', [['on', 'It starts'], ['off', 'It ends']]))
    + `<p class="hint"><a href="${N(ctx.n.grp)}/rules">Read or write the rules</a></p>` : `<p>There are no finished rules. <a href="${N(ctx.n.grp)}/rules">Write one first.</a></p>`]]]);
  const shown = kinds.map(([g, xs]) => [g, xs.filter(x => !only || only.includes(x[0]))]).filter(([, xs]) => xs.length);
  if (only?.length === 1) return hid('kind', only[0]) + shown[0][1][0][2];
  return label('What should change?', `<select name="kind" required data-switch="kind"><option value="">Choose a change</option>${shown.map(([g, xs]) => `<optgroup label="${g}">${options(xs.map(x => [x[0], x[1]]))}</optgroup>`).join('')}</select>`)
    + shown.flatMap(([, xs]) => xs).map(([k, , fields]) => when('kind', k, fields)).join('');
}
const checks = (n, values, title = 'Choose any') => `<div class="checks"><span>${esc(title)}</span>${values.map(v => `<label class="check"><input type="checkbox" name="${n}" value="${esc(v)}"> ${esc(nice(v))}</label>`).join('')}</div>`;

const termInput = (n, l, v, ph = '0') => label(l, input(n, `type="number" min="0" value="${esc(v ?? '')}" placeholder="${ph}"`), 'short');
const yesNo = (n, l, v) => label(l, select(n, [['false', 'No'], ['true', 'Yes']], { sel: v || 'false' }));
const licenseFields = (ctx, t = {}) => termInput('fee', `Fee, ${currency(ctx)}`, t.fee) + termInput('fine', 'Fine without it', t.fine, ctx.settings.license_fine || '0') + termInput('days', 'Lasts, days', t.days, 'for ever')
  + label('Needed by every', select('business', [['none', 'No kind of business'], ...String(ctx.settings.business_types || '').split(',').filter(Boolean).map(x => [x, word(x)])], { sel: t.business })) + yesNo('required', 'Needed before opening one', t.required) + yesNo('approval', 'An inspector approves it', t.approval)
  + label('What it is for', input('about', `maxlength="120" value="${esc(t.about ?? '')}"`), 'grow');
const permitFields = (ctx, t = {}, kind = '') => termInput('fee', `Fee, ${currency(ctx)}`, t.fee) + termInput('days', 'Lasts, days', t.days, { visitor: '7', work: '30', resident: 'for ever' }[kind] || 'usual') + termInput('limit', 'Most at once', t.limit, 'no limit') + termInput('head_tax', '% of the head tax', t.head_tax)
  + yesNo('approval', 'An officer approves it', t.approval ?? (kind === 'visitor' ? 'false' : 'true')) + label('Open to applications', select('open', YES_NO, { sel: t.open || 'true' }));
const LEVEL_RULES = ['own_land', 'rent_land', 'run_business', 'enter'], NUMBER_RULES = Object.keys(words.STATUS_RULES).filter(k => !LEVEL_RULES.includes(k) && k !== 'hold_office' && k !== 'officer_hints');
const levelFields = () => when('imm', LEVEL_RULES, label('Open to', select('value', Object.entries(words.LEVELS)))) + when('imm', 'hold_office', label('Open to', select('value', Object.entries(words.LEVELS).filter(([k]) => /work|resident|citizen/.test(k)))) + '<p class="hint">Elected offices, and offices that vote on or change the law, stay with citizens.</p>')
  + when('imm', 'officer_hints', label('They get', select('value', Object.entries(words.HINTS)))) + when('imm', NUMBER_RULES, label('New value', input('value', 'type="number" min="0" max="999999" required')));

/** The change form as [type, first argument, rest], or null if something is missing. */
function changeArgs(b) {
  const t = k => tok(b[k]), n = k => /^\d{1,6}$/.test(t(k)) ? t(k) : null;
  const made = {
    grant: () => [t('role'), t('perm')], revoke: () => [t('role'), t('perm')], createrole: () => [under(b.name), t('appointer')], deleterole: () => [t('role')],
    roleset: () => [t('role'), t('value') && `${t('field')}=${t('value')}`], appoint: () => [t('role'), t('player')], remove: () => [t('role'), t('player')], impeach: () => [t('role'), t('player')],
    amend: () => [t('key'), line(b.value)], repeal: () => [t('code')], salary: () => [t('role'), n('amount')],
    casepay: () => [t('role'), n('amount') && (Number(b.amount) > 0 ? `${Number(b.amount)}${Number(b.within) > 0 ? ' within ' + Number(b.within) : ''}${b.noappeal ? ' noappeal' : ''}` : 'none')],
    taxset: () => [t('key'), b.key === 'period.hours' ? n('every') && String(Number(b.every) * ({ days: 24, weeks: 168 }[b.unit] || 1) || 'none') : b.key === 'exempt.roles' ? list(b.value) || 'none' : b.key !== 'income.brackets' && t('value') === '0' ? 'none' : t('value')],
    rentset: () => [t('key'), t('value') === '' ? 'none' : n('value')],
    licenseset: () => [/^[A-Za-z]\w{1,23}$/.test(under(b.name)) && under(b.name).toLowerCase(), b.end ? 'none' : [`fee=${n('fee') || 0}`, `fine=${n('fine') || 'none'}`, `days=${n('days') || 0}`, `business=${t('business') || 'none'}`, `required=${b.required === 'true'}`, `approval=${b.approval === 'true'}`, `about=${line(b.about) || 'none'}`].join(' ')],
    immigrationset: () => [t('key'), words.PERMITS[b.key] ? [`fee=${n('fee') || 0}`, `days=${n('days') || 'none'}`, `limit=${n('limit') || 0}`, `head_tax=${n('head_tax') || 0}`, `approval=${b.approval !== 'false'}`, `open=${b.open !== 'false'}`].join(' ') : t('value')],
    ruleset: () => [/^[a-z]+\.\d+$/.test(t('rule')) && t('rule'), ['on', 'off'].includes(b.on) && b.on],
    courtcreate: () => [under(b.name), t('ckind') && t('role') && `${t('ckind')} ${t('role')}`],
    courtset: () => [under(b.court), b.field === 'subjects' ? `subjects=${list(b.value) || 'default'}` : t('value') && `${t('field')}=${t('value')}`],
    deptcreate: () => [under(b.name), list(b.juris) || 'none'], deptset: () => [under(b.dept), b.field === 'jurisdiction' ? `jurisdiction=${list(b.value) || 'none'}` : t('value') && `${t('field')}=${t('value')}`],
    roledept: () => [t('role'), under(b.dept)],
  }[b.kind]?.();
  return made && made.every(Boolean) ? [b.kind, ...made] : null;
}

// ------------------------------------------------------------------ auth

app.get('/login', wrap(async (req, res) => {
  res.send(page(req, 'Sign in', card('Sign in', `<p>In game, type <code>/gov web</code> to get a six-digit code. It works for ten minutes.</p>
<form method="post" action="/login" class="stack">${hid('next', local(req.query.next || '/'))}
${label('Minecraft name', input('name', 'required maxlength="16" autocomplete="username"'))}${label('Code', input('code', 'required pattern="\\d{6}" inputmode="numeric" maxlength="6" autocomplete="one-time-code"'))}<button>Sign in</button></form>
${req.query.bad ? '<p class="err">That code is wrong or has expired. Get a new one in game.</p>' : ''}`, { cls: 'narrow' })));
}));

app.post('/login', wrap(async (req, res) => {
  const c = await one('SELECT * FROM gov_web_codes WHERE code=? AND LOWER(name)=LOWER(?) AND expires > NOW()', [tok(req.body.code), tok(req.body.name)]);
  if (!c) return res.redirect('/login?bad=1');
  await q('DELETE FROM gov_web_codes WHERE code=?', [c.code]);
  const token = crypto.randomBytes(24).toString('hex');
  await q('INSERT INTO gov_web_sessions (token, player, name, expires) VALUES (?, ?, ?, NOW() + INTERVAL 7 DAY)', [token, c.player, c.name]);
  res.set('Set-Cookie', `civgov=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 86400}`);
  res.redirect(local(req.body.next));
}));

app.post('/logout-all', wrap(async (req, res) => {
  if (req.user) await q('DELETE FROM gov_web_sessions WHERE player=?', [(req.real || req.user).uuid]);
  res.set('Set-Cookie', 'civgov=; Path=/; Max-Age=0');
  res.redirect('/');
}));

app.post('/logout', wrap(async (req, res) => {
  const token = parseCookies(req).civgov;
  if (token) await q('DELETE FROM gov_web_sessions WHERE token=?', [token]);
  res.set('Set-Cookie', ['civgov=; Path=/; Max-Age=0', 'civgov_as=; Path=/; Max-Age=0']);
  res.redirect('/');
}));

// ------------------------------------------------------------------ home and the player's own page

app.get('/', wrap(async (req, res) => {
  const nations = await q(`SELECT n.*, (SELECT COUNT(*) FROM gov_bills b WHERE b.nation_id=n.id AND b.status='enacted') laws, (SELECT COUNT(*) FROM gov_cases c WHERE c.nation_id=n.id AND c.expunged=0) cases
    FROM gov_nations n ORDER BY n.grp`);
  const mine = req.user ? new Set((await q('SELECT nation_id FROM gov_role_holders WHERE player=? UNION SELECT nation_id FROM gov_membership WHERE player=?', [req.user.uuid, req.user.uuid])).map(r => r.nation_id)) : new Set();
  const row = n => [`<a href="${N(n.grp)}"><b>${esc(n.grp)}</b></a>${n.ratified ? '' : ' ' + pill('draft')}`, esc(word(n.gov_type)), plural(n.laws, 'bill') + ' enacted', plural(n.cases, 'case')];
  const own = nations.filter(n => mine.has(n.id)), rest = nations.filter(n => !mine.has(n.id));
  const types = meta.types || [];
  res.send(page(req, 'Nations', `<div class="cols"><div>${own.length ? card('Your nations', table(null, own.map(row))) : ''}${card(own.length ? 'Other nations' : 'Nations', table(null, rest.map(row), 'No nations yet.'))}</div>
<aside>${req.user ? card('Found a nation', startForm(req), { side: '<a href="/constitution">Your drafts</a>' }) : ''}
${card('Kinds of government', types.map(t => `<p><b>${esc(word(t.key))}</b><br><span class="muted">${esc(t.description)}</span></p>`).join('') || none('None published yet.'))}</aside></div>`));
}));

// ------------------------------------------------------------------ constitutions
// Written here and saved in gov_constitutions, where they do nothing. Their author puts one into force in game with
// /nation ratify; the plugin checks everything again then, so this side only guards ownership, size and lost updates.

const SUBJECTS = ['criminal', 'civil', 'small_claims', 'tax', 'appeal', 'constitutional'];
const GROUP = /^[\w-]{1,32}$/, MOST_DRAFTS = 10, MOST_TEXT = 600_000;
/** Constitutions belong to the real player, also while they act as a demo citizen. */
const author = req => req.real || req.user;
const draftOf = (req, id) => one("SELECT * FROM gov_constitutions WHERE id=? AND author=?", [Number(id) || 0, author(req).uuid]);
const answer = (req, res, r) => scripted(req) ? res.json(r) : r.ok ? res.redirect(r.go) : res.status(400).send(page(req, 'Not saved', card('Not saved', none(r.text))));

/** A government type's usual constitution, with its author as head of state. */
function fromPreset(type, me) {
  const doc = structuredClone((meta.presets || {})[type]);
  const top = doc?.offices.find(o => o.name === doc.settings.sovereign_role);
  if (top) top.officials = [me.name];
  return doc;
}
/** A draft nation made in game, as an editable constitution. */
async function fromNation(ctx) {
  const id = ctx.n.id, [departments, courts, settings] = await Promise.all([q('SELECT * FROM gov_departments WHERE nation_id=? ORDER BY name', [id]), q('SELECT * FROM gov_courts WHERE nation_id=? ORDER BY priority, name', [id]), q('SELECT k, v FROM gov_settings WHERE nation_id=?', [id])]);
  const usual = Object.fromEntries((meta.settings || []).map(s => [s.key, s.default])), split = v => String(v || '').split(',').map(x => x.trim()).filter(Boolean);
  return { type: ctx.n.gov_type, settings: Object.fromEntries(settings.filter(s => s.k in usual && s.k !== 'discord_webhook' && s.v !== usual[s.k]).map(s => [s.k, s.v])),
    offices: ctx.roles.map(r => ({ name: r.name, appointed_by: r.appointed_by, eligible: r.eligible_role, seats: r.seats, term_days: r.term_days, max_terms: r.max_terms, term_limit_mode: r.term_limit_mode || 'consecutive', remove_on_conviction: Boolean(Number(r.remove_on_conviction)), department: r.department, perms: r.perms, officials: r.holders.map(name) })),
    departments: departments.map(d => ({ name: d.name, jurisdictions: split(d.jurisdictions), head: d.head_role, budget: d.budget })),
    courts: courts.map(c => ({ name: c.name, kind: c.kind, judge: c.judge_role, jury: c.jury, max_damages: c.max_damages, priority: c.priority, appeals_to: c.appeals_to, subjects: split(c.subjects) })) };
}
/** The shape the editor sends. What it says is checked by the plugin. */
const isDoc = d => Boolean(d) && typeof d === 'object' && (meta.types || []).some(t => t.key === d.type) && d.settings && typeof d.settings === 'object' && ['offices', 'departments', 'courts'].every(k => Array.isArray(d[k]) && d[k].length <= 120 && d[k].every(x => x && typeof x === 'object'));

const startForm = req => (meta.types || []).length && meta.presets ? form(req, '/constitution', label('Name', input('name', 'required maxlength="32" pattern="[A-Za-z0-9_\\-]+" placeholder="Your NameLayer group"')) + label('Government', select('type', meta.types.map(t => [t.key, word(t.key)]))), 'Write the constitution', 'stack')
  + '<p class="hint">Start from the usual constitution for that government, change anything, and save it here. Nothing happens in game until you ratify it there.</p>' : none('The game server has not published its government types yet.');

app.get('/constitution', wrap(async (req, res) => {
  if (!needUser(req, res)) return;
  const me = author(req);
  const [mine, drafts] = await Promise.all([q("SELECT id, name, updated FROM gov_constitutions WHERE author=? AND status='draft' ORDER BY updated DESC", [me.uuid]), q("SELECT grp, gov_type FROM gov_nations WHERE founder=? AND ratified=0 AND status='active' ORDER BY grp", [me.uuid])]);
  const inGame = drafts.filter(d => !mine.some(m => m.name.toLowerCase() === d.grp.toLowerCase()));
  res.send(page(req, 'Constitutions', `<div class="cols"><div>${card('Your constitutions', table(['Nation', 'Last saved', ''], mine.map(m => [`<a href="/constitution/${m.id}"><b>${esc(m.name)}</b></a>`, date(m.updated), `<a href="/constitution/${m.id}">Edit</a>`]), 'You have not written one yet.'))}
${inGame.length ? card('Drafts made in game', table(null, inGame.map(d => [`<a href="${N(d.grp)}"><b>${esc(d.grp)}</b></a>`, esc(word(d.gov_type)), form(req, '/constitution', hid('from', d.grp), 'Edit here', 'one plain')]))) : ''}</div><aside>${card('Found a nation', startForm(req))}</aside></div>`));
}));

app.post('/constitution', wrap(async (req, res) => {
  if (!needUser(req, res)) return;
  const me = author(req), refuse = text => answer(req, res, { ok: false, text });
  let grp = line(req.body.name), doc;
  if (req.body.from) {
    const ctx = await nationCtx(line(req.body.from));
    if (!ctx || ctx.n.ratified || ctx.n.founder !== me.uuid) return refuse('Only the founder of a draft nation can edit it here.');
    grp = ctx.n.grp;
    doc = await fromNation(ctx);
  } else {
    if (!GROUP.test(grp)) return refuse('Use the name of your NameLayer group: up to 32 letters, digits, - and _.');
    doc = fromPreset(req.body.type, me);
  }
  if (!isDoc(doc)) return refuse('Choose a kind of government.');
  const mine = await q("SELECT id, name FROM gov_constitutions WHERE author=? AND status='draft'", [me.uuid]), have = mine.find(m => m.name.toLowerCase() === grp.toLowerCase());
  if (have) return answer(req, res, { ok: true, text: 'You already started this one.', go: '/constitution/' + have.id });
  if (mine.length >= MOST_DRAFTS) return refuse(`You can keep ${MOST_DRAFTS} constitutions at once. Delete one first.`);
  const taken = await one('SELECT ratified, founder FROM gov_nations WHERE grp=?', [grp]);
  if (taken && (Number(taken.ratified) || taken.founder !== me.uuid)) return refuse(`${grp} is already a nation. Choose another name.`);
  const [r] = await db.query('INSERT INTO gov_constitutions (author, name, doc) VALUES (?, ?, ?)', [me.uuid, grp, JSON.stringify(doc)]);
  answer(req, res, { ok: true, text: 'Constitution started. Change anything you like.', go: '/constitution/' + r.insertId });
}));

app.get('/constitution/:id', wrap(async (req, res) => {
  if (!needUser(req, res)) return;
  const row = await draftOf(req, req.params.id);
  if (!row) return missing(req, res, 'constitution');
  if (row.status !== 'draft') return res.send(page(req, row.name, card(`Constitution of ${esc(row.name)}`, `<p>This constitution has been put into force. It now changes only by its own rules.</p><p><a href="${N(row.name)}">Go to ${esc(row.name)}</a></p>`, { cls: 'narrow' })));
  const data = { id: row.id, rev: row.rev, name: row.name, me: author(req).name, doc: JSON.parse(row.doc), presets: meta.presets || {}, types: (meta.types || []).map(t => ({ key: t.key, name: word(t.key) })), perms: meta.perms || [], jurisdictions: meta.jurisdictions || [], kinds: meta.courts || [], subjects: SUBJECTS,
    settings: (meta.settings || []).filter(s => s.key !== 'discord_webhook').map(s => ({ ...s, label: rule(s.key).replace(/^Who may use: /, ''), group: words.ruleGroup(s.key) })) };
  const order = words.RULE_GROUPS.map(([g]) => g).slice(1).concat(words.RULE_GROUPS[0][0]);
  data.settings.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
  const shown = `<b data-name>${esc(row.name)}</b>`;
  res.send(page(req, `Constitution of ${row.name}`, `<div class="pagetitle"><h1>Constitution of <span data-name>${esc(row.name)}</span></h1></div>
<div class="cols"><div><section class="card fields" id="constitution-head"></section><div id="constitution"><noscript>The editor needs JavaScript.</noscript></div></div>
<aside class="sticky">${card('', '<div id="constitution-save"></div>', { cls: 'callout' })}
${card('Put it into force', `<ol class="steps"><li>In game, create the group ${shown} if you do not have it yet, and invite your first officials.</li><li>Save the constitution here.</li><li>In game, type <code>/nation ratify <span data-name>${esc(row.name)}</span></code>, read the summary and confirm.</li></ol><p class="hint">Once ratified, it changes only by its own rules.</p>`)}
${card('', fold('Delete this draft', form(req, `/constitution/${row.id}/delete`, '', 'Delete for good', 'one danger')))}</aside></div>
<script type="application/json" id="constitution-data">${JSON.stringify(data).replace(/</g, '\\u003c')}</script><script src="/static/constitution.js" defer></script>`));
}));

app.post('/constitution/:id/save', express.json({ limit: '1mb' }), wrap(async (req, res) => {
  if (!needUser(req, res)) return;
  const { rev, name: raw, doc } = req.body || {}, grp = line(raw), refuse = text => res.json({ ok: false, text });
  const row = await draftOf(req, req.params.id);
  if (!row) return refuse('This constitution was deleted.');
  if (row.status !== 'draft') return refuse('This constitution is already in force, so it can no longer be changed here.');
  if (!GROUP.test(grp)) return refuse('The nation needs the name of your NameLayer group: up to 32 letters, digits, - and _.');
  const text = isDoc(doc) && JSON.stringify(doc);
  if (!text || text.length > MOST_TEXT) return refuse(text ? 'This constitution is too long.' : 'This constitution could not be read. Reload the page and try again.');
  if (await one("SELECT id FROM gov_constitutions WHERE author=? AND status='draft' AND name=? AND id<>?", [author(req).uuid, grp, row.id])) return refuse(`You already have a constitution for ${grp}.`);
  const [r] = await db.query("UPDATE gov_constitutions SET name=?, doc=?, rev=rev+1, updated=CURRENT_TIMESTAMP WHERE id=? AND rev=? AND status='draft'", [grp, text, row.id, Number(rev) || 0]);
  if (!r.affectedRows) return refuse('It was saved from another window since you opened it. Reload the page to see that version.');
  res.json({ ok: true, rev: Number(rev) + 1, name: grp });
}));

/** Asks the plugin whether the saved version could be ratified now. */
app.post('/constitution/:id/check', wrap(async (req, res) => {
  if (!needUser(req, res)) return;
  const row = await draftOf(req, req.params.id);
  if (!row || row.status !== 'draft') return res.json({ ok: false });
  const reply = await act(author(req), `nation check ${row.id}`), lines = String(reply.response || '').split('\n');
  if (reply.status !== 'done' || !/^(Ready|Not ready) to ratify/.test(lines[0])) return res.json({ ok: false });
  const those = kind => lines.filter(l => l.startsWith(kind)).map(l => l.slice(kind.length));
  res.json({ ok: true, ready: lines[0].startsWith('Ready'), fixes: those('Fix: '), notes: those('Note: ') });
}));

app.post('/constitution/:id/delete', wrap(async (req, res) => {
  if (!needUser(req, res)) return;
  await q("DELETE FROM gov_constitutions WHERE id=? AND author=? AND status='draft'", [Number(req.params.id) || 0, author(req).uuid]);
  answer(req, res, { ok: true, text: 'Draft deleted.', go: '/constitution' });
}));

app.get('/me', wrap(async (req, res) => {
  if (!needUser(req, res)) return;
  const u = req.user.uuid;
  const [roles, cases, fines, mail] = await Promise.all([
    q('SELECT h.role, n.grp FROM gov_role_holders h JOIN gov_nations n ON n.id = h.nation_id WHERE h.player=? ORDER BY n.grp, h.role', [u]),
    q('SELECT c.*, n.grp FROM gov_cases c JOIN gov_nations n ON n.id=c.nation_id WHERE c.expunged=0 AND ? IN (c.defendant, c.prosecutor, c.judge, c.counsel) ORDER BY c.id DESC LIMIT 20', [u]),
    q("SELECT f.*, n.grp FROM gov_fines f JOIN gov_nations n ON n.id=f.nation_id WHERE ? IN (f.player, f.payee) ORDER BY f.id DESC LIMIT 20", [u]),
    q('SELECT * FROM gov_mail WHERE player=? ORDER BY id DESC LIMIT 60', [u])]);
  // The same notice sent many times (wages owed, say) is shown once with a count.
  const notices = [];
  for (const m of mail) {
    const same = notices.find(x => x.body === m.body);
    if (same) same.times++; else notices.push({ ...m, times: 1 });
  }
  const part = c => u === c.judge ? 'judge' : u === c.defendant ? 'defendant' : u === c.counsel ? 'defense counsel' : c.kind === 'civil' ? 'plaintiff' : 'prosecutor';
  res.send(page(req, req.user.name, `<div class="cols"><div>
${card('Your cases', table(null, cases.map(c => [`<a href="/case/${c.id}">${caseTitle(c, c.grp)}</a>`, part(c), pill(c.status)]), 'You are not part of any case.'))}
${card('Notices', notices.length ? `<ul class="list">${notices.slice(0, 25).map(m => `<li><time>${date(m.created)}</time> ${prose(m.body)}${m.times > 1 ? ` <span class="muted">(${m.times} times)</span>` : ''}</li>`).join('')}</ul>` : none('No notices.'))}</div>
<aside>${card('Your offices', roles.length ? `<ul class="list">${roles.map(r => `<li>${esc(nice(r.role))} of <a href="${N(r.grp)}">${esc(r.grp)}</a></li>`).join('')}</ul>` : none('You hold no office.'))}
${card('Fines and judgments', table(null, fines.map(f => [`${esc(word(f.kind))}<br><span class="muted">${esc(f.grp)}</span>`, `${f.player === u ? 'You owe' : who(f.player) + ' owes you'} ${f.amount - f.paid} of ${f.amount}`, pill(f.status)]), 'Nothing owed.') + (fines.length ? '<p class="hint">Fines are paid in game.</p>' : ''))}
<form method="post" action="/logout-all"><button class="quiet">Sign out on every device</button></form></aside></div>`));
}));

// ------------------------------------------------------------------ nation overview

async function loadNation(req, res) {
  const ctx = await nationCtx(req.params.g);
  if (!ctx) { res.status(404).send(page(req, 'Not found', card('No such nation', none('Nothing has been founded under that name.')))); return null; }
  ctx.p = await powers(ctx, req.user);
  return ctx;
}
const missing = (req, res, what) => res.status(404).send(page(req, 'Not found', card('Not found', none(`There is no such ${what}.`))));

app.get('/n/:g', wrap(async (req, res) => {
  const ctx = await loadNation(req, res); if (!ctx) return;
  const { n, roles, settings, p } = ctx, g = hid('g', n.grp), base = N(n.grp);
  const [log, votes, bills, cases, elections] = await Promise.all([q('SELECT * FROM gov_log WHERE nation_id=? ORDER BY at DESC, id DESC LIMIT 20', [n.id]),
    q("SELECT p.*, b.title bill_title FROM gov_proposals p LEFT JOIN gov_bills b ON p.type IN ('bill','override') AND b.id=p.arg1 WHERE p.nation_id=? AND p.status='open' ORDER BY p.id DESC LIMIT 6", [n.id]), q("SELECT * FROM gov_bills WHERE nation_id=? AND status IN ('awaiting_assent','committee') ORDER BY id DESC LIMIT 6", [n.id]),
    q("SELECT * FROM gov_cases WHERE nation_id=? AND status='in_session' AND sealed=0 AND expunged=0 ORDER BY id DESC LIMIT 6", [n.id]), q("SELECT * FROM gov_elections WHERE nation_id=? AND status IN ('filing','voting') ORDER BY id DESC LIMIT 6", [n.id])]);
  const titles = Object.fromEntries((await q('SELECT id, title FROM gov_bills WHERE nation_id=?', [n.id])).map(b => [b.id, b.title]));
  const written = !n.ratified && req.user && await one("SELECT id FROM gov_constitutions WHERE author=? AND name=? AND status='draft'", [req.user.uuid, n.grp]);
  const now = [...votes.map(v => [`<a href="${v.bill_title ? '/bill/' + esc(v.arg1) : '/proposal/' + v.id}">${v.bill_title ? (v.type === 'override' ? 'Override the veto of ' : '') + esc(v.bill_title) : sentence(v)}</a>`, 'Vote open', date(v.closes)]), ...bills.map(b => [`<a href="/bill/${b.id}">${esc(b.title)}</a>`, b.status === 'committee' ? 'In committee' : 'Awaiting assent', date(b.assent_deadline)]),
    ...elections.map(e => [`<a href="/election/${e.id}">${esc(e.role === 'REFERENDUM' ? 'Referendum' : 'Election: ' + nice(e.role))}</a>`, e.status === 'voting' ? 'Voting' : 'Candidates filing', date(e.closes)]), ...cases.map(c => [`<a href="/case/${c.id}">${caseTitle(c, n.grp)}</a>`, 'In session', date(c.hearing_at)])];
  const terms = r => [`${r.appointed_by === 'ELECTION' ? 'Elected' : r.appointed_by === 'LEGISLATURE' ? 'Chosen by the legislature' : 'Appointed by ' + words.appointer(r.appointed_by)}`, r.seats && plural(r.seats, 'seat'), r.eligible_role && `must be ${nice(r.eligible_role)}`, r.term_days && `${r.term_days}-day terms`, r.max_terms && `at most ${plural(r.max_terms, 'term')}`].filter(Boolean).join(' · ');
  const seats = rs => rs.map(r => [`<b>${esc(nice(r.name))}</b><br><span class="muted small">${r.name === 'Citizen' ? '' : esc(terms(r))}</span>`, r.name === 'Citizen' ? 'Everyone in the group' : r.holders.map(who).join(', ') || '<span class="muted">Vacant</span>',
    r.perms.length ? fold(plural(r.perms.length, 'power'), `<ul class="plain">${r.perms.map(x => `<li>${esc(word(power(x)).replace(/^./, c => c.toUpperCase()))}</li>`).join('')}</ul>`, { cls: 'mini' }) : '<span class="muted">None</span>']);
  const names = officeNames(ctx), direct = p.has('AMEND'), empty = roles.filter(r => r.name !== 'Citizen' && !r.holders.length);
  const change1 = (field, inner, on) => when('field', field, inner, on);
  const manage = req.user ? [fold('Appoint or remove someone', form(req, '/do/role', g + label('Action', select('action', [['appoint', 'Appoint'], ['remove', 'Remove']])) + label('Office', select('role', names)) + label('Player', input('player', 'required maxlength="16"')), 'Confirm') + '<p class="hint">Only whoever the constitution names can appoint. If that is the legislature, this opens a vote.</p>', { id: 'appoint' }),
    p.has('MANAGE_ROLES') ? fold('Create an office', form(req, '/do/rolecreate', g + label('Name', input('name', 'required maxlength="32"')) + label('Filled by', select('appointer', [['SOVEREIGN', 'The sovereign appoints'], ['LEGISLATURE', 'The legislature votes'], ['ELECTION', 'Election'], ...names.map(r => ['ROLE:' + r, `The ${nice(r)} appoints`])])), 'Create'), { id: 'newoffice' }) : '',
    p.has('MANAGE_ROLES') ? fold('Give or take a power', form(req, '/do/roleperm', g + label('Action', select('sign', [['+', 'Give'], ['-', 'Take away']])) + label('Office', select('role', roles.map(r => r.name))) + label('Power', select('perm', (meta.perms || []).map(x => [x.key, x.description])), 'grow'), 'Confirm'), { id: 'powers' }) : '',
    p.has('MANAGE_ROLES') ? fold('Change an office', form(req, '/do/roleset', g + label('Office', select('role', names)) + label('What changes', select('field', Object.entries(words.OFFICE_FIELDS), { extra: 'data-switch="field"' }))
      + change1(['seats', 'term_days', 'max_terms'], label('New value', input('value', 'type="number" min="0" required')), true) + change1('term_limit_mode', label('New value', select('value', [['consecutive', 'Terms in a row'], ['lifetime', 'Terms ever served']])))
      + change1('appointed_by', label('New value', select('value', [['SOVEREIGN', 'The sovereign'], ['LEGISLATURE', 'The legislature'], ['ELECTION', 'Election'], ...names.map(r => ['ROLE:' + r, 'The ' + nice(r)])])))
      + change1('eligible', label('New value', select('value', [['none', 'Anyone'], ...roles.map(r => r.name)]))) + change1('remove_on_conviction', label('New value', select('value', YES_NO))), 'Save'), { id: 'setoffice' }) : ''].join('') : '';
  const rules = (meta.settings || []).map(s => { const v = settings[s.key];
    return `<tr data-row><td><b>${esc(rule(s.key))}</b><br><span class="muted small">${esc(s.description)}</span></td><td>${s.key === 'discord_webhook' ? '<span class="muted">Private</span>' : esc(v === 'true' ? 'Yes' : v === 'false' ? 'No' : nice(v))}</td></tr>`; });
  const can = ['AMEND', 'DECREE', 'MANAGE_ROLES'].some(x => p.has(x));
  res.send(page(req, n.grp, `<div class="cols"><div>${now.length ? card('Happening now', table(null, now)) : ''}
${card('Offices', table(['Office', 'Held by', 'Powers'], seats(roles.filter(r => r.name === 'Citizen' || r.holders.length)), '', 'offices') + fold(plural(empty.length, 'vacant office'), empty.length ? table(['Office', 'Held by', 'Powers'], seats(empty), '', 'offices') : '', { id: 'vacant' }) + manage)}</div>
<aside>${card('Constitution', facts([['Government', esc(word(n.gov_type))], ['Founded by', who(n.founder)], ['Status', n.ratified ? 'Ratified' : 'Draft']])
    + (!n.ratified && req.user && req.user.uuid === n.founder ? (written ? `<p><a href="/constitution/${written.id}">Edit the constitution</a></p><p class="hint">You are writing one here. Ratify it in game when it is ready.</p>` : form(req, '/constitution', hid('from', n.grp), 'Edit the constitution', 'one') + ' ' + cmd(req, `nation ratify ${n.grp} ingame`, settings.ratification === 'referendum' ? 'Put it to a referendum' : 'Ratify it as it is', 'plain')) : '')
    + (req.user ? fold(direct ? 'Amend a rule' : 'Propose an amendment', form(req, '/do/amend', g + hid('how', direct ? 'direct' : 'propose') + ruleFields(ctx), direct ? 'Amend' : 'Propose', 'stack'), { id: 'amend' }) : '')
    + fold(`Read all ${rules.length} rules`, `<input type="search" data-filter placeholder="Find a rule" aria-label="Find a rule"><div class="tw scroll"><table><tbody>${rules.join('')}</tbody></table></div>`, { id: 'rules' }), { side: can ? `<a href="${base}/theme">Theme</a>` : '' })}
${card('Public record', log.length ? `<ul class="list small">${log.map(l => `<li><time>${date(l.at)}</time> ${record(l, titles)}</li>`).join('')}</ul>` : none('Nothing recorded yet.'))}</aside></div>`, ctx, ''));
}));
app.post('/do/role', actRoute(async r => tok(r.body.player) ? `role ${tok(r.body.action)} ${tok(r.body.g)} ${tok(r.body.role)} ${tok(r.body.player)}` : null));
app.post('/do/rolecreate', actRoute(async r => tok(r.body.name) ? `role create ${tok(r.body.g)} ${under(r.body.name)} ${tok(r.body.appointer)}` : null));
app.post('/do/roleperm', actRoute(async r => `role perm ${tok(r.body.g)} ${tok(r.body.role)} ${r.body.sign === '-' ? '-' : '+'}${tok(r.body.perm)}`));
app.post('/do/roleset', actRoute(async r => tok(r.body.value) ? `role set ${tok(r.body.g)} ${tok(r.body.role)} ${tok(r.body.field)} ${tok(r.body.value)}` : null));
app.post('/do/amend', actRoute(async r => !tok(r.body.key) || !line(r.body.value) ? null : r.body.how === 'direct' ? `nation set ${tok(r.body.g)} ${tok(r.body.key)} ${line(r.body.value)}`
  : `leg propose ${tok(r.body.g)} amend ${tok(r.body.key)} ${line(r.body.value)}`));

// ------------------------------------------------------------------ laws

app.get('/n/:g/code', wrap(async (req, res) => {
  const ctx = await loadNation(req, res); if (!ctx) return;
  const sections = await q("SELECT s.*, (SELECT COUNT(*) FROM gov_bill_actions a WHERE a.bill_id=s.bill_id) changes FROM gov_sections s WHERE nation_id=? AND status='active' ORDER BY code", [ctx.n.id]);
  const chapters = {};
  for (const s of sections.sort(inOrder)) (chapters[s.title] ||= []).push(s);
  const anchor = t => 'ch-' + t.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  res.send(page(req, `Laws of ${ctx.n.grp}`, `<div class="cols flip"><aside>${card('Chapters', Object.keys(chapters).length ? `<input type="search" data-filter placeholder="Find a law" aria-label="Find a law"><ul class="list">${Object.entries(chapters).map(([t, l]) => `<li><a href="#${anchor(t)}">${esc(word(t))}</a> <span class="muted">${l.length}</span></li>`).join('')}</ul>` : none('No chapters yet.'), { cls: 'sticky' })}</aside>
<article class="card doc"><h1>Laws of ${esc(ctx.n.grp)}</h1>${Object.entries(chapters).map(([t, l]) => `<h2 id="${anchor(t)}">${esc(word(t))}</h2>${l.map(s => clause(s, ctx, `<a class="muted small" href="/bill/${s.bill_id}">Bill ${s.bill_id}</a>`)).join('')}`).join('') || none('No laws are in force.')}</article></div>`, ctx));
}));

/** One section of law. */
/** Text of a law or preamble, with "§5.1" linked to that law. */
const lawText = (t, ctx) => esc(t).replace(/§\s?(\d+(?:\.\d+){0,4})/g, (m, c) => `<a href="${N(ctx.n.grp)}/code#s-${c}">${m}</a>`);
const clause = (s, ctx, tools = '') => `<section class="clause" data-row id="s-${esc(s.code)}"><header><h3>${lawTitle(s)}${s.status === 'struck' ? ' ' + pill('struck') : ''}${Number(s.vetoed) ? ' ' + pill('vetoed') : ''}</h3>${tools}</header><p>${lawText(s.body, ctx)}</p>${chips(penalties(s, ctx).length || s.changes == null || Number(s.changes) ? penalties(s, ctx) : ['On record only'])}</section>`;

// ------------------------------------------------------------------ bills

app.get('/n/:g/bills', wrap(async (req, res) => {
  const ctx = await loadNation(req, res); if (!ctx) return;
  const bills = await q('SELECT b.*, (SELECT COUNT(*) FROM gov_sections s WHERE s.bill_id=b.id) sections, (SELECT COUNT(*) FROM gov_bill_actions a WHERE a.bill_id=b.id) changes FROM gov_bills b WHERE nation_id=? ORDER BY id DESC LIMIT 100', [ctx.n.id]);
  const row = b => [`<a href="/bill/${b.id}"><b>${esc(b.title)}</b></a><br><span class="muted small">Bill ${b.id} · ${who(b.sponsor)} · ${day(b.created)}</span>`, [b.sections && plural(b.sections, 'section'), b.changes && plural(b.changes, 'change')].filter(Boolean).join(', ') || '<span class="muted">Empty</span>', pill(b.status)];
  const mine = bills.filter(b => b.status === 'draft' && b.sponsor === req.user?.uuid), rest = bills.filter(b => !mine.includes(b));
  res.send(page(req, `Bills of ${ctx.n.grp}`, `<div class="cols"><div>${card('Bills', table(['Bill', 'Contents', 'Status'], rest.map(row), 'No bills yet.'))}</div>
<aside>${ctx.p.has('PROPOSE') ? card('Write a bill', form(req, '/do/billnew', hid('g', ctx.n.grp) + label('Title', input('title', 'required maxlength="128" placeholder="Public Roads Act"')), 'Start writing', 'stack')) : ''}${mine.length ? card('Your drafts', `<ul class="list">${mine.map(b => `<li><a href="/bill/${b.id}">${esc(b.title)}</a> <span class="muted">Bill ${b.id}</span></li>`).join('')}</ul>`) : ''}</aside></div>`, ctx));
}));
app.post('/do/billnew', actRoute(async r => line(r.body.title) ? `bill create ${tok(r.body.g)} ${line(r.body.title)}` : null));

/** The steps a bill passes through in this nation, with where it stands. */
function tracker(b, ctx) {
  const steps = [['draft', 'Drafted']];
  if (ctx.settings.committee_role && ctx.settings.committee_role !== 'none' || b.status === 'committee') steps.push(['committee', 'Committee']);
  steps.push(['proposed', 'Vote']);
  if (ctx.settings.veto_enabled === 'true' || ['awaiting_assent', 'vetoed'].includes(b.status)) steps.push(['awaiting_assent', 'Assent']);
  steps.push(['enacted', 'Law']);
  const failedAt = { rejected: 'proposed', vetoed: 'awaiting_assent' }[b.status];
  const at = failedAt || ({ struck: 'enacted', expired: 'enacted' }[b.status]) || b.status;
  const idx = Math.max(0, steps.findIndex(x => x[0] === at));
  const said = { rejected: 'Failed', vetoed: 'Vetoed', struck: 'Struck down', expired: 'Expired' }[b.status];
  return `<ol class="tracker">${steps.map(([, l], i) => `<li class="${i < idx ? 'done' : i > idx ? '' : failedAt ? 'failed' : b.status === 'enacted' ? 'done' : 'current'}"${i === idx ? ' aria-current="step"' : ''}>${esc(i === idx && said ? said : l)}</li>`).join('')}</ol>`;
}

/** A law's penalty in one line, for the editor's menus. */
const penaltyLine = (x, ctx) => penalties(x, ctx).join(', ');
/** A stored section as the editor holds it. */
const asWritten = x => ({ code: x.code, title: word(x.title), heading: word(x.heading), body: x.body, offence: isOffence(x), min: x.min_days, max: x.max_days, minf: x.min_fine, maxf: x.max_fine, ticket: x.ticket_fine ?? '', jury: x.jury || '',
  convict: x.convict_percent ?? '', cls: nice(x.offense_class || ''), nobail: x.bailable != null && !Number(x.bailable), nosuspend: x.suspendable != null && !Number(x.suspendable) });
const inOrder = (x, y) => x.code.localeCompare(y.code, 'en', { numeric: true });

/** A draft as the editor sees it: its newest text if the plugin has not accepted that yet, otherwise the bill itself. `seen` changes whenever either does. */
async function draftDoc(b) {
  const [sections, actions, waiting] = await Promise.all([q('SELECT * FROM gov_sections WHERE bill_id=?', [b.id]), q('SELECT * FROM gov_bill_actions WHERE bill_id=? ORDER BY id', [b.id]), one('SELECT doc, rev FROM gov_bill_docs WHERE bill_id=?', [b.id])]);
  const doc = { title: b.title, preamble: b.preamble || '', sunset: b.sunset_hours ? Math.ceil(b.sunset_hours / 24) : null, sections: sections.sort(inOrder).map(asWritten), actions: actions.map(({ type, arg1, arg2 }) => ({ type, arg1, arg2 })) };
  const seen = crypto.createHash('sha256').update(JSON.stringify([doc, waiting?.rev ?? 0])).digest('hex').slice(0, 24);
  return { doc: waiting ? JSON.parse(waiting.doc) : doc, seen, unsaved: Boolean(waiting) };
}

async function billEditor(req, res, b, ctx, head) {
  const [{ doc, seen, unsaved }, active, d] = await Promise.all([draftDoc(b), q("SELECT * FROM gov_sections WHERE nation_id=? AND status='active'", [ctx.n.id]), changeData(ctx, b.id)]);
  const said = a => change(a, name, power);
  const data = { id: b.id, seen, unsaved, unit: unitOf(ctx), currency: currency(ctx), laws: active.sort(inOrder).map(x => ({ ...asWritten(x), penalty: penaltyLine(x, ctx) })), doc: { ...doc, actions: doc.actions.map(a => ({ ...a, text: said(a) })) } };
  const steps = [ctx.settings.committee_role && ctx.settings.committee_role !== 'none' && `The ${nice(ctx.settings.committee_role)} reviews it in committee.`, 'The legislature votes on it.',
    ctx.settings.veto_enabled === 'true' && 'The head of state signs or vetoes it.', 'It becomes law.'].filter(Boolean);
  res.send(page(req, b.title, `${head}<div class="cols"><article class="card sheet"><div id="bill-head"><noscript>The editor needs JavaScript.</noscript></div><div id="sections"></div>
<button type="button" class="quiet" id="add-section">New section</button>
<section id="changes"><h2>When it becomes law</h2><p class="muted none">Nothing else changes. A bill can also set taxes, create offices, give powers and amend the constitution.</p><ol class="effects"></ol>
<div id="bill-change" hidden><form class="change">${changeFields(ctx, d)}<button>Add to the bill</button><button type="button" class="quiet cancel">Cancel</button></form></div><button type="button" class="quiet" id="add-change">Add a change</button></section></article>
<aside class="sticky">${card('', `<p><b id="bill-state" role="status">Saved</b></p><ul id="bill-fixes" class="notes"></ul><p id="bill-count"></p><ol class="steps">${steps.map(x => `<li>${esc(x)}</li>`).join('')}</ol><div id="bill-submit">${cmd(req, `bill submit ${b.id}`, 'Submit the bill')} ${ctx.p.has('DECREE') ? cmd(req, `bill decree ${b.id}`, 'Enact by decree', 'danger') : ''}</div><p class="hint">You cannot edit it after you submit.</p>`, { cls: 'callout' })}
${card('', `${label('Its laws expire after (days)', '<input id="bill-sunset" type="number" min="0" max="9999" placeholder="never">')}`)}
${card('Writing', `<dl class="keys"><dt><kbd>Tab</kbd></dt><dd>Take the grey text, or go on. At the end of a section it starts a new one.</dd><dt><kbd>+</kbd></dt><dd>Add a penalty, a reference or a change. <kbd>/</kbd> in an empty text does the same.</dd><dt><kbd>§</kbd></dt><dd>Refer to a law in force.</dd></dl><p class="hint">Write <b>Penalty: 1-7 days, fine 0-64</b> on its own line and it becomes the penalty. Start a line with (a) or 1. and the list continues. Paste a whole law and it is split into sections.</p>`)}</aside></div>
<script type="application/json" id="bill-data">${JSON.stringify(data).replace(/</g, '\\u003c')}</script><script src="/static/law.js" defer></script><script src="/static/bill.js" defer></script>`, ctx, '/bills'));
}

app.get('/bill/:id', wrap(async (req, res) => {
  const b = await one('SELECT b.*, n.grp FROM gov_bills b JOIN gov_nations n ON n.id=b.nation_id WHERE b.id=?', [req.params.id]);
  if (!b) return missing(req, res, 'bill');
  const ctx = await nationCtx(b.grp); ctx.p = await powers(ctx, req.user);
  const [sections, actions, votes, log] = await Promise.all([
    q('SELECT * FROM gov_sections WHERE bill_id=? ORDER BY code', [b.id]), q('SELECT * FROM gov_bill_actions WHERE bill_id=? ORDER BY id', [b.id]),
    q("SELECT p.*, SUM(v.vote='yes') yes, SUM(v.vote='no') no, SUM(v.vote='abstain') abst FROM gov_proposals p LEFT JOIN gov_proposal_votes v ON v.proposal_id=p.id WHERE p.nation_id=? AND p.type IN ('bill','override') AND p.arg1=? GROUP BY p.id ORDER BY p.id", [ctx.n.id, String(b.id)]),
    q("SELECT * FROM gov_log WHERE nation_id=? AND (details LIKE ? OR details LIKE ?) ORDER BY id", [ctx.n.id, `Bill #${b.id} %`, `Bill #${b.id}:%`])]);
  sections.sort(inOrder);
  const mine = Boolean(req.user && req.user.uuid === b.sponsor && b.status === 'draft');
  const rolls = votes.length ? await q('SELECT * FROM gov_proposal_votes WHERE proposal_id IN (?) ORDER BY vote', [votes.map(v => v.id)]) : [];
  const head = `<header class="billhead"><p class="muted small"><a href="${N(b.grp)}/bills">Bills</a> › Bill ${b.id} · ${who(b.sponsor)} · ${day(b.created)}</p>${mine ? '' : `<h1>${esc(b.title)}</h1>`}${tracker(b, ctx)}</header>`;
  const effects = actions.map(a => `<li>${sentence(a)}</li>`).join('');

  if (mine) return billEditor(req, res, b, ctx, head);

  const open = votes.find(v => v.status === 'open'), my = open && req.user ? rolls.find(r => r.proposal_id === open.id && r.voter === req.user.uuid)?.vote : null;
  const act = [open && canVote(ctx, open, req.user) ? `<div class="row">${['yes', 'no', 'abstain'].map(v => cmd(req, `leg vote ${open.id} ${v}`, word(v) + (my === v ? ' ✓' : ''), my === v ? '' : 'plain')).join('')}</div>` : '',
    b.status === 'awaiting_assent' && ctx.p.has('VETO') ? `<p>Decide by ${date(b.assent_deadline)}. If you do nothing, it becomes law.</p>${cmd(req, `bill assent ${b.id}`, 'Sign into law')}${fold('Veto the bill', form(req, '/do/veto', hid('id', b.id) + label('Reason', input('reason', 'maxlength="400"'), 'full'), 'Veto', 'danger'), { id: 'veto' })}${ctx.settings.line_veto === 'true' ? service(req, ctx, 'veto', { billID: b.id }) : ''}` : '',
    b.status === 'vetoed' && ctx.p.has('PROPOSE') ? cmd(req, `leg propose ${b.grp} override ${b.id}`, 'Propose an override') : '', b.status === 'committee' ? service(req, ctx, 'review', { billID: b.id }, true) : ''].join('');
  const timeline = [[b.created, `Introduced by ${name(b.sponsor)}.`], ...votes.map(v => [v.created, `${v.type === 'override' ? 'Override vote' : 'Vote'} opened.`]),
    ...votes.filter(v => v.status !== 'open').map(v => [v.decided, `${v.type === 'override' ? 'Override' : 'Vote'} ${v.status}, ${v.yes || 0}–${v.no || 0}.`]), ...log.map(l => [l.at, l.details])]
    .filter(x => x[0]).sort((x, y) => String(y[0]).localeCompare(String(x[0])));
  const roll = votes.map(v => { const by = x => rolls.filter(r => r.proposal_id === v.id && r.vote === x).map(r => who(r.voter)).join(', ');
    return `<h3>${v.type === 'override' ? 'Override' : 'Vote'} ${pill(v.status)}</h3>${tally(v)}${fold('Who voted', facts([['Yes', by('yes') || '-'], ['No', by('no') || '-'], ['Abstained', by('abstain') || '-']]))}`; }).join('');
  res.send(page(req, b.title, `${head}<div class="cols"><article class="card doc">${b.preamble ? `<p class="preamble">${lawText(b.preamble, ctx)}</p>` : ''}${sections.map(s => clause(s, ctx)).join('') || (effects ? '' : none('This bill is empty.'))}${effects ? `<h2>${b.status === 'enacted' ? 'Took effect with it' : 'When it becomes law'}</h2><ol class="effects">${effects}</ol>` : ''}</article>
<aside>${act ? card('Your decision', act, { cls: 'callout' }) : ''}${roll ? card('Votes', roll) : ''}${card('History', `<ul class="list small">${timeline.map(t => `<li><time>${date(t[0])}</time> ${prose(t[1])}</li>`).join('')}</ul>`)}</aside></div>`, ctx, '/bills'));
}));

const tally = v => { const y = Number(v.yes || 0), n = Number(v.no || 0), all = y + n || 1;
  return `<div class="tally"><div class="bar"><i style="width:${100 * y / all}%"></i><b style="width:${100 * n / all}%"></b></div><span>${y} yes · ${n} no${Number(v.abst) ? ` · ${v.abst} abstained` : ''}${v.status === 'open' ? ` · closes ${date(v.closes)}` : ''}</span></div>`; };
const canVote = (ctx, p, user) => Boolean(user) && p.status === 'open' && (p.electorate === 'citizens' ? ctx.p.citizen : ctx.p.has('VOTE') || (p.type === 'bill' && ctx.roles.some(r => r.name === ctx.settings.upper_role && r.holders.includes(user.uuid))));

/** The sponsor's own draft, or null after answering why not. */
async function ownDraft(req, res) {
  if (!needUser(req, res)) return null;
  const b = await one("SELECT b.*, n.grp FROM gov_bills b JOIN gov_nations n ON n.id=b.nation_id WHERE b.id=?", [Number(req.params.id) || 0]);
  if (b && b.status === 'draft' && b.sponsor === req.user.uuid) return b;
  res.json({ ok: false, text: 'This bill can no longer be edited.' });
  return null;
}

/** Saves the editor's text, then asks the plugin to make it the bill. The plugin only does if nothing is missing; otherwise the text is kept and `fixes` says what is. */
app.post('/bill/:id/save', express.json({ limit: '2mb' }), wrap(async (req, res) => {
  const b = await ownDraft(req, res); if (!b) return;
  const { doc, seen } = req.body || {};
  if (!doc || typeof doc.title !== 'string' || !['sections', 'actions'].every(k => Array.isArray(doc[k]) && doc[k].length <= 200 && doc[k].every(x => x && typeof x === 'object'))) return res.json({ ok: false, text: 'This text could not be read. Copy it, then reload the page.' });
  if ((await draftDoc(b)).seen !== seen) return res.json({ ok: false, text: 'This bill was changed somewhere else since you opened it. Copy anything you want to keep, then reload the page.' });
  await q('REPLACE INTO gov_bill_docs (bill_id, doc, rev) VALUES (?, ?, ?)', [b.id, JSON.stringify(doc), Date.now()]);
  const reply = await act(req.user, `bill load ${b.id}`, null, req.real), lines = String(reply.response || '').split('\n');
  const now = await draftDoc(await one('SELECT * FROM gov_bills WHERE id=?', [b.id])), out = { ok: true, seen: now.seen, codes: [], fixes: [] };
  if (reply.status !== 'done') return res.json({ ...out, ok: false, text: 'Your text is kept, but the game server is not answering. It is saved to the bill when the server is back and you write again.' });
  if (Number(reply.ok)) out.codes = lines.map(l => l.match(/^Number (\d+) ([\d.]+)$/)).filter(Boolean).map(m => m[2]);
  else if (/^Not ready/.test(lines[0])) out.fixes = lines.map(l => l.match(/^Fix (\w+(?:\.\w+)?): (.*)$/)).filter(Boolean).map(m => ({ at: m[1], text: /^[sa]\d/.test(m[1]) && m[1][0] === 'a' ? words.reason(m[2], meta.perms || []) : m[2] }));
  else return res.json({ ...out, ok: false, text: words.reason(reply.response, meta.perms || []) });
  res.json(out);
}));

/** One change for the bill, from the change form: its arguments, and what it says in words. The plugin checks it with the rest of the text. */
app.post('/bill/:id/change', wrap(async (req, res) => {
  const b = await ownDraft(req, res); if (!b) return;
  const a = changeArgs(req.body);
  if (!a) return res.json({ ok: false, text: 'Fill in every field, then try again.' });
  const made = { type: a[0], arg1: a[1], arg2: a[2] ?? null };
  res.json({ ok: true, change: { ...made, text: change(made, name, power) } });
}));
app.post('/do/veto', actRoute(async r => `bill veto ${tok(r.body.id)} ${line(r.body.reason)}`));

// ------------------------------------------------------------------ search

app.get('/search', wrap(async (req, res) => {
  const term = String(req.query.q || '').trim().slice(0, 80);
  if (term.length < 2) return res.send(page(req, 'Search', card('Search', none('Type at least two letters.'))));
  const like = '%' + term.replace(/[%_\\]/g, x => '\\' + x) + '%', every = term.toLowerCase();
  const [bills, laws, cases] = await Promise.all([
    q(`SELECT b.*, n.grp FROM gov_bills b JOIN gov_nations n ON n.id=b.nation_id WHERE b.title LIKE ? OR b.preamble LIKE ? OR ?='bill' ORDER BY b.id DESC LIMIT 40`, [like, like, every]),
    q("SELECT s.*, n.grp FROM gov_sections s JOIN gov_nations n ON n.id=s.nation_id WHERE s.status='active' AND (s.heading LIKE ? OR s.title LIKE ? OR s.body LIKE ?) ORDER BY s.code LIMIT 40", [like, like, like]),
    q(`SELECT c.*, n.grp FROM gov_cases c JOIN gov_nations n ON n.id=c.nation_id LEFT JOIN gov_names d ON d.uuid=c.defendant WHERE c.sealed=0 AND c.expunged=0 AND (c.relief LIKE ? OR d.name LIKE ? OR ?='case') ORDER BY c.id DESC LIMIT 40`, [like, like, every])]);
  const only = { bill: 'Bills', case: 'Cases' }[every];
  const billCard = card('Bills', table(null, bills.map(b => [`<a href="/bill/${b.id}"><b>${esc(b.title)}</b></a><br><span class="muted small">Bill ${b.id} · <a href="${N(b.grp)}">${esc(b.grp)}</a> · ${who(b.sponsor)} · ${day(b.created)}</span>`, pill(b.status)]), 'No bills match.'));
  const lawCard = card('Laws in force', table(null, laws.map(s => [`<a href="${N(s.grp)}/code#s-${esc(s.code)}"><b>${lawTitle(s)}</b></a> <span class="muted small">${esc(s.grp)}</span><br>${esc(s.body)}`]), 'No laws match.'));
  const caseCard = card('Cases', table(null, cases.map(c => [`<a href="/case/${c.id}"><b>${caseTitle(c, c.grp)}</b></a><br><span class="muted small">Case ${c.id} · ${esc(c.grp)}${c.relief ? ' · ' + esc(c.relief) : ''}</span>`, pill(c.status)]), 'No cases match.'));
  res.send(page(req, only || 'Search', only === 'Bills' ? billCard : only === 'Cases' ? caseCard : `<h1 class="pagetitle">Results for “${esc(term)}”</h1>${billCard}${lawCard}${caseCard}`));
}));

// ------------------------------------------------------------------ votes in the legislature

app.get('/n/:g/leg', wrap(async (req, res) => {
  const ctx = await loadNation(req, res); if (!ctx) return;
  const props = await q(`SELECT p.*, b.title bill_title, SUM(v.vote='yes') yes, SUM(v.vote='no') no, SUM(v.vote='abstain') abst
    FROM gov_proposals p LEFT JOIN gov_proposal_votes v ON v.proposal_id=p.id LEFT JOIN gov_bills b ON p.type IN ('bill','override') AND b.id=p.arg1 WHERE p.nation_id=? GROUP BY p.id ORDER BY p.status='open' DESC, p.id DESC LIMIT 60`, [ctx.n.id]);
  const mine = req.user ? Object.fromEntries((await q('SELECT proposal_id, vote FROM gov_proposal_votes WHERE voter=?', [req.user.uuid])).map(v => [v.proposal_id, v.vote])) : {};
  const what = p => p.bill_title ? `<a href="/bill/${esc(p.arg1)}">${p.type === 'override' ? 'Override the veto of ' : ''}<b>${esc(p.bill_title)}</b></a>` : `<a href="/proposal/${p.id}">${sentence(p)}</a>`;
  const open = props.filter(p => p.status === 'open'), past = props.filter(p => p.status !== 'open');
  const chair = p => p.electorate === 'citizens' ? '' : `${ctx.p.has('PRESIDE') ? cmd(req, `leg close ${p.id}`, 'Close the vote', 'quiet') : ''}${ctx.p.has('DECREE') ? cmd(req, `leg decree ${p.id}`, 'Pass by decree', 'quiet') : ''}`;
  res.send(page(req, `Votes in ${ctx.n.grp}`, `<div class="cols"><div>${card('Open votes', open.length ? open.map(p => `<div class="vote"><p>${what(p)}${p.electorate === 'citizens' ? ' ' + pill('referendum') : ''}</p>${tally(p)}<div class="row">${canVote(ctx, p, req.user) ? ['yes', 'no', 'abstain'].map(v => cmd(req, `leg vote ${p.id} ${v}`, word(v) + (mine[p.id] === v ? ' ✓' : ''), mine[p.id] === v ? '' : 'plain')).join('') : ''}${chair(p)}</div></div>`).join('') : none('Nothing is being voted on.'))}
${card('Past votes', table(['Proposal', 'Votes', 'Decided', 'Result'], past.map(p => [what(p), `${p.yes || 0}–${p.no || 0}`, day(p.decided), pill(p.status)]), 'No past votes.'))}</div>
<aside>${ctx.p.has('PROPOSE') ? card('Propose a change', form(req, '/do/propose', hid('g', ctx.n.grp) + changeFields(ctx, await changeData(ctx)), 'Open a vote', 'change stack') + `<p class="hint">To make a law, <a href="${N(ctx.n.grp)}/bills">write a bill</a>.</p>`) : card('Voting', none('Members of the legislature propose changes and vote here.'))}</aside></div>`, ctx));
}));
app.post('/do/propose', actRoute(async r => { const a = changeArgs(r.body); return a ? `leg propose ${tok(r.body.g)} ${a.join(' ')}` : null; }));

app.get('/proposal/:id', wrap(async (req, res) => {
  const p = await one("SELECT p.*, n.grp FROM gov_proposals p JOIN gov_nations n ON n.id=p.nation_id WHERE p.id=?", [req.params.id]);
  if (!p) return missing(req, res, 'proposal');
  const ctx = await nationCtx(p.grp); ctx.p = await powers(ctx, req.user);
  const upper = await q('SELECT * FROM gov_upper_votes WHERE proposal_id=?', [p.id]);
  const votes = await q('SELECT * FROM gov_proposal_votes WHERE proposal_id=? ORDER BY vote', [p.id]);
  const by = v => votes.filter(x => x.vote === v), said = v => by(v).map(x => who(x.voter)).join(', ') || '-', my = votes.find(v => v.voter === req.user?.uuid)?.vote;
  Object.assign(p, { yes: by('yes').length, no: by('no').length, abst: by('abstain').length });
  res.send(page(req, `Proposal ${p.id}`, `<div class="cols">${card(sentence(p), `<p class="muted">Proposed by ${who(p.proposer)} on ${date(p.created)} ${pill(p.status)}${p.electorate === 'citizens' ? ' ' + pill('referendum') : ''}</p>${tally(p)}
${canVote(ctx, p, req.user) ? `<div class="row">${['yes', 'no', 'abstain'].map(v => cmd(req, `leg vote ${p.id} ${v}`, word(v) + (my === v ? ' ✓' : ''), my === v ? '' : 'plain')).join('')}</div>` : ''}${p.type === 'bill' || p.type === 'override' ? `<p><a href="/bill/${esc(p.arg1)}">Read the bill</a></p>` : ''}`)}
<aside>${card('Who voted', facts([['Yes', said('yes')], ['No', said('no')], ['Abstained', said('abstain')], upper.length && ['Upper chamber', upper.map(v => `${who(v.voter)}: ${esc(v.vote)}`).join(', ')]]))}</aside></div>`, ctx, '/leg'));
}));

// ------------------------------------------------------------------ courts

/** "Veridia v. Thief", with links left to the caller. */
const caseTitle = (c, grp) => c.kind === 'civil' ? `${esc(name(c.prosecutor))} v. ${esc(name(c.defendant))}` : c.kind === 'appeal' ? `${esc(name(c.defendant))}: appeal of case ${c.parent_id}` : `${esc(grp)} v. ${esc(name(c.defendant))}`;
const OVER = ['closed', 'dismissed', 'pardoned', 'reversed', 'remanded', 'decided', 'sentenced', 'judgment'];
const when8 = ms => new Date(Number(ms)).toISOString().slice(0, 16).replace('T', ' ');
/** Who may read incident reports: the plugin's own rule. */
const incidentStaff = ctx => ['INCIDENT_REPORT', 'JUDGE', 'APPEALS_JUDGE', 'INTERPRET'].some(x => ctx.p.has(x));
const reviewTitle = r => r.kind === 'question' ? 'Question on the constitution' : `Challenge to ${r.kind === 'section' ? '§' + esc(r.topic) : `${esc(r.kind)} ${esc(r.topic)}`}`;

app.get('/n/:g/court', wrap(async (req, res) => {
  const ctx = await loadNation(req, res); if (!ctx) return;
  const id = ctx.n.id, g = hid('g', ctx.n.grp), me = req.user?.uuid || null, { p, settings } = ctx;
  const [cases, warrants, prisoners, courts, tickets, reviews, incidents, ticketable] = await Promise.all([
    q('SELECT * FROM gov_cases WHERE nation_id=? AND expunged=0 AND (sealed=0 OR ? IN (judge,counsel,prosecutor,defendant)) ORDER BY id DESC LIMIT 100', [id, me]),
    q("SELECT * FROM gov_warrants WHERE nation_id=? AND status='active' ORDER BY id DESC", [id]),
    q("SELECT cf.*, cl.name cell FROM gov_confinements cf LEFT JOIN gov_cells cl ON cl.id=cf.cell_id WHERE cf.nation_id=? AND cf.status='active'", [id]),
    q('SELECT * FROM gov_courts WHERE nation_id=? ORDER BY priority, name', [id]), q('SELECT * FROM gov_citations WHERE nation_id=? ORDER BY id DESC LIMIT 30', [id]),
    q('SELECT * FROM gov_reviews WHERE nation_id=? ORDER BY id DESC LIMIT 30', [id]),
    incidentStaff(ctx) ? q("SELECT * FROM gov_incidents WHERE nation_id=? AND kind<>'legacy' ORDER BY id DESC LIMIT 25", [id])
      : me ? q('SELECT * FROM gov_incidents WHERE nation_id=? AND ? IN (subject, other_player, reporter) ORDER BY id DESC LIMIT 25', [id, me]) : [],
    p.has('ISSUE_CITATION') ? q("SELECT code, heading, ticket_fine FROM gov_sections WHERE nation_id=? AND status='active' AND ticket_fine IS NOT NULL ORDER BY code", [id]) : []]);
  const row = c => [`<a href="/case/${c.id}"><b>${caseTitle(c, ctx.n.grp)}</b></a> <span class="muted small">${c.id}</span>`, esc(word(c.kind === 'trial' ? 'criminal' : c.kind)), `${pills(c.status, c.verdict)}`, c.hearing_at && !OVER.includes(c.status) ? `<time>${date(c.hearing_at)}</time>` : ''];
  const open = cases.filter(c => !OVER.includes(c.status)), past = cases.filter(c => OVER.includes(c.status));
  const canSue = me && settings.civil_suits === 'true', canChallenge = me && settings.judicial_review === 'true' && p.citizen;
  const start = [p.has('PROSECUTE') ? fold('Charge someone with a crime', form(req, '/do/casefile', g + label('Defendant', input('defendant', 'required maxlength="16"')) + label('Incident no.', input('incident', 'type="number" min="1" placeholder="a new one"'), 'short'), 'Open a case') + '<p class="hint">You add the charges next. A case is about one incident, and nobody can be tried twice for the same one.</p>', { id: 'new-case' }) : '',
    canSue ? fold('Sue someone', form(req, '/do/suit', g + label('Who', input('defendant', 'required maxlength="16"')) + label(`Damages, ${currency(ctx)}`, input('damages', `type="number" min="0" max="${esc(settings.civil_max_damages)}" required`), 'short') + label('What happened', text('claim', '', 3), 'full'), 'File the lawsuit'), { id: 'new-suit' }) : '',
    canChallenge ? fold('Challenge a law or ruling', form(req, '/do/reviewfile', g + label('About', select('kind', [['section', 'A law'], ['bill', 'A bill'], ['case', 'A case'], ['order', 'An order'], ['question', 'A question on the constitution']], { extra: 'data-switch="about"' }))
      + when('about', 'section', label('Section', input('topic', 'required placeholder="5.1"'), 'short'), true) + when('about', ['bill', 'case', 'order'], label('Number', input('topic', 'type="number" min="1" required'), 'short')) + label('Why', text('grounds', 'Why it is unconstitutional, or your question', 3), 'full'), 'File the challenge'), { id: 'new-review' }) : '',
    p.has('INCIDENT_REPORT') ? fold('Report an incident', form(req, '/do/incident', g + label('Suspect', input('subject', 'required maxlength="16"')) + label('What happened', text('details', '', 2), 'full'), 'File the report'), { id: 'new-incident' }) : '',
    p.has('ISSUE_WARRANT') ? fold('Issue a warrant', form(req, '/do/warrant', g + label('Player', input('target', 'required maxlength="16"')) + label('Reason', input('reason', 'required maxlength="400"'), 'full'), 'Issue'), { id: 'new-warrant' }) : '',
    ticketable.length && settings.citation_requires_presence !== 'true' ? fold('Write a ticket', form(req, '/do/ticket', g + label('Player', input('player', 'required maxlength="16"')) + label('Offence', select('code', ticketable.map(s => [s.code, `§${s.code} ${word(s.heading)} (${s.ticket_fine})`]))) + label('Note', input('note', 'maxlength="200"')), 'Write ticket'), { id: 'new-ticket' }) : ''].join('');
  res.send(page(req, `Courts of ${ctx.n.grp}`, `${await intakePanel(req, ctx)}<div class="cols"><div>${card('Open cases', table(['Case', 'Kind', 'Status', 'Hearing'], open.map(row), 'No open cases.'))}
${reviews.length ? card('Constitutional challenges', table(null, reviews.map(r => [`<a href="/review/${r.id}"><b>${reviewTitle(r)}</b></a><br><span class="muted small">${esc(r.grounds)}</span>`, pills(r.status, r.ruling)]))) : ''}
${incidents.length ? card('Incidents', table(null, incidents.map(i => [`<a href="/incident/${i.id}"><b>${who(i.subject)}${i.other_player ? ' and ' + who(i.other_player) : ''}</b></a> <span class="muted small">${i.id}</span><br><span class="muted small">${prose(i.details)}</span>`, `<time>${when8(i.occurred)}</time>`]))) : ''}
${card('Past cases', table(['Case', 'Kind', 'Result', ''], past.map(row), 'No past cases.'))}</div>
<aside>${start ? card('Go to court', start) : ''}
${card('Courts', table(null, courts.map(c => [`<b>${esc(c.name)}</b><br><span class="muted small">${esc(word(c.kind))} · judges: ${esc(nice(c.judge_role))} · ${c.appeals_to ? 'appeals to the ' + esc(c.appeals_to) : c.kind === 'supreme' ? 'final' : 'appeals to the next court'}${c.subjects ? ' · hears ' + esc(nice(c.subjects.replace(/,/g, ', '))) : ''}${c.max_damages != null ? ` · up to ${c.max_damages}` : ''}</span>`]), 'No courts yet. Any judge can hear a case, and a bill can set courts up.'))}
${card('Warrants', table(null, warrants.map(w => [`<b>${who(w.target)}</b><br><span class="muted small">${esc(w.reason)}</span>`, p.has('ISSUE_WARRANT') ? cmd(req, `warrant revoke ${w.id}`, 'Revoke', 'quiet') : day(w.created)]), 'No active warrants.'))}
${card('In custody', table(null, prisoners.map(c => [`<b>${who(c.prisoner)}</b><br><span class="muted small">${esc(nice(c.cell || ''))}</span>`, c.kind === 'sentence' ? `${Math.max(0, Math.round((c.seconds_required - c.seconds_served) / 3600))} hours left` : 'Since ' + day(c.started)]), 'Nobody is in custody.'))}
${tickets.length ? card('Tickets', table(null, tickets.map(t => [`<b>${who(t.player)}</b><br><span class="muted small">${charged(t.label)}${t.case_id ? ` · <a href="/case/${t.case_id}">case ${t.case_id}</a>` : ''}</span>`, `${t.paid} of ${t.amount}`, pill(t.status)]))) : ''}</aside></div>`, ctx));
}));
app.post('/do/casefile', actRoute(async r => tok(r.body.defendant) ? `case file ${tok(r.body.g)} ${tok(r.body.defendant)}${Number(r.body.incident) > 0 ? ' ' + Number(r.body.incident) : ''}` : null));
app.post('/do/reviewfile', actRoute(async r => `review file ${tok(r.body.g)} ${tok(r.body.kind)}${r.body.kind === 'question' ? '' : ' ' + tok(r.body.topic).replace('§', '')} ${line(r.body.grounds)}`));
app.post('/do/reviewrule', actRoute(async r => `review rule ${Number(r.body.id)} ${tok(r.body.ruling)} ${line(r.body.opinion)}`));
app.post('/do/reviewvote', actRoute(async r => `review vote ${Number(r.body.id)} ${tok(r.body.choice)} ${line(r.body.reason)}`));
app.post('/do/reviewappeal', actRoute(async r => `review appeal ${Number(r.body.id)} ${line(r.body.grounds)}`));
app.post('/do/incident', actRoute(async r => tok(r.body.subject) ? `incident report ${tok(r.body.g)} ${tok(r.body.subject)} ${line(r.body.details)}` : null));
app.post('/do/incidentnote', actRoute(async r => line(r.body.note) ? `incident note ${Number(r.body.id)} ${line(r.body.note)}` : null));
app.post('/do/ticket', actRoute(async r => tok(r.body.player) && tok(r.body.code) ? `ticket issue ${tok(r.body.g)} ${tok(r.body.player)} ${tok(r.body.code)} ${line(r.body.note)}` : null));
app.post('/do/suit', actRoute(async r => tok(r.body.defendant) ? `suit file ${tok(r.body.g)} ${tok(r.body.defendant)} ${Number(r.body.damages) || 0} ${line(r.body.claim)}` : null));
app.post('/do/warrant', actRoute(async r => tok(r.body.target) ? `warrant issue ${tok(r.body.g)} ${tok(r.body.target)} ${line(r.body.reason)}` : null));

app.get('/review/:id', wrap(async (req, res) => {
  const r = await one('SELECT r.*, n.grp FROM gov_reviews r JOIN gov_nations n ON n.id=r.nation_id WHERE r.id=?', [req.params.id]);
  if (!r) return missing(req, res, 'challenge');
  const ctx = await nationCtx(r.grp); ctx.p = await powers(ctx, req.user);
  const votes = await q('SELECT * FROM gov_review_votes WHERE review_id=?', [r.id]), me = req.user?.uuid, id = hid('id', r.id), choice = [['uphold', 'Uphold: it is constitutional'], ['strike', 'Strike down']];
  const acts = [r.status === 'open' && !r.judge && r.court && (ctx.p.has('JUDGE') || ctx.p.has('APPEALS_JUDGE')) ? cmd(req, `review take ${r.id}`, 'Decide this challenge') : '',
    r.status === 'open' && me && r.judge === me ? form(req, '/do/reviewrule', id + label('Ruling', select('ruling', choice)) + label('Opinion', text('opinion', 'Your reasons', 4), 'full'), 'Enter ruling') : '',
    r.status === 'open' && !r.court && ctx.p.has('INTERPRET') ? form(req, '/do/reviewvote', id + label('Your vote', select('choice', choice)) + label('Reasons', text('reason', '', 3), 'full'), 'Vote') : '',
    r.status === 'decided' && me ? fold('Appeal this ruling', form(req, '/do/reviewappeal', id + label('Grounds', text('grounds', '', 3), 'full'), 'Appeal'), { id: 'appeal' }) : ''].join('');
  res.send(page(req, 'Constitutional challenge', `<div class="cols"><article class="card doc"><h1>${reviewTitle(r)}</h1>${r.original && r.kind !== 'question' ? `<h2>What is challenged</h2><p>${esc(r.original)}</p>` : ''}<h2>${r.kind === 'question' ? 'Question' : 'Grounds'}</h2><p>${esc(r.grounds)}</p>${r.opinion ? `<h2>Opinion</h2><p>${esc(r.opinion)}</p>` : ''}
${votes.length ? `<h2>Justices</h2><ul class="list">${votes.map(v => `<li><b>${who(v.justice)}</b> ${pill(v.choice)} ${esc(v.reason)}</li>`).join('')}</ul>` : ''}</article>
<aside>${acts ? card('Your part', acts, { cls: 'callout' }) : ''}${card('Details', facts([['Status', pills(r.status, r.ruling)], ['Court', esc(r.court || 'Supreme bench')], ['Brought by', who(r.author)], ['Judge', r.judge && who(r.judge)], ['Filed', date(r.opened)], r.decided && ['Decided', date(r.decided)], r.parent_id && ['On appeal from', `<a href="/review/${r.parent_id}">challenge ${r.parent_id}</a>`]].filter(x => x && x[1])))}</aside></div>`, ctx, '/court'));
}));

app.get('/incident/:id', wrap(async (req, res) => {
  const i = await one('SELECT i.*, n.grp FROM gov_incidents i JOIN gov_nations n ON n.id=i.nation_id WHERE i.id=?', [req.params.id]);
  if (!i) return missing(req, res, 'incident');
  const ctx = await nationCtx(i.grp); ctx.p = await powers(ctx, req.user);
  if (!incidentStaff(ctx) && !(req.user && [i.subject, i.other_player, i.reporter].includes(req.user.uuid))) return res.status(403).send(page(req, 'Restricted', card('Restricted', none('Only the people involved and the authorities can read this report.')), ctx, '/court'));
  const [events, cases] = await Promise.all([q('SELECT * FROM gov_incident_events WHERE incident_id=? ORDER BY id LIMIT 200', [i.id]), q('SELECT * FROM gov_cases WHERE nation_id=? AND incident_id=? AND sealed=0 AND expunged=0', [ctx.n.id, i.id])]);
  res.send(page(req, `Incident ${i.id}`, `<div class="cols"><article class="card doc"><h1>Incident ${i.id}</h1><p>${prose(i.details)}</p><h2>Timeline</h2>${events.length ? `<ul class="list">${events.map(e => `<li><time>${when8(e.observed)}</time> <b>${who(e.actor)}</b> ${esc(nice(e.kind))}<br><span class="muted">${prose(String(e.detail).replace(/ \[[0-9a-f-]{36}\]/g, ''))}</span></li>`).join('')}</ul>` : none('Nothing has been recorded yet.')}</article>
<aside>${card('Details', facts([['Suspect', who(i.subject)], ['Also involved', i.other_player && who(i.other_player)], ['Reported by', i.reporter ? who(i.reporter) : 'Observed by officers'], ['Happened', when8(i.occurred) + ' UTC'], ['Cases', cases.map(c => `<a href="/case/${c.id}">${caseTitle(c, i.grp)}</a>`).join('<br>')]].filter(x => x[1])))}
${card('Add to the report', fold('Add a statement', form(req, '/do/incidentnote', hid('id', i.id) + label('Statement', text('note', '', 3), 'full'), 'Add'), { id: 'note' }) + (ctx.p.has('PROSECUTE') ? fold('Open a case on this', form(req, '/do/casefile', hid('g', i.grp) + hid('incident', i.id) + label('Defendant', input('defendant', `required value="${esc(name(i.subject))}"`)), 'Open a case'), { id: 'case' }) : ''))}</aside></div>`, ctx, '/court'));
}));

app.get('/case/:id', wrap(async (req, res) => {
  const c = await one('SELECT c.*, n.grp FROM gov_cases c JOIN gov_nations n ON n.id=c.nation_id WHERE c.id=?', [req.params.id]);
  if (!c) return missing(req, res, 'case');
  const ctx = await nationCtx(c.grp); ctx.p = await powers(ctx, req.user);
  const u = req.user?.uuid;
  const party = !u ? null : u === c.judge ? 'judge' : u === c.prosecutor ? (c.kind === 'civil' ? 'plaintiff' : 'prosecution') : u === c.counsel ? 'defense' : u === c.defendant ? 'defendant' : null;
  if (c.expunged || (c.sealed && !party)) return res.status(403).send(page(req, 'Restricted', card('Restricted', none('This case is not open to the public.')), ctx, '/court'));
  if (ctx.settings.case_records_public !== 'true' && !party && !ctx.p.citizen) return res.send(page(req, 'Restricted', card('Restricted', none('Only the parties and citizens can read this court\'s records.')), ctx, '/court'));
  const [charges, evidence, filings, jurors, sections, cells, orders] = await Promise.all([
    q('SELECT * FROM gov_case_charges WHERE case_id=?', [c.id]), q('SELECT * FROM gov_case_evidence WHERE case_id=? ORDER BY id', [c.id]),
    q('SELECT * FROM gov_case_filings WHERE case_id=? ORDER BY id', [c.id]), q('SELECT * FROM gov_case_jurors WHERE case_id=?', [c.id]),
    q("SELECT * FROM gov_sections WHERE nation_id=? AND status='active' ORDER BY code", [ctx.n.id]), q('SELECT * FROM gov_cells WHERE nation_id=? ORDER BY name', [ctx.n.id]),
    party ? q("SELECT * FROM gov_civic WHERE nation_id=? AND ref_id=? AND kind IN ('plea','service','parole','probation','suspend','restrict','summon','warcrime','join') ORDER BY id", [ctx.n.id, c.id]) : []]);
  const [ballots, sittings, spoken] = await Promise.all([q('SELECT code, vote FROM gov_case_votes WHERE case_id=? AND player=?', [c.id, u || '']), q('SELECT * FROM gov_sittings WHERE case_id=? ORDER BY day', [c.id]),
    q('SELECT * FROM (SELECT * FROM gov_transcripts WHERE case_id=? ORDER BY spoken DESC, id DESC LIMIT 2000) t ORDER BY spoken, id', [c.id])]);
  const open_ = charges.filter(x => !x.verdict), juryOpen = open_.filter(x => x.decider === 'jury'), judgeOpen = open_.filter(x => x.decider === 'judge'), guilty = charges.filter(x => x.verdict === 'guilty');
  const ingame = c.venue === 'ingame', sitting = sittings.find(x => !x.ended);
  const total = k => guilty.reduce((a, x) => a + Number(x['sought_' + k] ?? 0), 0);
  /** One verdict or vote for each charge in the list. */
  const ballot = (action, xs, button, mine = {}) => xs.length === 1 && !mine[xs[0].code] ? `<p>${charged(xs[0].label)}</p><div class="row">${[['guilty', 'Guilty'], ['not_guilty', 'Not guilty']].map(([v, l]) => cmd(req, `case ${action} ${c.id} ${xs[0].code} ${v}`, l, v === 'guilty' ? '' : 'plain')).join('')}</div>`
    : form(req, `/do/case${action}`, hid('id', c.id) + xs.map(x => `<fieldset class="ballot"><legend>${charged(x.label)}</legend>${[['guilty', 'Guilty'], ['not_guilty', 'Not guilty']].map(([v, l]) => `<label class="check"><input type="radio" name="v_${esc(x.code)}" value="${v}" required${mine[x.code] === v ? ' checked' : ''}> ${l}</label>`).join('')}</fieldset>`).join(''), button, 'stack');
  const civil = c.kind === 'civil', yes = civil ? 'liable' : 'guilty', st = c.status, id = hid('id', c.id), { settings } = ctx;
  const myJury = jurors.find(j => j.player === u), over = OVER.includes(st);
  const media = url => /\.(png|jpe?g|gif|webp)$/i.test(url) ? `<img src="${esc(url)}" alt="Evidence" loading="lazy">` : /\.(mp4|webm)$/i.test(url) ? `<video src="${esc(url)}" controls></video>` : '';
  // What this person can do, most pressing first: the step the case is waiting on, then orders, then ways to end it.
  const step = [], order = [], end = [];
  /** The penalty the prosecution asks for on one charge, within its law. */
  const ask = x => { const n = (k, l, min, max) => label(l, input(k, `type="number" min="${min}" max="${max}" value="${x?.[`sought_${k}`] ?? ''}" placeholder="${x ? `${min} to ${max}` : 'up to the court'}"`), 'short'); return n('days', `Prison to ask for, ${unitOf(ctx)}`, x?.min_days ?? 0, x?.max_days ?? '') + n('fine', `Fine to ask for, ${currency(ctx)}`, x?.min_fine ?? 0, x?.max_fine ?? ''); };
  if (party === 'prosecution' && st === 'draft') {
    const offences = sections.filter(s => isOffence(s) && !charges.some(x => x.code === s.code)).sort((a, b) => a.code.localeCompare(b.code, 'en', { numeric: true }));
    step.push(offences.length ? form(req, '/do/charge', id + label('Charge', `<input name="code" list="offences" required autocomplete="off" placeholder="Type a law or its number" data-ranges>`, 'full') + ask() + `<script type="application/json" data-range-data>${JSON.stringify(Object.fromEntries(offences.map(s => [s.code, [s.min_days, s.max_days, s.min_fine, s.max_fine]]))).replace(/</g, '\\u003c')}</script><datalist id="offences">${offences.map(s => `<option value="§${esc(s.code)} ${esc(word(s.heading))}">${esc(word(s.title))}</option>`).join('')}</datalist>`, 'Add charge') : none(charges.length ? 'Every offence in the law is already charged.' : 'No law here defines an offence to charge.'),
      form(req, '/do/relief', id + label('What you ask the court for', text('text', 'A fine and return of the stolen goods.', 3, c.relief || ''), 'full'), 'Save'),
      charges.length && c.relief ? cmd(req, `case submit ${c.id}`, 'Submit to the court') : '<p class="hint">Add a charge and say what you ask for, then submit.</p>');
  }
  if (!party && st === 'filed' && ctx.p.has(c.kind === 'appeal' ? 'APPEALS_JUDGE' : 'JUDGE')) step.push(cmd(req, `case take ${c.id}`, 'Take this case as judge'));
  if (party === 'judge') {
    if (st === 'assigned') step.push(`<div class="row">${cmd(req, `case venue ${c.id} ingame`, 'Hold it in game', ingame ? '' : 'plain')}${cmd(req, `case venue ${c.id} web`, 'Hold it here', c.venue === 'web' ? '' : 'plain')}</div>`,
      form(req, '/do/schedule', id + label('Hearing', '<input type="datetime-local" name="when" required><input type="hidden" name="at" data-epoch="when">'), c.hearing_at ? 'Move the hearing' : 'Schedule'),
      `<div class="row">${!c.bench && c.kind !== 'appeal' ? cmd(req, `case jury ${c.id}`, 'Call jurors', 'plain') : ''}${ingame ? '' : cmd(req, `case convene ${c.id}`, 'Open the session')}</div>${ingame ? `<p class="hint">To start the court day, stand in the courtroom with the parties and type <code>/case start ${c.id}</code>. The trial chat opens there, and closes whenever you leave.</p>` : ''}`);
    if (st === 'in_session' && !civil && c.kind !== 'appeal') step.push(juryOpen.length ? cmd(req, `case verdict ${c.id}`, 'Read the jury\'s verdict') + (judgeOpen.length ? `<p class="hint">After that you decide ${judgeOpen.map(x => charged(x.label)).join(', ')}.</p>` : '') : ballot('verdict', judgeOpen, 'Give the verdict'));
    if (st === 'in_session' || (st === 'verdict' && sitting)) step.push(fold('End the court day', form(req, '/do/adjourn', id + label('Go on at', '<input type="datetime-local" name="when"><input type="hidden" name="at" data-epoch="when">'), 'End the day'), { id: 'adjourn' }));
    if (st === 'in_session' && civil) step.push(c.bench ? `<div class="row">${cmd(req, `case verdict ${c.id} ${yes}`, word(yes))}${cmd(req, `case verdict ${c.id} not_${yes}`, 'Not ' + yes)}</div>` : cmd(req, `case verdict ${c.id}`, 'Read the jury\'s verdict'));
    if (st === 'verdict' && !civil) step.push(form(req, '/do/sentence', id + label(`Prison, ${unitOf(ctx)}`, input('time', `type="number" min="0" value="${total('days')}"`), 'short') + label('Counted', select('mode', [['active', 'While online'], ['any', 'All the time']]))
      + label('Cell', `<select name="cell"><option value="none">No prison</option>${options(cells.map(x => x.name))}</select>`) + label(`Fine, ${currency(ctx)}`, input('fine', `type="number" min="0" value="${total('fine')}"`), 'short')
      + (settings.suspended_sentences !== 'false' && !guilty.some(x => !Number(x.suspendable)) ? fold('Suspend it', label('For how many days', input('suspend', 'type="number" min="1" max="3650"'), 'short') + label('As long as they', input('terms', 'maxlength="200" placeholder="commit no further offence"'), 'grow') + '<p class="hint">The prison time is served only if you find that the conditions were broken. Choose the cell it would be served in.</p>') : '')
      + (guilty.some(x => x.sought_days != null || x.sought_fine != null) ? `<p class="hint">Filled in with what the prosecution asks for.</p>` : ''), 'Pass sentence'));
    if (st === 'verdict' && civil) step.push(form(req, '/do/judgment', id + label(`Damages, ${currency(ctx)}`, input('damages', `type="number" min="0" max="${c.damages_requested}" value="${c.damages_requested}"`)), 'Award'));
    if (c.kind === 'appeal' && ['assigned', 'in_session'].includes(st)) step.push(`<div class="row">${[['affirm', 'Affirm'], ['reverse', 'Reverse'], ['remand', 'Send back']].map(([x, l]) => cmd(req, `case ruling ${c.id} ${x}`, l, x === 'affirm' ? '' : 'plain')).join('')}</div>`);
    if (st === 'assigned' && !civil && settings.bail_enabled === 'true') order.push(fold('Set bail', form(req, '/do/bail', id + label('Amount', input('amount', `type="number" min="0" max="${esc(settings.bail_max)}" required`)), 'Set bail'), { id: 'bail' }));
    if (['assigned', 'in_session'].includes(st)) { order.push(service(req, ctx, 'release', { caseID: c.id })); end.push(fold('Recuse yourself', form(req, '/do/recuse', id + label('Reason', input('reason', 'required maxlength="400"'), 'full'), 'Recuse'), { id: 'recuse' })); }
    if (['filed', 'assigned', 'in_session'].includes(st)) end.push(fold('Dismiss the case', form(req, '/do/dismiss', id + label('How', select('kind', [['', 'It can be brought again'], ['prejudice', 'It cannot be brought again'], ...(civil ? [['frivolous', 'It was frivolous']] : [])]).replace(' required', '')) + label('Reason', input('reason', 'maxlength="400"'), 'full'), 'Dismiss', 'danger'), { id: 'dismiss' }));
  }
  if (myJury?.status === 'invited') step.push(`<p>You are called for jury duty.</p><div class="row">${cmd(req, `case serve ${c.id} accept`, 'Accept')}${cmd(req, `case serve ${c.id} decline`, 'Decline', 'plain')}</div>`);
  const mine = Object.fromEntries(ballots.map(b => [b.code, b.vote]));
  if (myJury?.status === 'sworn' && st === 'in_session' && !civil && juryOpen.length) step.push(`<p>Your vote as a juror${juryOpen.every(x => mine[x.code]) ? '. You have voted and can still change it.' : ''}</p>` + ballot('vote', juryOpen, 'Vote', mine));
  if (myJury?.status === 'sworn' && st === 'in_session' && civil) step.push(`<p>Your vote as a juror${myJury.vote ? `: <b>${esc(nice(myJury.vote))}</b>` : ''}</p><div class="row">${cmd(req, `case vote ${c.id} ${yes}`, word(yes))}${cmd(req, `case vote ${c.id} not_${yes}`, 'Not ' + yes)}</div>`);
  if (party === 'defendant' && !over) order.push(fold('Choose a lawyer', form(req, '/do/counsel', id + label('Player', input('lawyer', 'required maxlength="16"')), 'Choose') + (settings.allow_pro_se === 'true' ? cmd(req, `case counsel ${c.id} self`, 'Represent yourself', 'plain') : ''), { id: 'counsel' }));
  if (party === 'defendant' && c.kind === 'trial' && !c.counsel && settings.public_defense !== 'off' && ['draft', 'filed', 'assigned', 'in_session'].includes(st)) step.push(cmd(req, `case defender ${c.id}`, 'Ask for a public defender'));
  if (party && party !== 'judge' && st === 'assigned' && jurors.length) order.push(fold('Strike a juror', form(req, '/do/strike', id + label('Juror', select('juror', jurors.filter(j => ['invited', 'sworn'].includes(j.status)).map(j => name(j.player)))), 'Strike'), { id: 'strike' }));
  const open = orders.map(x => `<li>${esc((CIVIC[x.kind] || [word(x.kind)])[0])} ${pill(x.state)}<br><span class="muted">${x.kind === 'plea' ? `${esc(x.amount)} ${unitOf(ctx)} in prison, fine ` : ''}${esc(/^(suspend|parole)$/.test(x.kind) ? x.detail.replace(/^\d+ \w+ /, '') : x.detail)}${/^(suspend|parole|probation)$/.test(x.kind) && Number(x.expires) ? `, until ${day(new Date(Number(x.expires)))}` : ''}</span>${x.kind === 'plea' && party === 'defendant' && x.state === 'pending' ? service(req, ctx, 'agree', { pleaID: x.id }) : ''}${x.kind === 'plea' && party === 'judge' && x.state === 'active' ? service(req, ctx, 'accept', { pleaID: x.id }) : ''}</li>`);
  if (party) order.push(...(party === 'judge' ? ['summon', 'restrict', 'contempt', 'probation', 'service', 'suspend', 'parole', 'sentence', 'seal'] : party === 'prosecution' ? ['plea', 'theory', 'warcrime'] : []).map(k => service(req, ctx, k, { caseID: c.id })));
  if ((party === 'prosecution' && st === 'draft') || (party === 'plaintiff' && ['filed', 'assigned'].includes(st))) end.push(cmd(req, `case withdraw ${c.id}`, civil ? 'Withdraw the lawsuit' : 'Drop the case', 'danger'));
  if ((c.kind === 'appeal' && st === 'decided' && c.verdict === 'affirm' && party === 'defendant') || (party && party !== 'judge' && ['verdict', 'sentenced', 'judgment', 'closed'].includes(st) && settings.appeals_enabled === 'true')) end.push(fold('Appeal', form(req, '/do/appeal', id + label('Grounds', text('grounds', '', 3), 'full'), 'File the appeal'), { id: 'appeal' }));
  if (ctx.p.has('PARDON') && !civil && ['verdict', 'sentenced'].includes(st)) end.push(cmd(req, `case pardon ${c.id}`, 'Pardon', 'danger'));
  if (ctx.p.has('OVERRIDE') && !['closed', 'dismissed', 'pardoned'].includes(st)) end.push(fold('Decide by decree', `<div class="row">${[['guilty', word(yes)], ['acquit', 'Acquit'], ['dismiss', 'Dismiss']].map(([x, l]) => cmd(req, `case override ${c.id} ${x}`, l, 'danger')).join('')}</div>`, { id: 'decree' }));
  const templates = meta.templates || [];
  const file = party ? card('Add to the case', fold('File a motion or statement', form(req, '/do/motion', id + label('Kind', `<select name="template" class="tmpl">${options(templates.map(t => [t.key, word(t.key)]))}</select>`) + '<p class="hint preview"></p>'
    + `<script type="application/json" class="tmpl-data">${JSON.stringify(Object.fromEntries(templates.map(t => [t.key, t.text]))).replace(/</g, '\\u003c')}</script>` + label('What you want to say', text('text', '', 4, '', ''), 'full'), 'File'), { id: 'motion' })
    + fold('Add evidence', form(req, '/do/evidence', id + label('Link', input('url', 'type="url" required placeholder="https://"'), 'full') + label('What it shows', input('desc', 'maxlength="200"'), 'full'), 'Add link')
      + `<form method="post" action="/case/${c.id}/upload" enctype="multipart/form-data">${hidden(req)}${label('Or a file', '<input type="file" name="file" accept="image/*,video/mp4,video/webm,application/pdf" required>', 'full')}${label('What it shows', input('desc', 'maxlength="200"'), 'full')}<button>Upload</button></form>`, { id: 'evidence' })) : '';
  const thread = filings.map(f => `<li class="${esc(f.party)}"><p class="muted small"><b>${esc(word(f.template))}</b> · ${who(f.author)}, ${esc(f.party)} · ${date(f.created)}${f.ruling ? ' ' + pill(f.ruling) : ''}</p><p>${prose(f.body)}</p>${f.ruling_note ? `<p class="muted">The court: ${esc(f.ruling_note)}</p>` : ''}
${party === 'judge' && !f.ruling && f.party !== 'judge' ? `<form method="post" action="/do/rule">${hidden(req)}${id}${hid('filing', f.id)}<input name="note" placeholder="Note (optional)" aria-label="Note" maxlength="400">${(f.template === 'OBJECTION' ? ['sustained', 'overruled'] : ['granted', 'denied']).map(x => `<button name="ruling" value="${x}" class="plain">${{ sustained: 'Sustain', overruled: 'Overrule', granted: 'Grant', denied: 'Deny' }[x]}</button>`).join('')}</form>` : ''}</li>`).join('');
  res.send(page(req, `Case ${c.id}`, `<header class="billhead"><p class="muted small"><a href="${N(c.grp)}/court">Courts</a> › Case ${c.id} · ${esc(word(c.kind === 'trial' ? 'criminal' : c.kind))}</p><h1>${caseTitle(c, c.grp)} ${pills(st, c.verdict)}</h1>
${facts([['Judge', who(c.judge)], [civil ? 'Plaintiff' : 'Prosecutor', who(c.prosecutor)], ['Defendant', who(c.defendant)], ['Defense', c.counsel ? who(c.counsel) + (c.public_defender ? ' (public defender)' : '') : 'Self'], ['Court', esc(c.court || '-')], ['Trial', (charges.some(x => x.decider === 'jury') && charges.some(x => x.decider === 'judge') ? 'By jury and judge' : charges.some(x => x.decider) ? `By ${charges[0].decider}` : c.bench || c.kind === 'appeal' ? 'By judge' : 'By jury') + (c.venue ? c.venue === 'web' ? ', on this site' : ', in game' : '')],
    ['Hearing', date(c.hearing_at)], civil ? ['Damages', `${c.damages_requested} claimed${c.damages != null ? `, ${c.damages} awarded` : ''}`] : c.bail_amount != null && ['Bail', String(c.bail_amount)], c.incident_id && ['Incident', `<a href="/incident/${c.incident_id}">${c.incident_id}</a>`]])}</header>
<div class="cols"><article class="card doc">${civil || c.kind === 'appeal' ? '' : `<h2>Charges</h2>${charges.map(x => `<section class="clause"><header><h3>${charged(x.label)}${x.theory && x.theory !== 'completed' ? ` <span class="muted">(${esc(x.theory)})</span>` : ''}</h3>${party === 'prosecution' && st === 'draft' ? cmd(req, `case uncharge ${c.id} ${x.code}`, 'Drop', 'quiet') : ''}</header>${chips(penalties(x, ctx))}
${x.verdict ? `<p class="small">${pill(x.verdict)}${x.verdict_how ? ` <span class="muted">${esc(x.verdict_how === 'judge' ? 'by the judge' : x.verdict_how.replace(/^jury (\d+)-(\d+)/, 'by the jury, $1 to $2'))}</span>` : ''}</p>` : x.decider ? `<p class="muted small">The ${esc(x.decider)} decides this charge.</p>` : ''}
${party === 'prosecution' && st === 'draft' ? form(req, '/do/charge', id + hid('code', x.code) + ask(x), 'Save') : x.sought_days != null || x.sought_fine != null ? `<p class="muted small">The prosecution asks for ${[x.sought_days != null && `${x.sought_days} ${unitOf(ctx)} in prison`, x.sought_fine != null && `a fine of ${x.sought_fine} ${currency(ctx)}`].filter(Boolean).join(' and ')}.</p>` : ''}</section>`).join('') || none('No charges yet.')}`}
<h2>${civil ? 'Claim' : c.kind === 'appeal' ? 'Grounds' : 'Asked of the court'}</h2><p>${esc(c.relief || 'Nothing yet.')}</p>
${jurors.length ? `<h2>Jury</h2><p>${jurors.map(j => `${who(j.player)} ${pill(j.status)}`).join(' ')}</p>` : ''}
${sittings.length ? `<h2>In court</h2>${sittings.map((x, i) => fold(`Day ${x.day}, ${day(x.started)}${x.ended ? '' : ' (now)'}`, `<ol class="transcript">${spoken.filter(l => l.sitting_id === x.id).map(l => l.speaker ? `<li><b>${who(l.speaker)}</b> <span class="muted small">${esc(l.part)}</span><br>${esc(l.line)}</li>` : `<li${l.part === 'court' ? ' class="note"' : ''}>${l.part === 'court' ? '' : `<b>${esc(words.cap(l.part))}</b><br>`}${esc(l.line)}</li>`).join('')}</ol>`, { id: 'day-' + x.day, open: i === sittings.length - 1 })).join('')}` : ''}
<h2>Evidence</h2>${evidence.length ? `<ul class="list evidence">${evidence.map(e => `<li><a href="${esc(e.url)}" target="_blank" rel="noopener noreferrer">${esc(e.description || e.url)}</a> <span class="muted small">from ${who(e.submitter)}</span>${media(e.url)}</li>`).join('')}</ul>` : none('None yet.')}
<h2>Filings</h2>${thread ? `<ul class="thread">${thread}</ul>` : none('None yet.')}</article>
<aside>${step.length ? card('Next step', step.join(''), { cls: 'callout' }) : ''}${file}${open.length ? card('Orders and deals', `<ul class="list">${open.join('')}</ul>`) : ''}${order.join('') ? card(party === 'judge' ? 'Orders' : 'Options', order.join('')) : ''}${end.length ? card(over ? 'After the case' : 'End the case', end.join('')) : ''}</aside></div>`, ctx, '/court'));
}));
app.post('/do/dismiss', actRoute(async r => `case dismiss ${tok(r.body.id)} ${['prejudice', 'frivolous'].includes(r.body.kind) ? r.body.kind + ' ' : ''}${line(r.body.reason)}`));
app.post('/do/charge', actRoute(async r => {
  const typed = line(r.body.code), code = (typed.match(/^§?\s*(\d+(?:\.\d+){0,4})/) || [])[1];
  const num = k => /^\d{1,6}$/.test(tok(r.body[k])) ? tok(r.body[k]) : null;
  if (num('fine') != null && num('days') == null) { r.said = 'Fill in the prison time too. Use 0 for none.'; return null; }
  const asks = num('days') == null ? '' : ` ${num('days')}${num('fine') == null ? '' : ' ' + num('fine')}`;
  if (code) return `case charge ${tok(r.body.id)} ${code}${asks}`;
  // Someone may type just the offence's name.
  const hits = typed ? await q("SELECT s.code FROM gov_sections s JOIN gov_cases c ON c.nation_id=s.nation_id WHERE c.id=? AND s.status='active' AND s.heading=?", [Number(r.body.id), typed.toUpperCase()]) : [];
  return hits.length === 1 ? `case charge ${tok(r.body.id)} ${hits[0].code}${asks}` : null;
}));
app.post('/do/relief', actRoute(async r => line(r.body.text) ? `case relief ${tok(r.body.id)} ${line(r.body.text)}` : null));
app.post('/do/schedule', actRoute(async r => {
  // app.js sends the moment in the viewer's own time zone; without it the server's zone is assumed.
  const minutes = Math.round(((Number(r.body.at) || new Date(r.body.when).getTime()) - Date.now()) / 60000);
  return minutes > 0 ? `case schedule ${tok(r.body.id)} +${minutes}m` : null;
}));
/** v_2.1=guilty and so on, as the words of a command. */
const perCharge = b => Object.entries(b).filter(([k, v]) => /^v_[\d.]+$/.test(k) && /^(not_)?guilty$/.test(v)).map(([k, v]) => `${k.slice(2)}=${v}`).join(' ');
for (const act of ['vote', 'verdict']) app.post('/do/case' + act, actRoute(async r => perCharge(r.body) ? `case ${act} ${tok(r.body.id)} ${perCharge(r.body)}` : null));
app.post('/do/adjourn', actRoute(async r => {
  const at = Number(r.body.at) || (r.body.when ? new Date(r.body.when).getTime() : 0), minutes = Math.round((at - Date.now()) / 60000);
  return !at ? `case adjourn ${tok(r.body.id)}` : minutes > 0 ? `case adjourn ${tok(r.body.id)} +${minutes}m` : null;
}));
app.post('/do/bail', actRoute(async r => `case bail ${tok(r.body.id)} ${Number(r.body.amount) || 0}`));
app.post('/do/sentence', actRoute(async r => `case sentence ${tok(r.body.id)} ${Number(r.body.time) || 0} ${tok(r.body.mode)} ${tok(r.body.cell)} ${Number(r.body.fine) || 0}${Number(r.body.suspend) > 0 ? ` suspended ${Number(r.body.suspend)}d ${line(r.body.terms)}` : ''}`));
app.post('/do/judgment', actRoute(async r => `case judgment ${tok(r.body.id)} ${Number(r.body.damages) || 0}`));
app.post('/do/counsel', actRoute(async r => tok(r.body.lawyer) ? `case counsel ${tok(r.body.id)} ${tok(r.body.lawyer)}` : null));
app.post('/do/appeal', actRoute(async r => line(r.body.grounds) ? `case appeal ${tok(r.body.id)} ${line(r.body.grounds)}` : null));
app.post('/do/strike', actRoute(async r => tok(r.body.juror) ? `case strike ${tok(r.body.id)} ${tok(r.body.juror)}` : null));
app.post('/do/motion', actRoute(async r => `case motion ${tok(r.body.id)} ${tok(r.body.template)} ${line(r.body.text)}`));
app.post('/do/rule', actRoute(async r => `case rule ${tok(r.body.id)} ${tok(r.body.filing)} ${tok(r.body.ruling)} ${line(r.body.note)}`));
app.post('/do/evidence', actRoute(async r => /^https?:\/\//.test(r.body.url || '') ? `case evidence ${tok(r.body.id)} ${tok(r.body.url)} ${line(r.body.desc)}` : null));
app.post('/do/recuse', actRoute(async r => 'case recuse ' + Number(r.body.id) + ' ' + line(r.body.reason)));

// Uploaded exhibits inherit the case's visibility, including after a later sealing order.
app.get('/uploads/:file', wrap(async (req, res) => {
  if (!/^[0-9a-f]{24}\.(png|jpg|gif|webp|mp4|webm|pdf)$/.test(req.params.file)) return res.sendStatus(404);
  const exhibit = await one(`SELECT c.*,n.grp FROM gov_case_evidence ev JOIN gov_cases c ON c.id=ev.case_id
    JOIN gov_nations n ON n.id=c.nation_id WHERE ev.url=? ORDER BY ev.id LIMIT 1`, [BASE_URL + '/uploads/' + req.params.file]);
  if (!exhibit || exhibit.expunged) return res.sendStatus(404);
  const party = req.user && [exhibit.prosecutor, exhibit.defendant, exhibit.judge, exhibit.counsel].includes(req.user.uuid);
  if (!party) {
    const ctx = await nationCtx(exhibit.grp);
    if (exhibit.sealed || (ctx.settings.case_records_public !== 'true' && !await isCitizen(ctx, req.user?.uuid))) return res.sendStatus(403);
  }
  res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; img-src 'self'; media-src 'self'" });
  res.sendFile(req.params.file, { root: path.join(__dirname, 'uploads') });
}));
app.post('/case/:id/upload', (req, res, next) => {
  if (!needUser(req, res)) return;
  one('SELECT id FROM gov_cases WHERE id=? AND expunged=0 AND ? IN (judge,counsel,prosecutor,defendant)', [req.params.id, req.user.uuid])
    .then(row => row ? next() : res.sendStatus(403), next);
}, (req, res, next) => upload.single('file')(req, res, err => {
  if (!err) return next();
  const why = err.code === 'LIMIT_FILE_SIZE' ? 'That file is over 25 MB.' : 'That file could not be uploaded.';
  if (scripted(req)) return res.json({ ok: false, text: why });
  res.status(400).send(page(req, 'Upload failed', card('Upload failed', none(why))));
}), actRoute(async r => r.file ? `case evidence ${tok(r.params.id)} ${BASE_URL}/uploads/${r.file.filename} ${line(r.body.desc || r.file.originalname)}` : null));

// ------------------------------------------------------------------ public services

// The plugin publishes its list of services with its other constitutional metadata.
const civicMenu = () => (meta.civic || '').trim().split('\n').filter(Boolean).map(row => {
  const [area, syntax] = row.trim().split('|');
  const [action, ...fields] = syntax.split(' ');
  return { area, action, fields };
});
const privateActions = new Set(['arrest', 'claim', 'link', 'release', 'decline', 'will', 'welfare', 'apply', 'bid', 'register', 'bankruptcy', 'leave', 'bounty', 'escape']);
function visibleRecord(item, ctx, user) {
  const area = civicMenu().find(x => x.action === item.kind)?.area;
  if (item.kind === 'summon' && item.detail === 'protected') return false;
  if (user && [item.actor, item.subject].includes(user.uuid)) return true;
  if (item.kind === 'arrest' || item.kind === 'claim') return ctx.p.has('INTAKE') || ctx.p.has('JUDGE');
  if (item.kind === 'apply') return ctx.p.has('REGISTRAR') || ctx.p.has('IMMIGRATION');
  if (item.kind === 'bankruptcy') return ctx.p.has('JUDGE');
  if (item.kind === 'bid') return ctx.p.has('PROCUREMENT');
  return !!area && !['Courts', 'Custody'].includes(area) && !privateActions.has(item.kind);
}

const LONG = new Set(['reason', 'details', 'text', 'statement', 'evidence', 'plan', 'duties', 'conditions', 'terms', 'message', 'description', 'donor-and-purpose', 'purpose', 'scope']);
function serviceField(ctx, f, i) {
  const n = 'f' + i, title = fieldLabel(f);
  if (f === 'numericRule') return label(title, select(n, (meta.settings || []).filter(s => s.kind === 'int').map(s => [s.key, rule(s.key)])), 'grow');
  if (f === 'observedZone') return label(title, select(n, meta.zones || []));
  if (f === 'role') return label('Office', select(n, officeNames(ctx)));
  if (f.includes('/') && !/ID|none/.test(f)) return label(title, select(n, f.split('/')));
  if ((/ID$/.test(f) || /^(amount|hours|days|units|price|budget|fine|compensation|observed|hours-from-now)$/.test(f)) && !f.includes('/')) return label(title, input(n, 'type="number" min="0" required'), 'short');
  if (LONG.has(f)) return label(title, `<textarea name="${n}" rows="2" maxlength="400" required></textarea>`, 'full');
  return label(title, input(n, 'required maxlength="400"'));
}
/** One public service as a form, folded under its title unless `bare`. Values in `preset` are filled in and not shown. */
function service(req, ctx, key, preset = {}, bare = false) {
  const spec = civicMenu().find(x => x.action === key);
  if (!spec || !req.user || ctx.settings['access_' + key] === 'off') return '';
  const [title, what] = CIVIC[key] || [word(key), ''];
  const fields = spec.fields.map((f, i) => preset[f] != null ? hid('f' + i, preset[f]) : serviceField(ctx, f, i)).join('');
  const body = (bare ? '' : `<p class="hint">${esc(what)}</p>`) + form(req, '/do/civic', hid('g', ctx.n.grp) + hid('op', key) + fields, spec.fields.every(f => preset[f] != null) ? title : 'Confirm', 'service');
  return bare ? body : fold(esc(title), body, { id: ['s', key, ...Object.values(preset)].join('-') });
}
app.post('/do/civic', actRoute(async r => {
  const spec = civicMenu().find(x => x.action === r.body.op);
  if (!spec) return null;
  const args = spec.fields.map((f, i) => i === spec.fields.length - 1 ? line(r.body['f' + i]) : tok(r.body['f' + i]));
  // Accepting someone needs no reason; turning them down does, and the plugin asks for it.
  const missing = r.body.op === 'admit' && args[1] === 'approve' ? args.slice(0, 2) : args;
  return missing.some(x => !x) ? null : ['civic', tok(r.body.g), spec.action, ...args].join(' ');
}));

const IN_GAME = { buy: 'Buy the plot in game, with the payment on you.', visit: 'Visit the prison in game.', welfare: 'Collect it in game.' };
app.get('/n/:g/services', wrap(async (req, res) => {
  const ctx = await loadNation(req, res); if (!ctx) return;
  const menu = civicMenu(), areas = [...new Set(menu.map(x => x.area))];
  const area = areas.includes(req.query.area) ? req.query.area : areas[0];
  const all = await q("SELECT * FROM gov_civic WHERE nation_id=? OR (ref_id=? AND kind IN ('embassy','truce','sanction')) ORDER BY id DESC", [ctx.n.id, ctx.n.id]);
  const rows = all.filter(x => visibleRecord(x, ctx, req.user) && (menu.find(m => m.action === x.kind)?.area === area || (area === 'Custody' && x.kind === 'arrest')));
  const items = menu.filter(x => x.area === area && ctx.settings['access_' + x.action] !== 'off').map(x => {
    const [title, what] = CIVIC[x.action] || [word(x.action), ''], access = ctx.settings['access_' + x.action];
    const body = x.action === 'intake' ? `<p>Arrests are listed on the <a href="${N(ctx.n.grp)}/court">courts page</a>.</p>` : IN_GAME[x.action] ? none(IN_GAME[x.action]) : req.user ? service(req, ctx, x.action, {}, true) : none('Sign in to use this.');
    return fold(`${esc(title)} <span class="muted">${esc(what)}</span>`, (access && access !== 'any' ? `<p class="hint">Only for the office of ${esc(nice(access))}.</p>` : '') + body, { id: 'svc-' + x.action });
  }).join('');
  const records = rows.slice(0, 100).map(x => [`<b>${esc((CIVIC[x.kind] || [word(x.kind)])[0])}</b> <span class="muted small">${x.id}</span><br><span class="small">${prose(x.detail)}</span>`, who(x.actor) + (x.subject ? ` → ${who(x.subject)}` : ''),
    Number(x.amount) ? String(x.amount) : '', pill(Number(x.expires) && x.expires <= Date.now() ? 'expired' : x.state), `<time>${when8(x.created).slice(0, 10)}</time>`]);
  res.send(page(req, 'Public services', `<nav class="areas" aria-label="Areas">${areas.map(a => `<a${a === area ? ' class="current" aria-current="page"' : ''} href="?area=${encodeURIComponent(a)}">${esc(a)}</a>`).join('')}</nav>
<div class="cols half">${card(`Public services: ${esc(area || '')}`, items || none('The game server has not published its services yet.'))}${card('Records', table(['Record', 'Who', 'Amount', 'Status', 'Date'], records, 'No records here that you can see.'))}</div>`, ctx, '/services'));
}));

async function intakePanel(req, ctx) {
  if (!ctx.p.has('INTAKE')) return '';
  const arrests = await q("SELECT * FROM gov_civic WHERE nation_id=? AND kind='arrest' AND state='active' ORDER BY id DESC LIMIT 30", [ctx.n.id]);
  if (!arrests.length) return '';
  return card('Arrests waiting for a prosecutor', arrests.map(a => {
    const fixed = { arrestID: a.id };
    return fold(`<b>${who(a.subject)}</b> <span class="muted">arrested by ${who(a.actor)}</span>`, `<p>${prose(a.detail)}</p>` + (a.ref_id ? `<p><a href="/case/${a.ref_id}">Case ${a.ref_id}</a></p>`
      : `<div class="row">${['claim', 'charge'].map(k => service(req, ctx, k, fixed, true)).join('')}</div>${service(req, ctx, 'link', fixed)}`) + service(req, ctx, 'decline', fixed), { id: 'arrest-' + a.id });
  }).join(''), { cls: 'callout' });
}

// ------------------------------------------------------------------ elections

const METHODS = { PLURALITY: 'Most votes', WINNER_TAKES_ALL: 'Winner takes all', APPROVAL: 'Approval', DHONDT: 'Proportional lists', RCV: 'Ranked choice' };
const method = m => METHODS[m] || word(m);
app.get('/n/:g/elections', wrap(async (req, res) => {
  const ctx = await loadNation(req, res); if (!ctx) return;
  const all = await q('SELECT * FROM gov_elections WHERE nation_id=? ORDER BY id DESC LIMIT 50', [ctx.n.id]);
  const row = e => [`<a href="/election/${e.id}"><b>${e.role === 'REFERENDUM' ? 'Referendum' : esc(nice(e.role))}</b></a> <span class="muted small">${e.id}</span>`, e.role === 'REFERENDUM' ? '' : esc(method(e.method)), e.role === 'REFERENDUM' ? '' : plural(e.seats, 'seat'), pill(e.status), date(e.closes)];
  const live = e => ['filing', 'voting', 'counted'].includes(e.status), heads = ['Election', 'Method', 'Seats', 'Status', 'Closes'];
  const methods = meta.methods || [];
  res.send(page(req, `Elections in ${ctx.n.grp}`, `<div class="cols"><div>${card('Under way', table(heads, all.filter(live).map(row), 'No election is under way.'))}${card('Past elections', table(heads, all.filter(e => !live(e)).map(row), 'No past elections.'))}</div>
<aside>${ctx.p.has('SUPERVISE_ELECTION') ? card('Call an election', form(req, '/do/election', hid('g', ctx.n.grp) + label('For', select('role', [['REFERENDUM', 'Referendum'], ...officeNames(ctx).map(r => [r, nice(r)])], { sel: officeNames(ctx)[0] }))
    + label('Method', select('method', methods.map(m => [m.key, method(m.key)]))) + label('Hours of voting', input('hours', 'type="number" min="1" value="48" required')) + label('Seats', input('seats', 'type="number" min="1" value="1" required')) + label('Who may vote', select('electorate', ctx.roles.map(r => r.name), { sel: 'Citizen' })), 'Call the election', 'stack')) : ''}
${methods.length ? card('Voting methods', methods.map(m => `<p><b>${esc(method(m.key))}</b><br><span class="muted">${esc(m.description.replace(/[<>]/g, ''))}</span></p>`).join('')) : ''}</aside></div>`, ctx));
}));
app.post('/do/election', actRoute(async r => r.body.role === 'REFERENDUM' ? `election create ${tok(r.body.g)} REFERENDUM ${Number(r.body.hours) || 48} ${tok(r.body.electorate)}`
  : `election create ${tok(r.body.g)} ${tok(r.body.role)} ${tok(r.body.method)} ${Number(r.body.hours) || 48} ${Number(r.body.seats) || 1} ${tok(r.body.electorate)}`));

/** What a ballot measure asks: a question, a bill, or a change to the government. */
const measureFields = (ctx, d) => label('Ask voters about', select('measure', [['question', 'A question'], ['bill', 'A bill'], ['change', 'A change to the government']], { extra: 'data-switch="measure"' }))
  + when('measure', 'question', label('Question', input('question', 'required minlength="5" maxlength="400" placeholder="Should we build a library?"'), 'full'), true) + when('measure', 'bill', label('Bill no.', input('bill', 'type="number" min="1" required'), 'short')) + when('measure', 'change', changeFields(ctx, d));
const measureSpec = b => { if (b.measure === 'question') return line(b.question) && 'question ' + line(b.question); if (b.measure === 'bill') return Number(b.bill) > 0 && 'bill ' + Number(b.bill); return changeArgs(b)?.join(' '); };
app.post('/do/petition', actRoute(async r => { const s = measureSpec(r.body); return s ? `petition create ${tok(r.body.g)} ${Number(r.body.election) || 0} ${s}` : null; }));
app.post('/do/measure', actRoute(async r => { const s = measureSpec(r.body); return s ? `leg propose ${tok(r.body.g)} measure ${Number(r.body.election) || 0} ${s}` : null; }));

app.get('/election/:id', wrap(async (req, res) => {
  const e = await one('SELECT e.*, n.grp FROM gov_elections e JOIN gov_nations n ON n.id=e.nation_id WHERE e.id=?', [req.params.id]);
  if (!e) return missing(req, res, 'election');
  const ctx = await nationCtx(e.grp); ctx.p = await powers(ctx, req.user);
  const [manifest, results, measures, petitions] = await Promise.all([q('SELECT player,party,statement FROM gov_candidates WHERE election_id=? ORDER BY filed,player', [e.id]), q('SELECT * FROM gov_election_results WHERE election_id=? ORDER BY votes DESC', [e.id]),
    q('SELECT * FROM gov_measures WHERE election_id=? ORDER BY id', [e.id]), q('SELECT p.*, (SELECT COUNT(*) FROM gov_petition_signatures s WHERE s.petition_id=p.id) sigs FROM gov_petitions p WHERE election_id=? ORDER BY id', [e.id])]);
  const cands = manifest.map(r => r.player), referendum = e.role === 'REFERENDUM';
  const candidate = id => { const m = manifest.find(r => r.player === id); return `<span><b>${who(id)}</b> <span class="muted">${esc(m?.party || 'Independent')}</span>${m?.statement ? `<br><span class="muted small">${esc(m.statement)}</span>` : ''}</span>`; };
  const turnout = (await one('SELECT COUNT(*) c FROM gov_voters WHERE election_id=?', [e.id])).c;
  const voted = req.user ? (await one('SELECT COUNT(*) c FROM gov_voters WHERE election_id=? AND voter=?', [e.id, req.user.uuid])).c > 0 : false;
  const sup = ctx.p.has('SUPERVISE_ELECTION'), polls = ctx.p.has('CHECK_POLLS'), run = [];
  const [staff, audits, certs, rerun] = await Promise.all([q('SELECT * FROM gov_election_staff WHERE election_id=?', [e.id]), q('SELECT * FROM gov_election_audits WHERE election_id=?', [e.id]), q('SELECT checker FROM gov_certifications WHERE election_id=?', [e.id]), one('SELECT id FROM gov_elections WHERE rerun_of=?', [e.id])]);
  const me = req.user?.uuid, ran = staff.find(x => x.player === me), stands = cands.includes(me), checked = ctx.settings.poll_checker_required !== 'false', mayRun = ctx.settings.supervisor_may_run !== 'false';
  const decides = me && !stands && (checked ? polls && !ran : polls || sup), audited = audits.some(x => x.player === me);
  if (req.user && e.status === 'filing' && !referendum) run.push(ran && !Number(ran.stood_down) && !mayRun ? '<p>You run this election, so you cannot stand in it.</p>' + cmd(req, `election handover ${e.id}`, 'Hand it over so you can stand', 'plain') : cands.includes(req.user.uuid) ? cmd(req, `election withdraw ${e.id}`, 'Withdraw from the race', 'plain') : cmd(req, `election run ${e.id}`, 'Run for this office'));
  if (sup && (mayRun || !stands) && e.status === 'filing') run.push(cmd(req, `election open ${e.id}`, 'Open voting'));
  if (stands && ran && ['filing', 'voting', 'counted'].includes(e.status)) run.push('<p class="hint">You run this election and stand in it, so someone independent decides about the result.</p>');
  if (sup && e.status === 'voting' && ctx.settings.election_auto_count === 'false' && msOf(e.closes) < Date.now()) run.push(cmd(req, `election tally ${e.id}`, 'Count the votes'));
  if ((sup || polls) && e.status === 'counted') run.push(cmd(req, `election audit ${e.id}`, audited ? 'Audit the ballots again' : 'Audit the ballots', audited || !decides ? 'plain' : ''));
  if (decides && e.status === 'counted') run.push(audited ? cmd(req, `election certify ${e.id}`, 'Certify the result') + fold('Reject the result', form(req, '/do/withreason', hid('do', 'election reject') + hid('id', e.id) + label('What was wrong', '<textarea name="reason" required minlength="10" maxlength="500" rows="3"></textarea>', 'grow') + '<p class="hint">Everyone can read this. The same people are then voted on again.</p>', 'Reject it', 'danger stack'), { id: 'reject' }) : '<p class="hint">Audit the ballots before you decide.</p>');
  // What happens next, and what the legislature can do when a job is empty.
  const hours = Number(ctx.settings.election_staff_hours ?? 48), step = e.alert_step || '', due = e.alerted && hours ? date(dbTime(Math.max(msOf(e.alerted) + hours * 36e5, e.status === 'filing' && e.notice_until ? msOf(e.notice_until) : 0))) : null, perm = e.status === 'counted' && checked ? 'CHECK_POLLS' : 'SUPERVISE_ELECTION';
  const empty = /[02]$/.test(step) && (step.startsWith('open') ? e.status === 'filing' : step.startsWith('certify') ? e.status === 'counted' : e.status === 'voting');
  const jobs = ctx.roles.filter(r => r.perms.includes(perm) && r.name !== 'Citizen' && r.appointed_by === 'LEGISLATURE');
  const what = { filing: 'open the vote', voting: 'count the votes', counted: 'certify the result' }[e.status];
  const waits = empty ? card(perm === 'CHECK_POLLS' ? 'No poll checker' : 'No election supervisor', `<p>There is nobody who can ${what}.${due ? ` If nobody is appointed by <b>${due}</b>, it happens by itself.` : ''}</p>`
    + (ctx.p.has('PROPOSE') && jobs.length ? form(req, '/do/electionstaff', hid('g', e.grp) + hid('role', jobs[0].name) + label(`Propose ${/^[aeiou]/i.test(jobs[0].name) ? 'an' : 'a'} ${nice(jobs[0].name)}`, input('player', 'required maxlength="16" placeholder="Player"')), 'Put to a vote') : ''), { cls: 'callout' })
    : e.status === 'counted' ? card('Not final yet', `<p>${checked ? 'A poll checker' : 'An official'} audits the ballots, then certifies or rejects the result.${due ? ` If nobody does by <b>${due}</b>, the result stands.` : ''}</p>`) : e.status === 'filing' && due && step ? card('', `<p>Voting opens by <b>${due}</b> at the latest.</p>`) : '';
  let ballot = '';
  if (e.status === 'voting' && req.user && !voted) {
    const many = e.method === 'APPROVAL' || (e.method === 'PLURALITY' && e.seats > 1), asked = measures.filter(m => m.status === 'ballot');
    ballot = card('Your ballot', ctx.settings.web_voting === 'true' || ctx.settings.absentee === 'true' || Number(e.auto) ? form(req, '/do/webvote', hid('id', e.id) + hid('method', e.method)
      + (e.method === 'RCV' ? cands.map(c => `<label class="choice"><select name="r_${esc(c)}" aria-label="Rank"><option value="">-</option>${cands.map((_, i) => `<option>${i + 1}</option>`).join('')}</select>${candidate(c)}</label>`) : cands.map(c => `<label class="choice"><input type="${many ? 'checkbox' : 'radio'}" name="pick" value="${esc(c)}">${candidate(c)}</label>`)).join('')
      + asked.map(m => `<label class="choice"><select name="m_${m.id}"><option value="">Abstain</option><option value="yes">Yes</option><option value="no">No</option></select><span>${esc(m.question)}</span></label>`).join('')
      + `<p class="hint">${e.method === 'RCV' ? 'Number your choices. 1 is your favourite. ' : many && e.method === 'PLURALITY' ? `Pick up to ${e.seats}. ` : ''}Your ballot is stored without your name.</p>`, 'Cast ballot', 'ballot') : none('Vote in game at a ballot box. This nation does not allow voting on the website.'), { cls: 'callout' });
  }
  const mayPetition = ctx.settings.measures_by !== 'legislature', mayPropose = ctx.settings.measures_by !== 'initiative' && ctx.p.has('PROPOSE');
  const add = e.status === 'filing' && req.user && ctx.settings.ballot_measures === 'true' && (mayPetition || mayPropose) ? await changeData(ctx) : null, base = hid('g', e.grp) + hid('election', e.id);
  res.send(page(req, referendum ? 'Referendum' : `Election: ${nice(e.role)}`, `<div class="cols"><article class="card"><h1>${referendum ? 'Referendum' : `Election: ${esc(nice(e.role))}`} ${pill(e.status)}</h1>
${facts([!referendum && ['Method', esc(method(e.method))], !referendum && ['Seats', String(e.seats)], ['Voters', esc(nice(e.electorate))], ['Supervisor', e.supervisor === NOBODY ? (Number(e.auto) ? 'None, it runs by itself' : 'None') : who(e.supervisor)], e.status === 'certified' && ['Certified by', certs.length ? certs.map(c => who(c.checker)).join(', ') : 'Nobody in time, so it stood'], e.closes && ['Closes', date(e.closes)], ['Ballots cast', String(turnout)]])}
${e.status === 'rejected' ? `<h2>Rejected</h2><p>${esc(e.reject_reason)}</p><p class="muted small">${e.rejected_by ? `By ${who(e.rejected_by)}. ` : ''}${rerun ? `Everyone votes again in <a href="/election/${rerun.id}">election ${rerun.id}</a>.` : ''}</p>` : ''}${e.rerun_of ? `<p class="muted">This vote is held again because the <a href="/election/${e.rerun_of}">first result</a> was rejected.</p>` : ''}
${results.length ? `<h2>${e.status === 'counted' ? 'Provisional result' : e.status === 'rejected' ? 'The rejected result' : 'Result'}</h2>${table(null, results.map(r => [candidate(r.player), plural(r.votes, 'vote')]))}` : referendum ? '' : `<h2>Candidates</h2>${cands.length ? `<ul class="list">${cands.map(c => `<li>${candidate(c)}</li>`).join('')}</ul>` : none('Nobody is running yet.')}`}
${measures.length ? `<h2>Measures</h2>${table(null, measures.map(m => [esc(m.question) + `<br><span class="muted small">${esc(word(m.origin))}</span>`, m.status === 'ballot' ? '' : `${m.yes}–${m.no}`, pill(m.status)]))}` : ''}
${petitions.length ? `<h2>Petitions</h2>${table(null, petitions.map(p => [esc(p.question), plural(p.sigs, 'signature'), p.status === 'open' && req.user ? cmd(req, `petition sign ${p.id}`, 'Sign', 'quiet') : pill(p.status)]))}` : ''}</article>
<aside>${waits}${ballot}${voted ? card('', '<p class="good">You have voted.</p>') : ''}${run.length ? card('Actions', run.join('')) : ''}
${add ? card('Put something on this ballot', (mayPetition ? fold('Start a petition', form(req, '/do/petition', base + measureFields(ctx, add), 'Start the petition', 'change stack'), { id: 'petition' }) : '') + (mayPropose ? fold('Propose it in the legislature', form(req, '/do/measure', base + measureFields(ctx, add), 'Open a vote', 'change stack'), { id: 'measure' }) : '')) : ''}</aside></div>`, ctx, '/elections'));
}));
app.post('/do/electionstaff', actRoute(async r => tok(r.body.player) && tok(r.body.role) ? `leg propose ${tok(r.body.g)} appoint ${tok(r.body.role)} ${tok(r.body.player)}` : null));
app.post('/do/webvote', actRoute(async r => {
  const picks = r.body.method === 'RCV' ? Object.entries(r.body).filter(([k, v]) => k.startsWith('r_') && v).sort((a, b) => Number(a[1]) - Number(b[1])).map(([k]) => k.slice(2)) : [].concat(r.body.pick || []);
  const answers = Object.entries(r.body).filter(([k, v]) => k.startsWith('m_') && (v === 'yes' || v === 'no')).map(([k, v]) => `${Number(k.slice(2))}=${v}`);
  return picks.length || answers.length ? `election webvote ${tok(r.body.id)} ${picks.length ? picks.map(tok).join(',') : '-'} ${answers.join(',')}` : null;
}));

// ------------------------------------------------------------------ diplomacy

app.get('/n/:g/diplomacy', wrap(async (req, res) => {
  const ctx = await loadNation(req, res); if (!ctx) return;
  const id = ctx.n.id, g = hid('g', ctx.n.grp);
  const [treaties, extra, nations, cells] = await Promise.all([q('SELECT t.*, p.status pstatus FROM gov_treaties t JOIN gov_treaty_parties p ON p.treaty_id=t.id WHERE p.nation_id=? ORDER BY t.id DESC', [id]),
    q('SELECT * FROM gov_extraditions WHERE from_nation=? OR to_nation=? ORDER BY id DESC LIMIT 50', [id, id]), q('SELECT id, grp FROM gov_nations ORDER BY grp'), q('SELECT name FROM gov_cells WHERE nation_id=? ORDER BY name', [id])]);
  const ng = x => esc(nations.find(n => n.id === x)?.grp || 'a former nation'), others = nations.filter(x => x.id !== id).map(x => [x.grp, x.grp]);
  res.send(page(req, `Diplomacy of ${ctx.n.grp}`, `<div class="cols"><div>${card('Treaties', table(['Treaty', 'Status', 'Our answer'], treaties.map(t => [`<a href="/treaty/${t.id}"><b>${esc(t.title)}</b></a>`, pill(t.status), pill(t.pstatus)]), 'No treaties.'))}
${card('Extraditions', table(null, extra.map(x => [`<b>${who(x.player)}</b><br><span class="muted small">${ng(x.to_nation)} to ${ng(x.from_nation)} · ${esc(nice(x.kind).toLowerCase())}</span>`, x.status === 'pending' && x.to_nation === id && ctx.p.has('EXTRADITE') ? `<div class="row">${cmd(req, `extradite approve ${x.id}`, 'Approve')}${cmd(req, `extradite deny ${x.id}`, 'Deny', 'danger')}</div>` : pill(x.status)]), 'No extraditions.'))}</div>
<aside>${ctx.p.has('NEGOTIATE_TREATY') ? card('Draft a treaty', form(req, '/do/treatynew', g + label('Title', input('title', 'required maxlength="128" placeholder="Treaty of Veridia"')), 'Start writing', 'stack')) : ''}
${ctx.p.has('EXTRADITE') && others.length ? card('Request an extradition', form(req, '/do/extradite', g + label('Held by', select('to', others)) + label('Player', input('player', 'required maxlength="16"')) + label('On the basis of', select('basis', [['warrant', 'A warrant'], ['case', 'A case']])) + label('Its number', input('bid', 'type="number" min="1" required')) + label('Our cell', select('cell', cells.map(x => x.name))), 'Request', 'stack') + '<p class="hint">Needs a treaty in force that covers extradition.</p>') : ''}</aside></div>`, ctx));
}));
app.post('/do/treatynew', actRoute(async r => line(r.body.title) ? `treaty create ${tok(r.body.g)} ${line(r.body.title)}` : null));
app.post('/do/extradite', actRoute(async r => tok(r.body.cell) ? `extradite request ${tok(r.body.g)} ${tok(r.body.to)} ${tok(r.body.player)} ${tok(r.body.basis)} ${Number(r.body.bid) || 0} ${tok(r.body.cell)}` : null));

app.get('/treaty/:id', wrap(async (req, res) => {
  const t = await one('SELECT t.*, n.grp author_grp FROM gov_treaties t JOIN gov_nations n ON n.id=t.author_nation WHERE t.id=?', [req.params.id]);
  if (!t) return missing(req, res, 'treaty');
  const [parties, clauses, nations] = await Promise.all([q('SELECT p.*, n.grp FROM gov_treaty_parties p JOIN gov_nations n ON n.id=p.nation_id WHERE p.treaty_id=?', [t.id]), q('SELECT * FROM gov_treaty_clauses WHERE treaty_id=? ORDER BY id', [t.id]), q('SELECT grp FROM gov_nations ORDER BY grp')]);
  const ctx = await nationCtx(t.author_grp); ctx.p = await powers(ctx, req.user);
  const editing = t.status === 'draft' && ctx.p.has('NEGOTIATE_TREATY'), signing = [], id = hid('id', t.id);
  for (const p of parties) {
    if (!(await powers(await nationCtx(p.grp), req.user)).has('SIGN_TREATY')) continue;
    if (t.status === 'sent' && p.status === 'invited') signing.push(`<p>For <b>${esc(p.grp)}</b></p><div class="row">${cmd(req, `treaty sign ${t.id} ${p.grp}`, 'Sign')}${cmd(req, `treaty reject ${t.id} ${p.grp}`, 'Reject', 'danger')}</div>`);
    if (t.status === 'active') signing.push(cmd(req, `treaty withdraw ${t.id} ${p.grp}`, `Withdraw ${p.grp}`, 'danger'));
  }
  res.send(page(req, t.title, `<header class="billhead"><p class="muted small"><a href="${N(t.author_grp)}/diplomacy">Diplomacy</a> › Treaty ${t.id} · drafted by ${esc(t.author_grp)}</p><h1>${esc(t.title)} ${pill(t.status)}</h1></header>
<div class="cols"><article class="card doc">${t.preamble ? `<p class="preamble">${esc(t.preamble)}</p>` : ''}${editing ? fold(t.preamble ? 'Edit preamble' : 'Add a preamble', form(req, '/do/treatypre', id + label('Preamble', text('text', '', 3, t.preamble || '', ''), 'full'), 'Save preamble'), { id: 'edit-preamble' }) : ''}
${clauses.map((c, i) => `<section class="clause"><header><h3>Article ${i + 1}. ${esc(word(c.type))}</h3>${editing ? cmd(req, `treaty unclause ${t.id} ${c.id}`, 'Remove', 'quiet') : ''}</header><p>${esc(c.text)}</p></section>`).join('') || none('No articles yet.')}
${editing ? fold('Add an article', form(req, '/do/clause', id + label('About', select('type', (meta.clauses || []).map(c => [c.key, word(c.key)])), 'grow') + label('Wording (leave empty for the usual text)', text('text', '', 3, '', ''), 'full'), 'Add article'), { id: 'add-article', cls: 'add' }) : ''}</article>
<aside>${signing.length ? card('Your decision', signing.join(''), { cls: 'callout' }) : ''}${editing ? card('Ready?', form(req, '/do/invite', id + label('Invite a nation', select('nation', nations.filter(n => n.grp !== t.author_grp && !parties.some(p => p.grp === n.grp)).map(n => [n.grp, n.grp]))), 'Invite', 'stack') + cmd(req, `treaty send ${t.id}`, 'Send for signature')) : ''}
${card('Signatories', table(null, parties.map(p => [`<b>${esc(p.grp)}</b>${p.signed_by ? `<br><span class="muted small">${who(p.signed_by)}, ${day(p.signed_at)}</span>` : ''}`, pill(p.status)])) + (t.effective ? `<p class="hint">In force since ${day(t.effective)}.</p>` : ''))}</aside></div>`, ctx, '/diplomacy'));
}));
app.post('/do/treatypre', actRoute(async r => `treaty preamble ${tok(r.body.id)} ${line(r.body.text)}`));
app.post('/do/clause', actRoute(async r => `treaty clause ${tok(r.body.id)} ${tok(r.body.type)} ${line(r.body.text)}`));
app.post('/do/invite', actRoute(async r => tok(r.body.nation) ? `treaty invite ${tok(r.body.id)} ${tok(r.body.nation)}` : null));

// ------------------------------------------------------------------ treasury, land, business, departments, war

app.get('/n/:g/treasury', wrap(async (req, res) => {
  const ctx = await loadNation(req, res); if (!ctx) return;
  const id = ctx.n.id, cur = currency(ctx), g = hid('g', ctx.n.grp), direct = ctx.p.has('AMEND');
  const [accounts, owed, salaries, bonuses, rules, ledger, vaults, due] = await Promise.all([q('SELECT kind, SUM(balance) b FROM gov_accounts WHERE nation_id=? GROUP BY kind', [id]),
    q("SELECT owner, balance FROM gov_accounts WHERE nation_id=? AND kind='wages' AND balance<>0 ORDER BY balance DESC LIMIT 20", [id]), q('SELECT * FROM gov_salaries WHERE nation_id=? ORDER BY amount DESC', [id]),
    q('SELECT * FROM gov_case_pay WHERE nation_id=? ORDER BY role', [id]).catch(() => []), q('SELECT * FROM gov_tax_rules WHERE nation_id=? ORDER BY k', [id]), q('SELECT * FROM gov_ledger WHERE nation_id=? ORDER BY id DESC LIMIT 30', [id]),
    q('SELECT * FROM gov_vaults WHERE nation_id=?', [id]), one("SELECT COALESCE(SUM(amount-paid),0) s FROM gov_tax_bills WHERE nation_id=? AND status IN ('unpaid','delinquent')", [id])]);
  const acct = Object.fromEntries(accounts.map(r => [r.kind, Number(r.b)]));
  const cash = acct.cash || 0, net = cash - (acct.wages || 0) - (acct.owed_nation || 0), money = n => n ? `<span class="${n < 0 ? 'bad' : 'good'}">${n > 0 ? '+' : ''}${n}</span>` : '';
  res.send(page(req, `Treasury of ${ctx.n.grp}`, `<ul class="stats"><li><b>${cash}</b> in the vaults</li><li><b>${acct.wages || 0}</b> owed to people</li>${acct.owed_nation ? `<li><b>${acct.owed_nation}</b> owed to nations</li>` : ''}<li><b class="${net < 0 ? 'bad' : ''}">${net}</b> ${net < 0 ? 'net, in debt' : 'net balance'}</li><li><b>${due?.s ?? 0}</b> taxes due</li></ul>
<div class="cols"><div>${card('Ledger', table(['Date', 'Entry', 'Cash', 'Owed'], ledger.map(l => [`<time>${date(l.created)}</time>`, `${prose(l.memo)} <span class="muted small">${esc(nice(l.kind).toLowerCase())}</span>`, money(l.cash_delta), l.owed_delta || '']), 'No entries yet.'), { side: `amounts in ${esc(cur)}` })}</div>
<aside>${ctx.p.has('TREASURER') ? card('Pay someone', form(req, '/do/spend', g + label('Player', input('player', 'required maxlength="16"')) + label('Amount', input('amount', 'type="number" min="1" required')) + label('For', input('purpose', 'required maxlength="200"')), 'Pay', 'stack')) : ''}
${card('Payroll', table(null, salaries.map(s => [esc(nice(s.role)), String(s.amount)]).concat(bonuses.map(b => [`${esc(nice(b.role))} <span class="muted small">per case won</span>`, esc(words.bonus(b.rule_text))])), 'No salaries.') + `<p class="hint">${ctx.settings.payroll_enabled === 'true' ? `Paid every ${esc(ctx.settings.payroll_period_hours)} hours.` : 'Payday is switched off.'} Salaries change by law.</p>`
    + (ctx.p.has('PAYROLL') ? cmd(req, `payroll run ${ctx.n.grp}`, 'Run payday now', 'plain') : '') + (owed.length ? fold(`Wages not yet collected`, table(null, owed.map(o => [who(o.owner), String(o.balance)]))) : ''))}
${card('Taxes', table(null, rules.filter(r => !/^(rent|license|status)\./.test(r.k)).map(r => [esc(words.TAX_FIELDS[r.k] || word(r.k.replace(/^property\.rate\./, 'Property tax rate, '))), `<b>${esc(r.k === 'income.brackets' ? words.brackets(r.v) : r.k === 'period.hours' ? words.every(r.v) : nice(r.v))}</b>`]), 'No taxes.') + `<p class="hint">Collected ${esc(words.every((ctx.settings.tax_period_by_law !== 'false' && rules.find(r => r.k === 'period.hours')?.v) || ctx.settings.tax_period_hours))}, at most ${esc(ctx.settings.tax_max_percent)}%.</p>`
    + (req.user && (direct || ctx.p.has('PROPOSE')) ? fold(direct ? 'Set a tax' : 'Propose a tax', form(req, '/do/taxset', g + hid('direct', direct ? 1 : '') + changeFields(ctx, null, ['taxset']), direct ? 'Set' : 'Open a vote', 'change stack'), { id: 'settax' }) : ''))}</aside></div>`, ctx));
}));
app.post('/do/spend', actRoute(async r => tok(r.body.player) && Number(r.body.amount) > 0 ? `treasury spend ${tok(r.body.g)} ${tok(r.body.player)} ${Number(r.body.amount)} ${line(r.body.purpose)}` : null));
app.post('/do/taxset', actRoute(async r => { const a = changeArgs({ ...r.body, kind: 'taxset' }); return a ? (r.body.direct ? `tax set ${tok(r.body.g)} ${a.slice(1).join(' ')}` : `leg propose ${tok(r.body.g)} ${a.join(' ')}`) : null; }));

app.get('/n/:g/land', wrap(async (req, res) => {
  const ctx = await loadNation(req, res); if (!ctx) return;
  const me = req.user?.uuid, g = hid('g', ctx.n.grp), direct = ctx.p.has('AMEND');
  const [limits, offers] = await Promise.all([q("SELECT * FROM gov_tax_rules WHERE nation_id=? AND k LIKE 'rent.%' ORDER BY k", [ctx.n.id]),
    q('SELECT o.*, p.name FROM gov_rent_offers o JOIN gov_plots p ON p.id=o.plot_id WHERE p.nation_id=? AND ? IN (o.tenant, o.landlord)', [ctx.n.id, me || ''])]);
  const [moves, sales] = await Promise.all([q('SELECT t.* FROM gov_plot_transfers t JOIN gov_plots p ON p.id=t.plot_id WHERE p.nation_id=?', [ctx.n.id]), q("SELECT * FROM gov_civic WHERE nation_id=? AND kind='sell' AND state='review' AND expires>?", [ctx.n.id, Date.now()])]);
  const [plots, tenants, firms] = await Promise.all([q("SELECT * FROM gov_plots WHERE nation_id=? AND status IN ('active','pending') ORDER BY id", [ctx.n.id]), q('SELECT t.* FROM gov_plot_tenants t JOIN gov_plots p ON p.id=t.plot_id WHERE p.nation_id=?', [ctx.n.id]), q('SELECT id, name, owner FROM gov_businesses WHERE nation_id=?', [ctx.n.id])]);
  const landlord = p => p.owner_type === 'player' ? p.owner : firms.find(b => String(b.id) === String(p.owner) && p.owner_type === 'business')?.owner;
  const biz = Object.fromEntries(firms.map(b => [String(b.id), b.name]));
  const owner = p => p.owner_type === 'player' ? name(p.owner) : p.owner_type === 'business' ? (biz[p.owner] || 'business ' + p.owner) : 'the nation';
  const colors = { residential: '#4a7c59', commercial: '#3b6ea5', industrial: '#8a6d3b', agricultural: '#9fb33a', government: '#7a1f2b', military: '#555', public: '#b08fc7' };
  let map = '';
  if (plots.length) {
    const minX = Math.min(...plots.map(p => p.x1)), maxX = Math.max(...plots.map(p => p.x2)), minZ = Math.min(...plots.map(p => p.z1)), maxZ = Math.max(...plots.map(p => p.z2));
    const w = Math.max(maxX - minX + 1, 10), h = Math.max(maxZ - minZ + 1, 10);
    map = `<svg viewBox="${minX - 2} ${minZ - 2} ${w + 4} ${h + 4}" class="plotmap" role="img" aria-label="Map of the plots">${plots.map(p => `<g><title>${esc(p.name)}, ${esc(p.zone)}, owned by ${esc(owner(p))}</title>
<rect x="${p.x1}" y="${p.z1}" width="${p.x2 - p.x1 + 1}" height="${p.z2 - p.z1 + 1}" fill="${colors[p.zone] || '#888'}" fill-opacity="${p.status === 'pending' ? 0.3 : 0.65}" stroke="#000" stroke-width="${Math.max(w, h) / 300}"/>
<text x="${(p.x1 + p.x2) / 2}" y="${(p.z1 + p.z2) / 2}" font-size="${Math.max(w, h) / 40}" text-anchor="middle" fill="#fff">${p.id}</text></g>`).join('')}</svg>
<p class="legend small">${Object.entries(colors).map(([z, c]) => `<span><i style="background:${c}"></i>${z}</span>`).join('')}</p>`;
  }
  const row = p => [`<b>${esc(p.name)}</b> <span class="muted small">${p.id}</span><br><span class="muted small">${esc(p.zone)} · ${(p.x2 - p.x1 + 1) * (p.z2 - p.z1 + 1)} blocks</span>`, esc(owner(p)), String(p.value),
    tenants.filter(t => t.plot_id === p.id).map(t => who(t.tenant) + `<br><span class="muted small">${t.rent ? `${t.rent} ${words.every(t.every_hours)}` : 'no rent'}${t.pending_rent != null ? `, ${t.pending_rent} ${words.every(t.pending_every || t.every_hours)} from ${day(t.rent_effective_at)}` : ''}${t.evict_at ? ', leaving' : ''}</span>`).join('<br>'),
    p.status === 'pending' ? (ctx.p.has('MANAGE_PLOTS') ? `<div class="row">${cmd(req, `plot approve ${p.id}`, 'Approve')}${cmd(req, `plot deny ${p.id}`, 'Deny', 'danger')}</div>` : pill('pending')) : ctx.p.has('ASSESS') ? form(req, '/do/assess', hid('id', p.id) + `<input name="value" type="number" min="0" value="${p.value}" aria-label="Value" required>`, 'Assess', 'inline') : ''];
  const offered = offers.filter(o => o.tenant === me).map(o => `<p>${who(o.landlord)} offers you <b>${esc(o.name)}</b> for ${o.rent ? `${o.rent} ${esc(currency(ctx))} ${words.every(o.every_hours)}. The first payment is due when you accept.` : 'no rent.'}</p><div class="row">${cmd(req, `plot accept ${o.plot_id}`, 'Accept')}${cmd(req, `plot decline ${o.plot_id}`, 'Decline', 'plain')}</div>`);
  const own = me ? plots.filter(p => p.status === 'active' && landlord(p) === me) : [], renting = tenants.filter(t => t.tenant === me);
  const terms = (p, t) => form(req, '/do/rent', hid('id', p.id) + (t ? hid('tenant', name(t.tenant)) : label('Player', input('tenant', 'required maxlength="16"'))) + label(`Rent, ${currency(ctx)}`, input('rent', `type="number" min="0" value="${t ? t.rent : ''}" required`), 'short')
    + label('Paid every', input('every', `type="number" min="1" value="${t ? t.every_hours % 24 ? t.every_hours : t.every_hours / 24 : 7}" required`), 'short') + label('Unit', select('unit', [['days', 'Days'], ['weeks', 'Weeks'], ['hours', 'Hours']], { sel: t && t.every_hours % 24 ? 'hours' : 'days' }), 'short'), t ? 'Change' : 'Offer it');
  const waiting = [...moves.map(m => [m.plot_id, m.asked_by, m.owner_type === 'player' ? who(m.owner) : m.owner_type === 'business' ? esc(firms.find(b => String(b.id) === String(m.owner))?.name || 'a business') : 'the nation', '']), ...sales.map(e => [e.ref_id, e.actor, who(e.subject), ` for ${e.amount} ${esc(currency(ctx))}`])];
  const mineCards = (waiting.length && ctx.p.has('MANAGE_PLOTS') ? card('Transfers to approve', waiting.map(([id, by, to, price]) => `<p>${who(by)} wants to transfer <b>${esc(plots.find(p => p.id === id)?.name)}</b> to ${to}${price}.</p>${by === me ? '<p class="muted small">Another registrar has to approve your own request.</p>' : `<div class="row">${cmd(req, `plot approve ${id}`, 'Approve')}${cmd(req, `plot deny ${id}`, 'Deny', 'danger')}</div>`}`).join(''), { cls: 'callout' }) : '')
    + (offered.length ? card('Offered to you', offered.join(''), { cls: 'callout' }) : '')
    + (own.length ? card('Your plots', own.map(p => `<h3>${esc(p.name)}</h3>` + tenants.filter(t => t.plot_id === p.id).map(t => fold(`${esc(name(t.tenant))}, ${t.rent ? `${t.rent} ${words.every(t.every_hours)}` : 'no rent'}`, terms(p, t) + form(req, '/do/evict', hid('id', p.id) + hid('tenant', name(t.tenant)) + label('Reason', input('reason', 'maxlength="200"')), 'Evict', 'danger'), { id: `tenant-${p.id}-${t.tenant.slice(0, 8)}` })).join('')
      + offers.filter(o => o.plot_id === p.id && o.landlord === me).map(o => `<p class="muted">Offered to ${who(o.tenant)}, waiting for an answer.</p>`).join('') + fold('Find a tenant', terms(p), { id: 'let-' + p.id })
      + (waiting.some(([id]) => id === p.id) ? '<p class="muted">A transfer of this plot is waiting for approval.</p>' : fold('Transfer it', form(req, '/do/transfer', hid('id', p.id) + label('New owner', input('to', 'required maxlength="16" placeholder="Player name"')), ctx.settings.plot_free_transfers === 'false' ? 'Ask for approval' : 'Transfer'), { id: 'give-' + p.id }))).join('')) : '')
    + (renting.length ? card('You rent', renting.map(t => { const p = plots.find(x => x.id === t.plot_id); return `<p><b>${esc(p?.name)}</b>, ${t.rent ? `${t.rent} ${words.every(t.every_hours)}, next on ${day(t.next_rent)}` : 'no rent'}</p>${cmd(req, `plot leave ${t.plot_id}`, 'Leave', 'plain')}`; }).join('')) : '');
  const law = card('Rent law', table(null, limits.map(l => [esc(words.rentField(l.k)), `<b>${esc(words.rentValue(l.k, l.v))}</b>`]), 'Landlords and tenants agree on the rent. The law sets no limits.')
    + (req.user && ctx.settings.rent_by_law !== 'false' && (direct || ctx.p.has('PROPOSE')) ? fold(direct ? 'Set a limit' : 'Propose a limit', form(req, '/do/rentset', g + hid('direct', direct ? 1 : '') + changeFields(ctx, null, ['rentset']), direct ? 'Set' : 'Open a vote', 'change stack'), { id: 'setrent' }) : ''));
  res.send(page(req, `Land of ${ctx.n.grp}`, mineCards + `<div class="cols half">${card('Map', map || none('No plots yet.'))}${card('Plots', table(['Plot', 'Owner', 'Value', 'Tenants', ''], plots.map(row), 'No plots yet.') + `<p class="hint">Mark a plot in game with the survey wand, then <code>/plot request ${esc(ctx.n.grp)} &lt;name&gt; &lt;zone&gt;</code>.</p>`)}</div>${law}`, ctx));
}));
app.post('/do/rent', actRoute(async r => tok(r.body.tenant) && /^\d{1,6}$/.test(tok(r.body.rent)) && Number(r.body.every) > 0 ? `plot rent ${tok(r.body.id)} ${tok(r.body.tenant)} ${tok(r.body.rent)} ${r.body.unit === 'hours' ? Number(r.body.every) + 'h' : Number(r.body.every) * (r.body.unit === 'weeks' ? 7 : 1) + 'd'}` : null));
app.post('/do/transfer', actRoute(async r => tok(r.body.to) ? `plot transfer ${tok(r.body.id)} ${tok(r.body.to)}` : null));
app.post('/do/evict', actRoute(async r => tok(r.body.tenant) ? `plot evict ${tok(r.body.id)} ${tok(r.body.tenant)} ${line(r.body.reason)}` : null));
app.post('/do/rentset', actRoute(async r => { const a = changeArgs({ ...r.body, kind: 'rentset' }); return a ? (r.body.direct ? `plot limit ${tok(r.body.g)} ${a.slice(1).join(' ')}` : `leg propose ${tok(r.body.g)} ${a.join(' ')}`) : null; }));
app.post('/do/assess', actRoute(async r => `plot assess ${tok(r.body.id)} ${Number(r.body.value) || 0}`));

app.get('/n/:g/business', wrap(async (req, res) => {
  const ctx = await loadNation(req, res); if (!ctx) return;
  const all = await q('SELECT * FROM gov_businesses WHERE nation_id=? ORDER BY status="pending" DESC, id', [ctx.n.id]);
  const staff = await q('SELECT m.* FROM gov_business_members m JOIN gov_businesses b ON b.id=m.business_id WHERE b.nation_id=?', [ctx.n.id]), clerk = ctx.p.has('REGISTER_BUSINESS');
  const acts = b => !clerk || b.owner === req.user?.uuid ? '' : b.status === 'pending' ? cmd(req, `business approve ${b.id}`, 'Approve') + cmd(req, `business deny ${b.id}`, 'Deny', 'danger') : b.status === 'active' ? cmd(req, `business suspend ${b.id}`, 'Suspend', 'quiet') : b.status === 'suspended' ? cmd(req, `business reinstate ${b.id}`, 'Reinstate', 'plain') : '';
  const me = req.user?.uuid, [rules, held, desk] = await Promise.all([q("SELECT * FROM gov_tax_rules WHERE nation_id=? AND k LIKE 'license.%' ORDER BY k", [ctx.n.id]), q("SELECT * FROM gov_civic WHERE nation_id=? AND kind IN ('license','unlicensed') ORDER BY id DESC", [ctx.n.id]), lawDesk(ctx, me, 'commerce', 'licenses')]);
  const types = rules.map(l => ({ name: l.k.slice(8), text: l.v, t: words.terms(l.v) })), g = hid('g', ctx.n.grp), inspector = ctx.p.has('TRADE_INSPECTOR');
  const lic = held.filter(e => e.kind === 'license'), my = lic.filter(e => e.subject === me && /pending|unpaid|active/.test(e.state)), until = e => Number(e.expires) ? `until ${day(new Date(Number(e.expires)))}` : 'no expiry';
  const canApply = x => me && !my.some(e => e.detail === x.name && (e.state !== 'active' || !Number(e.expires) || Number(e.expires) - Date.now() > 7 * 864e5));
  const licences = card('Licences', table(null, types.map(x => [`<b>${esc(word(x.name))}</b>${x.t.about ? `<br><span class="muted small">${esc(x.t.about)}</span>` : ''}`, esc(words.termLine(x.text.replace(/about=.*$/, ''))), (canApply(x) ? cmd(req, `license apply ${ctx.n.grp} ${x.name}`, my.some(e => e.detail === x.name) ? 'Renew' : 'Apply') : '')
      + (desk ? fold('Change', form(req, '/do/lawset', g + desk.hid + hid('kind', 'licenseset') + hid('name', x.name) + licenseFields(ctx, x.t) + '<label class="check"><input type="checkbox" name="end" value="1"> End this licence</label>', desk.label, 'change'), { id: 'lic-' + x.name, cls: 'mini' }) : '')]), 'The law asks for no licences.')
    + (desk ? fold(desk.vote ? 'Propose a licence' : 'Add a licence', form(req, '/do/lawset', g + desk.hid + hid('kind', 'licenseset') + label('Name', input('name', 'required maxlength="24" placeholder="Banking"')) + licenseFields(ctx), desk.label, 'change'), { id: 'newlic' }) : ''))
    + (my.length ? card('Your licences', table(null, my.map(e => [`<b>${esc(word(e.detail))}</b>`, pill(e.state), e.state === 'unpaid' ? `Pay the fee of ${e.amount} in game with <code>/license pay ${e.id}</code>` : e.state === 'active' ? until(e) : ''])), { cls: my.some(e => e.state === 'unpaid') ? 'callout' : '' }) : '')
    + (inspector ? card('Inspectors', table(null, lic.filter(e => /pending|active/.test(e.state)).map(e => [`${who(e.subject)}<br><span class="muted small">${esc(word(e.detail))}</span>`, e.state === 'active' ? until(e) : pill(e.state), e.subject === me ? '' : e.state === 'pending' ? `<div class="row">${cmd(req, `license approve ${e.id}`, 'Approve')}${cmd(req, `license deny ${e.id}`, 'Deny', 'danger')}</div>` : fold('Revoke', form(req, '/do/withreason', hid('do', 'license revoke') + hid('id', e.id) + label('Reason', input('reason', 'required maxlength="200"')), 'Revoke', 'danger'), { cls: 'mini' })]), 'Nobody holds or asks for a licence.')
      + (types.length ? fold('Fine someone without a licence', form(req, '/do/licensefine', g + label('Player', input('player', 'required maxlength="16"')) + label('Licence', select('name', types.map(x => [x.name, word(x.name)]))) + label('What they did', input('what', 'required maxlength="200"'), 'grow'), 'Record it', 'danger'), { id: 'unlicensed' }) : '')) : '')
    + (held.some(e => e.kind === 'unlicensed') ? card('Working without a licence', table(null, held.filter(e => e.kind === 'unlicensed').slice(0, 10).map(e => [who(e.subject), esc(e.detail.replace(/^\w+/, word)), e.amount ? `fined ${e.amount}` : 'no fine']))) : '');
  res.send(page(req, `Businesses of ${ctx.n.grp}`, card('Businesses', table(['Business', 'Owner', 'Staff', 'Status', ''], all.map(b => [`<b>${esc(b.name)}</b> <span class="muted small">${b.id}</span><br><span class="muted small">${esc(nice(b.type))}</span>`, who(b.owner), staff.filter(m => m.business_id === b.id).map(m => `${who(m.player)} <span class="muted small">${esc(nice(m.title))}</span>`).join('<br>'), pill(b.status), `<div class="row">${acts(b)}</div>`]), 'No businesses yet.')
    + `<p class="hint">Register one in game with <code>/business register ${esc(ctx.n.grp)} &lt;name&gt; &lt;type&gt;</code>. The fee is ${esc(ctx.settings.business_registration_fee)} ${esc(currency(ctx))}, returned if it is denied. Types: ${esc(nice(String(ctx.settings.business_types).replace(/,/g, ', ')))}.</p>`) + licences, ctx));
}));
app.post('/do/licensefine', actRoute(async r => tok(r.body.player) && line(r.body.what) ? `license fine ${tok(r.body.g)} ${tok(r.body.player)} ${tok(r.body.name)} ${line(r.body.what)}` : null));
/** Commands of the form "word word <id> <reason>" that take a sentence. */
const REASONED = ['election reject', 'license revoke', 'immigration deny', 'immigration revoke', 'immigration contest', 'immigration appeal', 'rule refuse', 'rule appeal'];
app.post('/do/withreason', actRoute(async r => REASONED.includes(r.body.do) && line(r.body.reason) ? `${r.body.do} ${tok(r.body.id)} ${line(r.body.reason)}` : null));

/** How this person can change the rules of a field: through a department they run, directly, or by proposing it. */
async function lawDesk(ctx, me, area, group) {
  if (!me) return null;
  const depts = ctx.settings.department_policies === 'false' ? [] : await q('SELECT * FROM gov_departments WHERE nation_id=?', [ctx.n.id]);
  const d = depts.find(x => x.policies !== 'law' && x.jurisdictions.split(',').includes(area) && !x.reserved.split(',').includes(group) && ctx.roles.some(r => r.holders.includes(me) && (r.name === x.head_role || (r.department === x.name && r.perms.includes('SET_POLICY')))));
  if (d) return { hid: hid('via', 'dept') + hid('dept', d.name), label: d.policies === 'vote' ? 'Put to the department' : 'Save', vote: d.policies === 'vote' };
  return ctx.p.has('AMEND') ? { hid: hid('via', 'direct'), label: 'Save' } : ctx.p.has('PROPOSE') ? { hid: hid('via', 'vote'), label: 'Put to a vote', vote: true } : null;
}
app.post('/do/lawset', actRoute(async r => {
  const a = ['licenseset', 'immigrationset'].includes(r.body.kind) ? changeArgs(r.body) : null, g = tok(r.body.g), license = a && a[0] === 'licenseset';
  if (!a) return null;
  return r.body.via === 'dept' ? `dept policy ${g} ${under(r.body.dept)} ${license ? 'license' : 'status'}.${a[1]} ${a[2]}` : r.body.via === 'direct' ? `${license ? 'license' : 'immigration'} set ${g} ${a[1]} ${a[2]}` : `leg propose ${g} ${a.join(' ')}`;
}));

app.get('/n/:g/immigration', wrap(async (req, res) => {
  const ctx = await loadNation(req, res); if (!ctx) return;
  // Permits that a rule of the nation's own gives are asked for with that rule's form and in no other way.
  const byRule = {};
  if (ctx.settings.custom_rules !== 'false') for (const r of await q("SELECT id, body FROM gov_rules WHERE nation_id=? AND status='active'", [ctx.n.id])) { const b = JSON.parse(r.body); if (b.start === 'request') for (const x of b.result || []) { const k = x.do === 'citizen' ? 'citizen' : x.do === 'status' && x.level; if (k) byRule[k] ||= r; } }
  const me = req.user?.uuid, g = hid('g', ctx.n.grp), officer = ctx.p.has('IMMIGRATION') || ctx.p.has('REGISTRAR'), judge = ctx.p.has('JUDGE') || ctx.p.has('APPEALS_JUDGE');
  const [rules, all, desk] = await Promise.all([q("SELECT * FROM gov_tax_rules WHERE nation_id=? AND k LIKE 'status.%'", [ctx.n.id]), q("SELECT * FROM gov_civic WHERE nation_id=? AND kind IN ('visa','removal','removal_note','barred','renounced','home') ORDER BY id DESC", [ctx.n.id]), lawDesk(ctx, me, 'immigration', 'immigration')]);
  const law = Object.fromEntries(rules.map(x => [x.k.slice(7), x.v])), t = Object.fromEntries(Object.keys(words.PERMITS).map(k => [k, words.terms(law[k])])), now = Date.now();
  const kind = e => e.detail.split('|')[0], note = e => e.detail.split('|').slice(1).join('|'), live = e => e.state === 'active' && (!Number(e.expires) || Number(e.expires) > now), until = e => Number(e.expires) ? `until ${day(new Date(Number(e.expires)))}` : 'no end date';
  const visas = all.filter(e => e.kind === 'visa'), mine = visas.filter(e => e.subject === me), have = mine.find(live), wait = mine.find(e => /pending|unpaid/.test(e.state)), left = all.find(e => e.kind === 'renounced' && e.subject === me && live(e));
  const barred = all.find(e => e.kind === 'barred' && e.subject === me && live(e)), removals = all.filter(e => e.kind === 'removal'), notes = id => all.filter(e => e.kind === 'removal_note' && e.ref_id === id).reverse();
  const homes = [...new Map(all.filter(e => e.kind === 'home' && live(e)).map(e => [e.ref_id, e])).values()], open = Object.keys(words.PERMITS).filter(k => !byRule[k] && t[k].open !== 'false' && !(have && kind(have) === k && (!Number(have.expires) || Number(have.expires) - now > 7 * 864e5))), canApply = me && !ctx.p.citizen && !barred && !wait && ctx.settings.immigration !== 'false' && open.length;
  const removal = e => `<h3>${who(e.subject)} ${pill(e.state === 'notice' ? 'notice given' : e.state)}</h3><p>${esc(e.detail)}</p><p class="muted small">Started by ${who(e.actor)}${e.state === 'notice' ? `. It becomes an order ${day(new Date(Number(e.expires)))} unless it is contested` : ''}.</p>
${notes(e.id).map(x => `<p class="small"><b>${{ contest: 'Answer', appeal: 'Appeal', ruled_uphold: 'Upheld', ruled_cancel: 'Cancelled' }[x.state] || ''}</b> by ${who(x.actor)}: ${esc(x.detail)}</p>`).join('')}
${e.subject === me && e.state === 'notice' ? form(req, '/do/withreason', hid('do', 'immigration contest') + hid('id', e.id) + label('Your answer', '<textarea name="reason" required maxlength="800" rows="3"></textarea>', 'grow'), 'Contest it', 'stack') : ''}
${e.subject === me && e.state === 'ordered' && !notes(e.id).some(x => x.state === 'appeal') ? form(req, '/do/withreason', hid('do', 'immigration appeal') + hid('id', e.id) + label('Why it is wrong', '<textarea name="reason" required maxlength="800" rows="3"></textarea>', 'grow'), 'Appeal', 'stack') : ''}
${judge && /contested|appealed/.test(e.state) && ![e.subject, e.actor].includes(me) && !notes(e.id).some(x => /^ruled/.test(x.state) && x.actor === me) ? form(req, '/do/removalrule', hid('id', e.id) + label('Ruling', select('choice', [['uphold', 'They have to leave'], ['cancel', 'They may stay']])) + label('Reason', input('reason', 'required maxlength="400"'), 'grow'), 'Rule') : ''}`;
  const seen = removals.filter(e => e.subject === me || officer || judge), busy = seen.filter(e => /notice|contested|appealed/.test(e.state) || e.subject === me);
  const you = !me ? '' : card('Your status', `<p><b>${ctx.p.citizen ? 'Citizen' : barred ? 'Ordered to leave' : have ? words.PERMITS[kind(have)] : 'No permit'}</b>${have && !ctx.p.citizen ? `, ${until(have)}` : barred ? `, ${until(barred)}` : ''}</p>${have && note(have) ? `<p class="small">Conditions: ${esc(note(have))}</p>` : ''}
${left ? `<p>You gave up your citizenship. You have until ${day(new Date(Number(left.expires)))} to sell your land or get a permit.</p>` : ''}${wait ? `<p>${esc(words.PERMITS[kind(wait)])}: ${wait.state === 'unpaid' ? `approved. Pay the fee of ${wait.amount} in game with <code>/immigration pay ${wait.id}</code>` : 'waiting for a decision'}.</p>` : ''}
${canApply ? form(req, '/do/permit', g + label('Apply for', select('kind', open.map(k => [k, words.PERMITS[k]]))) + label('Why', input('why', 'required maxlength="300"'), 'grow'), 'Apply') : ''}
${ctx.p.citizen ? fold('Give up your citizenship', form(req, '/do/renounce', g + `<p class="hint">You lose every office here. What you owe stays owed, and open cases go on. You get ${esc(law.settle_days || 14)} days to sell your land or get a permit.</p><label class="check"><input type="checkbox" name="sure" value="1" required> I want to give up my citizenship</label>`, 'Give it up', 'danger stack'), { id: 'renounce' }) : ''}`, { cls: wait?.state === 'unpaid' ? 'callout' : '' });
  const change = (k, inner) => desk ? fold('Change', form(req, '/do/lawset', g + desk.hid + hid('kind', 'immigrationset') + hid('key', k) + inner, desk.label, 'change'), { id: 'rule-' + k, cls: 'mini' }) : '';
  const usual = { own_land: 'none', rent_land: 'none', run_business: ctx.settings.business_requires_citizenship === 'false' ? 'none' : 'citizen', hold_office: 'citizen', enter: 'none', citizen_after_days: '0', settle_days: '14', contest_days: '3', barred_days: '30', overstay_fine: '0', officer_hints: 'outline', home_minutes: '10' };
  const levels = k => Object.entries(words.LEVELS).filter(([x]) => k !== 'hold_office' || /work|resident|citizen/.test(x));
  res.send(page(req, `Immigration: ${ctx.n.grp}`, (busy.length ? card('Removals', busy.map(removal).join(''), { cls: 'callout' }) : '') + `<div class="cols"><div>${you}
${officer ? card('Applications', table(null, visas.filter(e => e.state === 'pending').map(e => [`${who(e.subject)}<br><span class="muted small">${esc(words.PERMITS[kind(e)])}</span>`, esc(note(e)), e.subject === me ? '' : form(req, '/do/permitok', hid('id', e.id) + label('Days', input('days', 'type="number" min="1" placeholder="usual"'), 'short') + label('Conditions', input('note', 'maxlength="200"')), 'Approve') + fold('Deny', form(req, '/do/withreason', hid('do', 'immigration deny') + hid('id', e.id) + label('Reason', input('reason', 'required maxlength="200"')), 'Deny', 'danger'), { cls: 'mini' })]), 'Nobody is waiting.')) : ''}
${officer && homes.length ? card('Homes to check', table(null, homes.map(h => [`<b>${esc(h.detail)}</b> <span class="muted small">${h.ref_id}</span>`, `since ${day(new Date(Number(h.created)))}`])) + '<p class="hint">Someone without the right permit has stayed here. It is a hint: whether an officer may go in depends on the law and any warrant.</p>') : ''}
${card('People with permits', table(null, visas.filter(live).map(e => [who(e.subject), esc(words.PERMITS[kind(e)]), until(e), officer && e.subject !== me && kind(e) !== 'resident' ? fold('Revoke', form(req, '/do/withreason', hid('do', 'immigration revoke') + hid('id', e.id) + label('Reason', input('reason', 'required maxlength="200"')), 'Revoke', 'danger'), { cls: 'mini' }) : '']), 'Nobody yet.'))}
${card('Permits', table(null, Object.entries(words.PERMITS).map(([k, l]) => [`<b>${l}</b>`, esc(words.termLine(`fee=0 days=${{ visitor: 7, work: 30, resident: 0 }[k]} approval=${k !== 'visitor'} `.replace(/(\w+)=\S+ /g, (m, f) => t[k][f] != null ? '' : m) + (law[k] || ''))), change(k, permitFields(ctx, t[k], k))])))}</div>
<aside>${officer ? card('Officers', fold('Start a removal', form(req, '/do/removal', g + label('Player', input('player', 'required maxlength="16"')) + label('Reason', input('reason', 'required maxlength="400"'), 'grow') + '<p class="hint">They get a notice and can contest it. A judge then decides.</p>', 'Give notice', 'danger stack'), { id: 'remove' }) + (Number(law.overstay_fine) ? fold('Fine someone who overstayed', form(req, '/do/overstay', g + label('Player', input('player', 'required maxlength="16"')), 'Fine', 'danger'), { id: 'overstay' }) : '')) : ''}
${card('Rules', table(null, Object.entries(words.STATUS_RULES).map(([k, l]) => { const v = law[k] ?? usual[k]; return [`${esc(l)}<br><b>${esc(words.lawValue('status.' + k, v))}</b>`, change(k, k === 'officer_hints' ? label('They get', select('value', Object.entries(words.HINTS), { sel: v })) : words.LEVELS[usual[k]] ? label('Open to', select('value', levels(k), { sel: v })) : label('New value', input('value', `type="number" min="0" max="999999" required value="${esc(v)}"`), 'short'))]; })))}
${seen.length > busy.length ? card('Earlier removals', seen.filter(e => !busy.includes(e)).slice(0, 8).map(removal).join('')) : ''}
${Object.keys(byRule).length ? `<p class="hint">Asked for with a form: ${Object.entries(byRule).map(([k, r]) => `<a href="/rule/${r.id}">${esc(k === 'citizen' ? 'Citizenship' : words.PERMITS[k])}</a>`).join(', ')}.</p>` : ''}<p class="hint"${byRule.citizen ? ' hidden' : ''}>Citizenship itself is asked for under <a href="${N(ctx.n.grp)}/services?area=Society">Services</a>.</p></aside></div>`, ctx));
}));
app.post('/do/permit', actRoute(async r => words.PERMITS[r.body.kind] && line(r.body.why) ? `immigration apply ${tok(r.body.g)} ${r.body.kind} ${line(r.body.why)}` : null));
app.post('/do/permitok', actRoute(async r => `immigration approve ${tok(r.body.id)}${Number(r.body.days) > 0 ? ' ' + Number(r.body.days) : ''} ${line(r.body.note)}`.trim()));
app.post('/do/removal', actRoute(async r => tok(r.body.player) && line(r.body.reason) ? `immigration remove ${tok(r.body.g)} ${tok(r.body.player)} ${line(r.body.reason)}` : null));
app.post('/do/removalrule', actRoute(async r => ['uphold', 'cancel'].includes(r.body.choice) && line(r.body.reason) ? `immigration rule ${tok(r.body.id)} ${r.body.choice} ${line(r.body.reason)}` : null));
app.post('/do/overstay', actRoute(async r => tok(r.body.player) ? `immigration fine ${tok(r.body.g)} ${tok(r.body.player)}` : null));
app.post('/do/renounce', actRoute(async r => r.body.sure ? `immigration renounce ${tok(r.body.g)} confirm` : null));

app.get('/n/:g/departments', wrap(async (req, res) => {
  const ctx = await loadNation(req, res); if (!ctx) return;
  const depts = await q('SELECT * FROM gov_departments WHERE nation_id=? ORDER BY name', [ctx.n.id]);
  const pay = Object.fromEntries((await q('SELECT role, amount FROM gov_salaries WHERE nation_id=?', [ctx.n.id])).map(s => [s.role.toLowerCase(), s.amount]));
  const loose = ctx.roles.filter(r => !depts.some(d => d.name === r.department) && r.name !== 'Citizen');
  const open = await q("SELECT department, COUNT(*) n FROM gov_policy_votes WHERE nation_id=? AND status='open' GROUP BY department", [ctx.n.id]);
  res.send(page(req, `Departments of ${ctx.n.grp}`, `<div class="cols"><div>${depts.map(d => { const votes = open.find(o => o.department === d.name)?.n; return card(`<a href="${N(ctx.n.grp)}/department/${encodeURIComponent(d.name)}">${esc(d.name)}</a>`, `<p class="muted small">${deptLine(d)}${votes ? ` · <b>${plural(votes, 'vote')} open</b>` : ''}</p>${table(null, deptRows(inside(ctx, d), pay), 'No offices in this department.')}`); }).join('') || card('Departments', none('No departments yet.'))}</div>
<aside>${ctx.p.has('MANAGE_ROLES') ? card('Reorganise', form(req, '/do/dept', hid('g', ctx.n.grp) + changeFields(ctx, await changeData(ctx), ['deptcreate', 'deptset', 'roledept']), 'Save', 'change stack')) : ''}${loose.length ? card('Outside any department', table(null, deptRows(loose, pay))) : ''}
<p class="hint">${ctx.settings.departments_enforced === 'true' ? 'Offices can only use a power inside a department that covers it.' : 'Departments organise offices. They do not limit their powers here.'}</p></aside></div>`, ctx));
}));

const deptLine = d => `${esc(d.jurisdictions ? word(d.jurisdictions.replace(/,/g, ', ')) : 'No jurisdiction')}${d.head_role ? ` · headed by the ${esc(nice(d.head_role))}` : ''}${d.budget != null ? ` · budget ${d.budget} each payday` : ''}`;
const deptRows = (roles, pay) => roles.map(r => [`<b>${esc(nice(r.name))}</b>`, r.holders.map(who).join(', ') || '<span class="muted">Vacant</span>', pay[r.name.toLowerCase()] ? `${pay[r.name.toLowerCase()]} each payday` : '']);
const inside = (ctx, d) => ctx.roles.filter(r => r.department === d.name || r.name === d.head_role).sort((a, b) => (b.name === d.head_role) - (a.name === d.head_role));
/** Where the work of each part of government is done, and the powers that belong to it. */
const DESKS = {
  immigration: ['immigration', ['IMMIGRATION', 'REGISTRAR']],
  land: ['land', ['MANAGE_PLOTS', 'LAND_OFFICER', 'ASSESS']], commerce: ['business', ['REGISTER_BUSINESS', 'TRADE_INSPECTOR']], revenue: ['treasury', ['COLLECT_TAX', 'ASSESS']], treasury: ['treasury', ['TREASURER', 'PAYROLL', 'PROCUREMENT']],
  police: ['court', ['ARREST', 'ISSUE_WARRANT', 'ISSUE_CITATION', 'INCIDENT_REPORT']], justice: ['court', ['PROSECUTE', 'INTAKE', 'JUDGE', 'APPEALS_JUDGE', 'INTERPRET', 'COURT_ORDERS', 'PUBLIC_DEFENSE']], corrections: ['services', ['WARDEN', 'PRISON_LEAVE', 'PARDON']],
  defense: ['war', ['DECLARE_WAR', 'MILITARY']], foreign: ['diplomacy', ['NEGOTIATE_TREATY', 'SIGN_TREATY', 'EXTRADITE', 'DIPLOMAT']], elections: ['elections', ['SUPERVISE_ELECTION', 'CHECK_POLLS']], legislature: ['leg', ['PROPOSE', 'VOTE', 'PRESIDE', 'VETO']],
  interior: ['services', ['REGISTRAR', 'EXECUTIVE_ORDER', 'MANAGE_ROLES', 'AMEND']],
};
/** A setting's value in words. */
const settingValue = (kind, v) => kind === 'bool' ? (v === 'true' ? 'Yes' : 'No') : esc(nice(v));
/** The control that suits a setting, showing its value. */
const settingInput = (kind, v) => kind === 'bool' ? select('value', YES_NO, { sel: v }) : kind.includes('|') ? select('value', kind.split('|').map(x => [x, word(x)]), { sel: v }) : input('value', `value="${esc(v)}" required${kind === 'int' ? ' class="num" inputmode="numeric"' : ' maxlength="250"'}`);

app.get('/n/:g/department/:name', wrap(async (req, res) => {
  const ctx = await loadNation(req, res); if (!ctx) return;
  const d = await one('SELECT * FROM gov_departments WHERE nation_id=? AND name=?', [ctx.n.id, req.params.name]);
  if (!d) return missing(req, res, 'department');
  const me = req.user?.uuid, g = hid('g', ctx.n.grp) + hid('dept', d.name), areas = d.jurisdictions.split(',').filter(Boolean), kept = d.reserved.split(',');
  const [votes, sums] = await Promise.all([q("SELECT * FROM gov_policy_votes WHERE nation_id=? AND department=? ORDER BY status='open' DESC, id DESC LIMIT 12", [ctx.n.id, d.name]), q('SELECT role, amount FROM gov_salaries WHERE nation_id=?', [ctx.n.id])]);
  const ballots = votes.length ? await q('SELECT * FROM gov_policy_ballots WHERE vote_id IN (?)', [votes.map(v => v.id)]) : [];
  const staff = inside(ctx, d), members = new Set(staff.flatMap(r => r.holders)), pay = Object.fromEntries(sums.map(s => [s.role.toLowerCase(), s.amount]));
  const free = ctx.settings.department_policies !== 'false' && d.policies !== 'law';
  const runs = free && staff.some(r => r.holders.includes(me) && (r.name === d.head_role || r.perms.includes('SET_POLICY')));
  const about = Object.fromEntries((meta.settings || []).map(s => [s.key, s]));
  const mine = (meta.policies || []).filter(([k, area]) => areas.includes(area) && about[k]), pending = k => votes.find(v => v.status === 'open' && v.k === k);
  const policy = ([k]) => {
    const s = about[k], v = ctx.settings[k], can = runs && !kept.includes(k) && !pending(k);
    return `<li data-row><span class="ask">${esc(s.description)}${s.kind === 'bool' ? '?' : ''}</span>${can ? form(req, '/do/policy', g + hid('key', k) + settingInput(s.kind, v) + (words.unit(k) ? `<span class="muted small">${words.unit(k)}</span>` : ''), d.policies === 'vote' ? 'Propose' : 'Save', 'one') : `<b>${settingValue(s.kind, v)}${words.unit(k) ? ' ' + words.unit(k) : ''}</b>${kept.includes(k) ? ' <span class="muted small">set by law</span>' : pending(k) ? ' <span class="muted small">being voted on</span>' : ''}`}</li>`;
  };
  const said = (k, v) => about[k] ? settingValue(about[k].kind, v) : esc(words.lawValue(k, v)) || 'none';
  const change = v => `<b>${esc(about[v.k]?.description || words.lawRule(v.k))}</b><br>${said(v.k, v.was)} to <b>${said(v.k, v.v)}</b> <span class="muted small">proposed by ${who(v.proposer)}</span>`;
  const openVotes = votes.filter(v => v.status === 'open'), past = votes.filter(v => v.status !== 'open');
  const ballotOf = v => { const xs = ballots.filter(b => b.vote_id === v.id && members.has(b.player)), my = xs.find(b => b.player === me), yes = xs.filter(b => Number(b.yes)).length;
    return `<p>${change(v)}</p><p class="muted small">${yes} yes, ${xs.length - yes} no, of ${plural(members.size, 'member')}. Closes ${date(v.closes)}.${my ? ` You voted ${Number(my.yes) ? 'yes' : 'no'}.` : ''}</p>${members.has(me) ? `<div class="row">${cmd(req, `dept vote ${ctx.n.grp} ${v.id} yes`, 'Yes')}${cmd(req, `dept vote ${ctx.n.grp} ${v.id} no`, 'No', 'plain')}</div>` : ''}`; };
  const about1 = Object.fromEntries((meta.perms || []).map(p => [p.key, p.description]));
  const desks = areas.filter(a => DESKS[a]).map(a => [a, DESKS[a][0], DESKS[a][1].filter(p => ctx.p.has(p))]).filter(([, , ps]) => ps.length);
  res.send(page(req, `${d.name}: ${ctx.n.grp}`, `<header class="billhead"><h1>${esc(d.name)}</h1><p class="muted">${deptLine(d)}</p></header><div class="cols"><div>
${openVotes.length ? card('Votes in the department', openVotes.map(ballotOf).join(''), { cls: 'callout' }) : ''}
${card('Policies', mine.length ? `<p class="muted small">These are ${ctx.settings.department_policies === 'false' ? 'set by the constitution' : words.POLICY_RULES[d.policies]}${runs && d.policies === 'vote' ? '. Your changes go to a vote first' : ''}.</p><ul class="policies">${mine.map(policy).join('')}</ul>` : none('This department has no policies of its own.'))}
${past.length ? card('Earlier votes', table(null, past.map(v => [change(v), pill(v.status) + (v.tally ? ` <span class="muted small">${esc(v.tally)}</span>` : '')]))) : ''}</div>
<aside>${desks.length ? card('Your work here', desks.map(([a, to, ps]) => `<p><a href="${N(ctx.n.grp)}/${to}"><b>${esc(word(a))}</b></a></p><ul class="plain small">${ps.map(p => `<li>${esc(about1[p] || nice(p))}</li>`).join('')}</ul>`).join('')) : ''}
${card('Officials', table(null, deptRows(staff, pay), 'No offices yet.'))}<p class="hint">Rules that protect people's rights, and limits on the government itself, are changed only through the constitution.</p></aside></div>`, ctx));
}));
app.post('/do/policy', actRoute(async r => line(r.body.value) ? `dept policy ${tok(r.body.g)} ${under(r.body.dept)} ${tok(r.body.key)} ${line(r.body.value)}` : null));
app.post('/do/dept', actRoute(async r => {
  const a = changeArgs(r.body), sub = { deptcreate: 'create', deptset: 'set', roledept: 'assign' }[r.body.kind];
  return a && sub ? `dept ${sub} ${tok(r.body.g)} ${a[1]} ${sub === 'set' ? a[2].replace('=', ' ') : a[2]}` : null;
}));

app.get('/n/:g/war', wrap(async (req, res) => {
  const ctx = await loadNation(req, res); if (!ctx) return;
  const [wars, nations, pows] = await Promise.all([q('SELECT * FROM gov_wars WHERE attacker=? OR defender=? ORDER BY id DESC', [ctx.n.id, ctx.n.id]), q("SELECT id, grp FROM gov_nations WHERE status='active' ORDER BY grp"), q("SELECT * FROM gov_confinements WHERE nation_id=? AND kind='pow' AND status='active'", [ctx.n.id])]);
  const ng = x => esc(nations.find(n => n.id === x)?.grp || 'a former nation'), others = nations.filter(x => x.id !== ctx.n.id).map(x => [x.grp, x.grp]);
  const give = w => w.status === 'active' && (ctx.p.has('SIGN_TREATY') || ctx.p.has('DECLARE_WAR')) ? fold('Surrender', `<div class="row">${cmd(req, `war surrender ${w.id} ${ctx.n.grp}`, 'Surrender', 'danger')}${ctx.settings.surrender_allows_annexation === 'true' ? cmd(req, `war surrender ${w.id} ${ctx.n.grp} annex`, 'Surrender and be annexed', 'danger') : ''}</div>`, { id: 'surrender-' + w.id, cls: 'mini' }) : '';
  res.send(page(req, `War: ${ctx.n.grp}`, `<div class="cols"><div>${card('Wars', table(null, wars.map(w => [`<b>${ng(w.attacker)} against ${ng(w.defender)}</b><br><span class="muted small">${esc(w.reason)}</span>`, pill(w.status) + (w.outcome ? ` ${esc(nice(w.outcome))}` : ''), give(w)]), 'At peace.') + `<p class="hint">Peace is made by a treaty that ends the war. Draft one under <a href="${N(ctx.n.grp)}/diplomacy">Diplomacy</a>.</p>`)}</div>
<aside>${ctx.p.has('DECLARE_WAR') && others.length ? card('Declare war', form(req, '/do/war', hid('g', ctx.n.grp) + label('On', select('enemy', others, { ph: 'Choose a nation' })) + label('Reason', input('reason', 'required maxlength="200"')), ctx.settings.war_declaration === 'legislature' ? 'Put to the legislature' : 'Declare war', 'stack danger')) : ''}${card('Prisoners of war', table(null, pows.map(p => [who(p.prisoner), 'since ' + day(p.started)]), 'None.'))}</aside></div>`, ctx));
}));
app.post('/do/war', actRoute(async r => tok(r.body.enemy) ? `war declare ${tok(r.body.g)} ${tok(r.body.enemy)} ${line(r.body.reason)}` : null));

// ------------------------------------------------------------------ theme (website-only, applied directly)

const mayTheme = ctx => ['AMEND', 'DECREE', 'MANAGE_ROLES'].some(x => ctx.p.has(x));
app.get('/n/:g/theme', wrap(async (req, res) => {
  const ctx = await loadNation(req, res); if (!ctx) return;
  const t = ctx.theme || { accent: '#1b3a63', paper: '#ffffff', ink: '#1b1b1b', font: 'serif', motto: '', seal: '' };
  res.send(page(req, `Theme of ${ctx.n.grp}`, card('Theme', mayTheme(ctx) ? `<p class="muted">How this nation's pages, laws and bills look to everyone.</p><form method="post" action="${N(ctx.n.grp)}/theme" class="stack">
${label('Accent', `<input type="color" name="accent" value="${esc(t.accent)}">`)}${label('Paper', `<input type="color" name="paper" value="${esc(t.paper)}">`)}${label('Ink', `<input type="color" name="ink" value="${esc(t.ink)}">`)}${label('Typeface', select('font', Object.keys(FONTS).map(f => [f, word(f)]), { sel: t.font }))}
${label('Motto', input('motto', `maxlength="128" value="${esc(t.motto || '')}"`))}${label('Seal, up to 4 letters or an emoji', input('seal', `maxlength="8" value="${esc(t.seal || '')}"`))}<button>Save theme</button></form>` : none('Your offices do not allow changing the theme.'), { cls: 'narrow' }), ctx, ''));
}));
app.post('/n/:g/theme', wrap(async (req, res) => {
  if (!needUser(req, res)) return;
  const ctx = await loadNation(req, res); if (!ctx) return;
  if (!mayTheme(ctx)) return res.status(403).send(page(req, 'Not allowed', card('Not allowed', none('Your offices do not allow changing the theme.')), ctx));
  const color = v => /^#[0-9a-f]{6}$/i.test(v || '') ? v : '#000000';
  await q('REPLACE INTO gov_web_themes (nation_id, accent, paper, ink, font, motto, seal) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [ctx.n.id, color(req.body.accent), color(req.body.paper), color(req.body.ink), FONTS[req.body.font] ? req.body.font : 'serif', line(req.body.motto).slice(0, 128), line(req.body.seal).slice(0, 8)]);
  await q('INSERT INTO gov_log (nation_id, type, actor, details) VALUES (?, ?, ?, ?)', [ctx.n.id, 'THEME', req.user.uuid, `${req.user.name} changed the website theme`]);
  res.redirect(N(ctx.n.grp));
}));

require('./rules')({ app, q, one, db, wrap, needUser, loadNation, nationCtx, powers, page, missing, card, fold, table, form, hid, label, select, input, cmd, act, actRoute, esc, who, name, pill, none, plural, prose, N, tok, line, nice, word, words, meta, lawDesk, currency, date, options });

module.exports = { app, civicMenu, service, visibleRecord, loadMeta, changeArgs, meta };
if (require.main === module) Promise.all([loadNames(), loadMeta()]).then(() => app.listen(PORT, process.env.CIVGOV_BIND, () => console.log(`CivGov website on ${BASE_URL}`)));
