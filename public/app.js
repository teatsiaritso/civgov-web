// Runs actions without leaving the page: the result shows as a short message and the page's content is refreshed.
// Every form still works as a plain post if this script does not load.
const main = document.querySelector('main');
const newKey = () => { // crypto.randomUUID needs https; this does not
  const h = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
  return h.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
};
const items = (el, detail) => { if (!detail?.length) return; const ul = document.createElement('ul'); for (const d of detail) ul.append(Object.assign(document.createElement('li'), { textContent: d })); el.append(ul); };

function toast({ ok = true, text, detail }) {
  const el = Object.assign(document.createElement('div'), { className: 'toast' + (ok ? '' : ' bad'), textContent: text });
  items(el, detail);
  document.querySelector('#toasts').append(el);
  setTimeout(() => el.remove(), detail?.length ? 15000 : 4500);
}

/** Loads this page again and swaps its content in, keeping open sections open and the scroll position. */
async function refresh(form) {
  const res = await fetch(location.href), doc = new DOMParser().parseFromString(await res.text(), 'text/html'), fresh = doc.querySelector('main');
  if (!res.ok || !fresh) return location.reload();
  const used = form.closest('details[id]'), seen = [...main.querySelectorAll('details[id]')], y = scrollY;
  const open = new Set(seen.filter(d => d.open && (d !== used || d.classList.contains('add'))).map(d => d.id)), known = new Set(seen.map(d => d.id));
  main.innerHTML = fresh.innerHTML;
  for (const d of main.querySelectorAll('details[id]')) if (known.has(d.id)) d.open = open.has(d.id);
  setup();
  document.dispatchEvent(new Event('fresh'));
  scrollTo(0, y);
}

document.addEventListener('submit', async e => {
  const form = e.target;
  if (!form.rk) return;
  e.preventDefault();
  if (form.dataset.sending) return;
  form.dataset.sending = 1;
  for (const el of form.querySelectorAll('[data-epoch]')) el.value = new Date(form.elements[el.dataset.epoch].value).getTime() || '';
  const data = new FormData(form);
  if (e.submitter?.name) data.set(e.submitter.name, e.submitter.value);
  const buttons = [...form.querySelectorAll('button')], pressed = e.submitter || buttons[0], was = pressed.textContent;
  buttons.forEach(b => { b.disabled = true; });
  const slow = setTimeout(() => { pressed.textContent = 'Working…'; }, 400);
  form.querySelector('.formnote')?.remove();
  let r;
  try {
    const res = await fetch(form.getAttribute('action'), { method: 'POST', headers: { 'X-CivGov': '1' }, body: form.enctype === 'multipart/form-data' ? data : new URLSearchParams(data) });
    r = await res.json();
  } catch { r = { ok: false, pending: true, text: 'The website could not be reached. Try again.' }; }
  clearTimeout(slow);
  if (r.ok) {
    if (r.go) { sessionStorage.toast = JSON.stringify(r); location.href = r.go; return; }
    toast(r);
    try { await refresh(form); } catch { location.reload(); }
    return;
  }
  delete form.dataset.sending;
  pressed.textContent = was;
  buttons.forEach(b => { b.disabled = false; });
  // While the first try may still run, keep its one-time key so trying again cannot do it twice.
  if (!r.pending) form.rk.value = newKey();
  const note = Object.assign(document.createElement('p'), { className: 'formnote', textContent: r.text });
  note.setAttribute('role', 'alert');
  items(note, r.detail);
  if (r.go) note.append(' ', Object.assign(document.createElement('a'), { href: r.go, textContent: 'Sign in' }));
  form.append(note);
});

const options = xs => xs.map(([v, t]) => new Option(t, v));
/** The control that suits a constitution rule: yes/no, a list of offices, a fixed set, or a plain field. */
function ruleControl(kind, value, roles) {
  const pick = xs => { const s = document.createElement('select'); s.append(...options(xs)); s.value = value; return s; };
  const offices = roles.map(r => [r, r.replaceAll('_', ' ')]);
  const cap = s => s[0].toUpperCase() + s.slice(1).replaceAll('_', ' ');
  const el = kind === 'bool' ? pick([['true', 'Yes'], ['false', 'No']]) : kind === 'role' ? pick([['none', 'Nobody'], ...offices]) : kind === 'access' ? pick([['any', 'Anyone allowed by its own rules'], ['off', 'Nobody: switched off'], ...offices])
    : kind.includes('|') ? pick(kind.split('|').map(x => [x, cap(x)])) : Object.assign(document.createElement('input'), { value, inputMode: kind === 'int' ? 'numeric' : 'text' });
  return Object.assign(el, { name: 'value', required: true });
}

function setup() {
  // Fields that belong to one choice of a select; the others are disabled so they are not sent.
  // Charging: once an offence is chosen, the penalty to ask for is held to what its law allows.
  for (const box of main.querySelectorAll('[data-ranges]')) {
    const ranges = JSON.parse(box.form.querySelector('[data-range-data]').textContent);
    const fit = () => {
      const r = ranges[(box.value.match(/^§?\s*(\d+(?:\.\d+)*)/) || [])[1]];
      for (const [k, i] of [['days', 0], ['fine', 2]]) { const n = box.form.elements[k]; n.min = r ? r[i] : 0; n.max = r ? r[i + 1] : ''; n.placeholder = r ? `${r[i]} to ${r[i + 1]}` : 'up to the court'; }
    };
    box.addEventListener('input', fit); fit();
  }
  for (const select of main.querySelectorAll('select[data-switch]')) {
    const show = () => { for (const f of select.form.querySelectorAll(`fieldset[data-of="${select.dataset.switch}"]`)) f.hidden = f.disabled = !f.dataset.is.split(' ').includes(select.value); };
    select.addEventListener('change', show);
    show();
  }
  for (const select of main.querySelectorAll('select[data-rules]')) {
    const box = select.closest('fieldset, form'), { rules, roles } = JSON.parse(box.querySelector('[data-rule-data]').textContent);
    select.addEventListener('change', () => {
      const [kind, value, about] = rules[select.value] || ['text', '', ''];
      box.querySelector('.value').replaceChildren(ruleControl(kind, value, roles));
      box.querySelector('[data-hint]').textContent = about;
    });
  }
  for (const input of main.querySelectorAll('[data-filter]')) {
    const near = input.closest('details'), rows = [...(near || main).querySelectorAll('[data-row]')];
    input.addEventListener('input', () => { const t = input.value.trim().toLowerCase(); for (const r of rows) r.hidden = !r.textContent.toLowerCase().includes(t); });
  }
  // The standard wording of the chosen motion.
  for (const select of main.querySelectorAll('select.tmpl')) {
    const texts = JSON.parse(select.form.querySelector('.tmpl-data').textContent), show = () => { select.form.querySelector('.preview').textContent = (texts[select.value] || '').replaceAll('{text}', '…').replace(/{(\w+)}/g, '[$1]'); };
    select.addEventListener('change', show);
    show();
  }
}
setup();
if (sessionStorage.toast) { const r = JSON.parse(sessionStorage.toast); delete sessionStorage.toast; toast(r); }
