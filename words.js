// The website's own words. The plugin answers in chat ("Usage: /case charge <id> <code>"); nothing here should read
// like that. outcome() turns a finished request into one plain sentence, change() reads a bill's provisions as
// English, and CIVIC names the public services.

const nice = s => String(s || '').replace(/_/g, ' ').trim();
const cap = s => s ? s[0].toUpperCase() + s.slice(1) : s;
const word = s => cap(nice(s).toLowerCase());

const RULE_WORDS = { int: 'number', bool: 'yes or no', role: 'office' };
/** A constitution rule's key as a phrase: "vote_hours" -> "Vote hours". */
const rule = key => /^access_/.test(key) ? `Who may use: ${(CIVIC[key.slice(7)] || [key.slice(7)])[0]}` : cap(nice(key));

const OFFICE_FIELDS = { seats: 'Number of seats', term_days: 'Length of a term (days)', max_terms: 'Most terms allowed', term_limit_mode: 'How terms are counted',
  appointed_by: 'Who fills it', eligible: 'Who is eligible', remove_on_conviction: 'Removed on conviction' };
const COURT_FIELDS = { priority: 'Order (lower hears first)', appeals_to: 'Appeals go to', subjects: 'Subjects it hears', jury: 'Jury', judge: 'Judges', kind: 'Kind', max_damages: 'Most damages it can award', delete: 'Abolish the court' };
const POLICY_RULES = { head: 'changed by its head', vote: 'changed by a vote of the department', law: 'changed only by law' };
const DEPT_FIELDS = { head: 'Head office', jurisdiction: 'Jurisdiction', budget: 'Budget per payday', policies: 'How its policies change', reserve: 'Keep a policy to the legislature', release: 'Give a policy back to the department', delete: 'Close the department' };
const TAX_FIELDS = { 'income.brackets': 'Income tax brackets', 'head.amount': 'Head tax', 'property.method': 'Property tax method', 'property.rate': 'Property tax rate',
  'business.flat': 'Business tax, flat', 'business.revenue_percent': 'Business tax, % of revenue', 'exempt.roles': 'Offices exempt from tax', 'period.hours': 'How often taxes are collected' };
/** "fee=20 days=30 about=Any words" as an object. */
function terms(text) {
  const out = {}; let rest = String(text || '').trim(), m;
  while ((m = rest.match(/^about=(.+)$|^([a-z_]+)=(\S+)\s*/))) { if (m[1]) { out.about = m[1].trim(); break; } out[m[2]] = m[3]; rest = rest.slice(m[0].length); }
  return out;
}
const PERMITS = { visitor: 'Visitor', work: 'Work permit', resident: 'Residence permit' };
const LEVELS = { none: 'Anyone', visitor: 'Visitors and up', work: 'Work permit holders and up', resident: 'Residents and up', citizen: 'Citizens only' };
const STATUS_RULES = { own_land: 'Who may own land', rent_land: 'Who may rent land', run_business: 'Who may run a business', hold_office: 'Who may hold appointed offices', enter: 'Who may enter registered land',
  citizen_after_days: 'Days as a resident before someone may apply for citizenship (approval still needed)', settle_days: 'Days to settle after giving up citizenship', contest_days: 'Days to contest a removal', barred_days: 'Days kept out after a removal', overstay_fine: 'Fine for overstaying', officer_hints: 'What officers get about people without a permit', home_minutes: 'Minutes on a plot before it looks like a home' };
const HINTS = { off: 'Nothing', alert: 'Messages', outline: 'Messages, and an outline of the plot' };
const unit = k => /percent|(sale|transfer)_tax$/.test(k) ? '%' : (String(k).match(/_(hours|days|minutes|blocks)$/) || [])[1] || '';
/** The terms of a licence or permit in a few words. */
const USUAL_DAYS = { visitor: 7, work: 30, resident: 0 };
function termLine(text, permit) {
  const t = terms(text), some = k => t[k] != null && t[k] !== 'none';
  return [some('fee') && (t.fee === '0' ? 'free' : `fee ${t.fee}`), some('fine') && `fine ${t.fine} without it`, some('days') ? (t.days === '0' ? 'never expires' : `lasts ${t.days} days`) : t.days === 'none' && permit in USUAL_DAYS && (USUAL_DAYS[permit] ? `lasts the usual ${USUAL_DAYS[permit]} days` : 'never expires'), some('business') && `for every ${nice(t.business)}`, t.required === 'true' && 'needed before opening',
    some('limit') && t.limit !== '0' && `at most ${t.limit} at once`, some('head_tax') && t.head_tax !== '0' && `pays ${t.head_tax}% of the head tax`, t.approval === 'true' ? 'needs approval' : t.approval === 'false' && 'no approval needed', t.open === 'false' && 'closed to applications', some('about') && t.about].filter(Boolean).join(', ');
}
/** A rule set by law under its key, "license.bank" or "status.work", and its value. */
const ruleNames = {};
const ruleName = key => { const n = ruleNames[String(key).split('.').pop()]; return n ? `the rule “${n}”` : 'a custom rule'; };
const lawRule = k => k.startsWith('rule.') ? cap(ruleName(k)) : k.startsWith('license.') ? cap(nice(k.slice(8))) + ' licence' : PERMITS[k.slice(7)] || STATUS_RULES[k.slice(7)] || cap(nice(k.slice(7)));
const lawValue = (k, v) => k.startsWith('rule.') ? (v === 'on' ? 'in force' : 'not in force') : v === 'none' && !/own_land|rent_land|run_business|hold_office|enter/.test(k) ? 'none' : k.startsWith('license.') || PERMITS[k.slice(7)] ? termLine(v, k.slice(7)) : HINTS[v] || LEVELS[v] || v;
const RENT_FIELDS = { 'rent.max': 'Most rent per week', 'rent.value_percent': 'Most rent per week, % of the plot\'s value', 'rent.min_hours': 'Least time between payments', 'rent.increase_percent': 'Largest increase at once, %', 'rent.notice_hours': 'Notice before an increase' };
const rentField = k => RENT_FIELDS[k] || cap(nice(String(k).replace(/^rent\.max\./, 'most rent per week, '))) + ' land';
const rentValue = (k, v) => k === 'rent.min_hours' ? every(v).replace(/^every (?=\D)/, 'one ').replace(/^every /, '') : k === 'rent.notice_hours' ? `${v} hours` : k.endsWith('percent') ? `${v}%` : nice(v);
/** Hours as a schedule: 168 -> "every week". */
const every = h => { const n = Number(h), [k, u] = n % 168 === 0 ? [n / 168, 'week'] : n % 24 === 0 ? [n / 24, 'day'] : [n, 'hour']; return !n ? `on this schedule: ${nice(h)} hours` : k === 1 ? `every ${u}` : `every ${k} ${u}s`; };
const APPOINTERS = { SOVEREIGN: 'the sovereign', LEGISLATURE: 'the legislature', ELECTION: 'election' };
const appointer = a => APPOINTERS[a] || (/^ROLE:/i.test(a || '') ? 'the ' + nice(a.slice(5)) : nice(a));

/** "10 within 7 noappeal" -> "10, if decided within 7 days and not appealed". */
const bonus = t => { const [, n, d, a] = String(t || '').trim().match(/^(\d+)(?:\s+within\s+(\d+))?(\s+noappeal)?/i) || [null, nice(t)]; const ifs = [d && `decided within ${d} days`, a && 'not appealed'].filter(Boolean); return n + (ifs.length ? `, if ${ifs.join(' and ')}` : ''); };
/** "0:0,50:10" -> "10% above 50". */
const brackets = t => /^[\d:, ]+$/.test(t || '') ? String(t).split(',').map(x => x.trim().split(':')).filter(([, p]) => Number(p)).map(([from, p]) => `${p}% above ${from}`).join(', ') || 'none' : nice(t);

/** A bill action or proposal as a sentence. `who` turns a player id into a name, `power` a permission into its description. */
function change(a, who = x => x, power = x => nice(x).toLowerCase()) {
  const x = nice(a.arg1), raw = String(a.arg2 ?? ''), y = nice(raw), person = raw.length === 36 ? who(raw) : raw;
  const [field, ...rest] = raw.split('='), value = nice(rest.join('=').replace(/,/g, ', '));
  switch (a.type) {
    case 'bill': return `Pass bill ${x}`;
    case 'override': return `Override the veto of bill ${x}`;
    case 'ratify': return 'Ratify the constitution';
    case 'treaty': return `Ratify treaty ${x}`;
    case 'confidence': return `No confidence: remove ${person} as ${x}`;
    case 'repeal': return `Repeal §${a.arg1}`;
    case 'grant': return `Give the ${x} the power to ${power(raw)}`;
    case 'revoke': return `Take from the ${x} the power to ${power(raw)}`;
    case 'appoint': return `Appoint ${person} as ${x}`;
    case 'remove': return `Remove ${person} as ${x}`;
    case 'impeach': return `Impeach ${person} as ${x}`;
    case 'createrole': return `Create the office of ${x}, filled by ${appointer(raw)}`;
    case 'deleterole': return `Abolish the office of ${x}`;
    case 'roleset': return `${x}: ${(OFFICE_FIELDS[field.trim()] || nice(field)).toLowerCase()} set to ${field.trim() === 'appointed_by' ? appointer(rest.join('=')) : value}`;
    case 'amend': case 'amend2': return `${a.type === 'amend2' ? 'Confirm the constitution change' : 'Constitution'}: ${rule(a.arg1 || '').toLowerCase()} set to ${y}`;
    case 'salary': return `Pay the ${x} ${y} each payday`;
    case 'casepay': return /^none$/i.test(raw.trim()) ? `End the case bonus for the ${x}` : `Pay the ${x} a bonus for each case won: ${bonus(raw)}`;
    case 'taxset': if (a.arg1 === 'period.hours') return raw === 'none' ? 'Collect taxes as often as the constitution says' : `Collect taxes ${every(raw)}`;
      return `${TAX_FIELDS[a.arg1] || cap(nice(String(a.arg1 || '').replace(/^property\.rate\./, 'property tax rate, ')))} set to ${a.arg1 === 'income.brackets' ? brackets(raw) : y}`;
    case 'rentset': return raw === 'none' ? `Lift the limit: ${rentField(a.arg1).toLowerCase()}` : `Limit rents: ${rentField(a.arg1).replace(/, %$/, '').toLowerCase()} set to ${rentValue(String(a.arg1), raw)}`;
    case 'licenseset': return raw === 'none' ? `End the ${x.toLowerCase()} licence` : `${lawRule('license.' + String(a.arg1).toLowerCase())}: ${termLine(raw)}`;
    case 'immigrationset': return `${lawRule('status.' + String(a.arg1).toLowerCase())}: ${lawValue('status.' + a.arg1, raw)}`;
    case 'ruleset': return `${/^off$/i.test(raw) ? 'End' : 'Start'} ${ruleName(a.arg1)}`;
    case 'deptcreate': return `Create the ${x} department (${y.replace(/,/g, ', ')})`;
    case 'deptset': if (field.trim() === 'policies') return `${x} department: its policies are ${POLICY_RULES[String(value).trim()] || nice(value)}`;
      if (/^(reserve|release)$/.test(field.trim())) return `${x} department: ${rule(String(value).trim()).toLowerCase()} is ${field.trim() === 'reserve' ? 'decided only by law' : 'the department\'s to decide'}`;
      return field.trim() === 'delete' ? `Close the ${x} department` : `${x} department: ${(DEPT_FIELDS[field.trim()] || nice(field)).toLowerCase()} set to ${value}`;
    case 'roledept': return /^none$/i.test(raw) ? `Take the ${x} out of its department` : `Move the ${x} into the ${y} department`;
    case 'courtcreate': { const [kind, judge] = raw.split(' '); return `Establish the ${x} (${nice(kind)}), with judges from the ${nice(judge)} office`; }
    case 'courtset': return field.trim() === 'delete' ? `Abolish the ${x}` : `${x}: ${(COURT_FIELDS[field.trim()] || nice(field)).toLowerCase()} set to ${value}`;
    case 'war': return `Declare war on ${x}: ${raw}`;
    case 'endemergency': return 'End the state of emergency';
    case 'emergency': return `Extend the state of emergency by ${x} hours`;
    case 'measure': return `Put on the ballot of election ${x}: ${y}`;
    default: return [nice(a.type), x, person].filter(Boolean).join(' ');
  }
}

/** Public services: action -> [title, what it does]. The plugin decides who may use each. */
const CIVIC = {
  intake: ['Arrest queue', 'See the arrests waiting for a prosecutor.'], claim: ['Claim an arrest', 'Take responsibility for prosecuting an arrest.'],
  decline: ['Decline to prosecute', 'Release the suspect without charges.'], charge: ['Open a case', 'Start a criminal case from an arrest you claimed.'],
  link: ['Link to a case', 'Attach the arrest to a case you already opened.'], release: ['Release before trial', 'Let the defendant out while the case goes on.'],
  visit: ['Visit a prisoner', 'Done in game.'], call: ['Message a prisoner', 'Send a prisoner a message.'], leave: ['Grant prison leave', 'Let a prisoner out for a set time.'],
  escape: ['Report an escape', 'Record that a prisoner got away.'], summon: ['Summon a witness', 'Call someone to testify.'], testify: ['Testify', 'Answer a summons.'],
  plea: ['Offer a plea deal', 'Offer the defendant an agreed sentence.'], agree: ['Agree to a plea', 'Accept the deal you were offered.'], accept: ['Approve a plea', 'As judge, approve an agreed plea.'],
  seal: ['Seal the record', 'Hide or reopen the case file.'], restrict: ['Restraining order', 'Keep the defendant off a plot.'], contempt: ['Contempt of court', 'Fine someone for contempt.'],
  service: ['Community service', 'Order work instead of prison.'], probation: ['Probation', 'Release under conditions.'], suspend: ['Suspend the sentence', 'Hold the sentence back under conditions.'],
  parole: ['Parole', 'Release a prisoner early under conditions.'], complete: ['Mark an order complete', 'Close an order that was carried out.'], revoke: ['Revoke an order', 'End parole, probation or suspension.'],
  expunge: ['Expunge a case', 'Erase a case from the public record.'], join: ['Join a lawsuit', 'Join a suit as another plaintiff.'], theory: ['Change how a charge is brought', 'Attempt, conspiracy or completed.'],
  recognize: ['Recognise a foreign verdict', 'Give a foreign judgment effect here.'], sentence: ['Exile or revoke citizenship', 'Impose a civic penalty.'], warcrime: ['Add a war crime', 'Tie the case to a war.'],
  review: ['Committee decision', 'Send a bill to the floor or back to its sponsor.'], debate: ['Extend debate', 'Keep a vote open longer.'], sunset: ['Set an expiry', 'Make a bill\'s laws lapse after a time.'],
  veto: ['Strike one section', 'Veto a single section of a bill.'], order: ['Temporary order', 'Change a number in the constitution for a short time.'], proxy: ['Name a proxy', 'Let someone vote in your place.'],
  cast: ['Vote as a proxy', 'Vote for someone who named you.'], gift: ['Declare a gift', 'Put a gift on the public record.'], lobby: ['Record lobbying', 'Put a lobbying contact on the public record.'],
  confidence: ['Vote of no confidence', 'Ask the legislature to remove an official.'], party: ['Found a party', 'Register a political party.'], affiliate: ['Join a party', 'Set or clear your party.'],
  campaign: ['Declare campaign spending', 'Put spending on the public record.'], district: ['Set a district', 'Limit an election to a plot.'], register: ['Register to vote', 'Join the voter roll.'],
  statement: ['Candidate statement', 'Write what voters will read.'], schedule: ['Schedule a debate', 'Set a time and place.'], recall: ['Recall an official', 'Ask voters to remove someone.'],
  tariff: ['Charge a tariff', 'Record a tariff on goods.'], license: ['Issue a licence', 'License an activity.'], contract: ['Open a contract', 'Invite bids for work.'], bid: ['Bid on a contract', 'Offer a price and a plan.'],
  award: ['Award a contract', 'Choose the winning bid.'], deliver: ['Report delivery', 'Show the work is done.'], pay: ['Pay a contract', 'Pay for delivered work.'], project: ['Start a public project', 'Set aside a budget.'],
  milestone: ['Pay a milestone', 'Pay for part of a project.'], welfare: ['Claim welfare', 'Done in game.'], will: ['Name an heir', 'Choose who inherits.'], inherit: ['Claim an inheritance', 'Claim as someone\'s heir.'],
  bankruptcy: ['File for bankruptcy', 'For yourself or your business.'], discharge: ['Discharge a bankruptcy', 'End a bankruptcy.'], subsidy: ['Grant a subsidy', 'Support a business.'], inspect: ['Inspect a business', 'Record a price or wage.'],
  domain: ['Take land for public use', 'Acquire a plot with compensation.'], permit: ['Issue a building permit', 'Allow work on a plot.'], zoning: ['Report a zoning breach', 'Record how a plot is really used.'],
  abandon: ['Report abandoned land', 'Start the process for an unused plot.'], share: ['Share a plot', 'Add a co-owner or a right of way.'], sell: ['Offer a plot for sale', 'Name a buyer and a price.'], buy: ['Buy an offered plot', 'Done in game.'],
  embassy: ['Open an embassy', 'Give a partner nation a plot.'], sanction: ['Impose sanctions', 'Sanction a player or nation.'], truce: ['Propose a truce', 'Pause a war.'], confirm: ['Confirm a proposal', 'Accept a partner\'s proposal.'],
  tier: ['Set a citizenship tier', 'Resident, citizen or honorary.'], apply: ['Apply for citizenship', 'Tell the registrar why.'], admit: ['Decide an application', 'Approve or reject it.'], title: ['Grant a title', 'Honour someone.'],
  pardon: ['Clear a record', 'Restore someone\'s civic standing.'],
};
const FIELD_WORDS = { 'hours-from-now': 'Hours from now', 'donor-and-purpose': 'Donor and purpose', numericRule: 'Rule', observedZone: 'Zone observed', units: 'Prison time', 'delegate/none': 'Player, or none', 'party/none': 'Party, or none', 'title/none': 'Title, or none',
  'personal/businessID': '"personal" or business no.', foreignCaseID: 'Foreign case no.' };
const field = f => FIELD_WORDS[f] || (/ID$/.test(f) ? cap(f.replace(/ID$/, '').replace(/([A-Z])/g, ' $1').toLowerCase()) + ' no.' : f.includes('/') ? 'Choice' : cap(f.replace(/-/g, ' ')));

// ------------------------------------------------------------------ results

/** What to say when a command worked: "command subcommand" -> text, or a function of its words. */
const DONE = {
  'nation found': 'Nation founded. It is a draft until you ratify it.', 'nation ratify': (w, r) => /referendum|vote/i.test(r) ? 'Ratification has been put to a referendum.' : 'Constitution ratified.',
  'nation set': w => `${rule(w[3] || '')} updated.`,
  'role appoint': (w, r) => /vote|proposal|tabled/i.test(r) ? 'Put to the legislature for a vote.' : `${w[4]} is now ${nice(w[3])}.`,
  'role remove': (w, r) => /vote|proposal|tabled/i.test(r) ? 'Put to the legislature for a vote.' : `${w[4]} is no longer ${nice(w[3])}.`,
  'role create': w => `Office of ${nice(w[3])} created.`, 'role perm': w => `Powers of the ${nice(w[3])} updated.`, 'role set': w => `${nice(w[3])} updated.`,
  'bill create': 'Draft created.', 'bill preamble': 'Preamble saved.', 'bill section': 'Section added.', 'bill replace': 'Section saved.', 'bill unsection': 'Section removed.',
  'bill action': 'Change added.', 'bill unaction': 'Change removed.', 'bill decree': 'Enacted. The bill is now law.', 'bill assent': 'Signed into law.', 'bill veto': 'Bill vetoed.',
  'bill submit': (w, r) => /committee/i.test(r) ? 'Sent to committee.' : 'Submitted. The vote is open.',
  'leg vote': w => `You voted ${w[3]}.`, 'leg propose': 'Proposal tabled. The vote is open.', 'leg close': 'Vote closed.', 'leg decree': 'Decided by decree.',
  'case file': 'Case opened. Add the charges next.', 'case charge': 'Charge saved.', 'case uncharge': 'Charge dropped.', 'case relief': 'Request to the court saved.', 'case evidence': 'Evidence added.',
  'case submit': 'Submitted to the court.', 'case withdraw': 'Withdrawn.', 'case take': 'You are now the judge in this case.', 'case recuse': 'You have stepped down from this case.',
  'case venue': w => w[3] === 'web' ? 'The trial will be held on the website.' : 'The trial will be held in game.', 'case schedule': 'Hearing scheduled.', 'case counsel': w => w[3] === 'self' ? 'You will represent yourself.' : `${w[3]} is now your lawyer.`,
  'case defender': 'Public defender requested.', 'case motion': 'Filed.', 'case rule': w => `Ruling entered: ${w[4]}.`, 'case jury': (w, r) => (r.match(/Summoned \d+ juror/) || ['Jurors summoned'])[0].replace(/juror$/, 'jurors') + '.',
  'case serve': w => w[3] === 'accept' ? 'You are sworn in as a juror.' : 'You declined jury duty.', 'case strike': 'Juror struck.', 'case bail': 'Bail set.', 'case convene': 'Court is in session.', 'case adjourn': 'The court day is over.', 'case floor': 'Done.',
  'case vote': 'Your vote is recorded.', 'case verdict': 'Verdict entered.', 'case sentence': 'Sentence passed.', 'case judgment': 'Judgment entered.', 'case override': 'Decree entered.', 'case pardon': 'Pardoned.',
  'case appeal': 'Appeal filed.', 'case ruling': 'Appeal decided.', 'case dismiss': 'Case dismissed.', 'case forfeit': 'Bail forfeited and a warrant issued.', 'suit file': 'Lawsuit filed.',
  'warrant issue': 'Warrant issued.', 'warrant revoke': 'Warrant revoked.', 'review file': 'Challenge filed.', 'review take': 'You will decide this challenge.', 'review rule': 'Ruling entered.', 'review vote': 'Vote recorded.', 'review appeal': 'Appeal filed.',
  'incident report': 'Incident reported.', 'incident note': 'Statement added.', 'ticket issue': 'Ticket written.',
  'election create': 'Election created.', 'election run': 'You are on the ballot.', 'election withdraw': 'You are off the ballot.', 'election open': 'Voting is open.', 'election tally': 'Votes counted.', 'election certify': 'Result certified.', 'election reject': 'Result rejected. Everyone votes again.', 'election handover': 'You no longer run this election.',
  'election webvote': 'Your ballot has been cast.', 'petition create': 'Petition started.', 'petition sign': 'Signed.',
  'treaty create': 'Draft treaty created.', 'treaty preamble': 'Preamble saved.', 'treaty clause': 'Article added.', 'treaty unclause': 'Article removed.', 'treaty invite': 'Nation invited.', 'treaty send': 'Sent for signature.',
  'treaty sign': (w, r) => /ratify/i.test(r) ? 'Signed. Your legislature must now approve it.' : 'Signed.', 'treaty reject': 'Treaty rejected.', 'treaty withdraw': 'Withdrawn from the treaty.',
  'extradite request': 'Request sent.', 'extradite approve': 'Extradition approved.', 'extradite deny': 'Extradition denied.', 'treasury spend': 'Payment made. It is owed until they receive it in game.', 'payroll run': 'Payday run.',
  'tax set': 'Tax updated.', 'plot approve': 'Approved.', 'plot deny': 'Denied.', 'plot assess': 'Assessment saved.', 'plot limit': 'Rent limit updated.', 'plot rent': (w, r) => /offered/i.test(r) ? 'Offer sent. They become your tenant when they accept.' : /increase/i.test(r) ? 'Your tenant has been given notice of the increase.' : 'Rent changed.',
  'license apply': (w, r) => /inspector will decide/i.test(r) ? 'Applied. An inspector will decide.' : 'Applied. The licence starts once any fee is paid in game.', 'license approve': 'Licence approved.', 'license deny': 'Licence denied.', 'license revoke': 'Licence revoked.', 'license fine': 'Violation recorded.', 'license set': 'Licence updated.',
  'rule apply': (w, r) => /official will decide/i.test(r) ? 'Asked. An official will decide.' : 'Accepted. You meet every condition.', 'rule approve': 'Accepted.', 'rule refuse': 'Refused.', 'rule withdraw': 'Request withdrawn.', 'rule appeal': 'Appealed. A judge will decide.', 'rule decide': 'Appeal decided.',
  'rule drop': 'Set aside.', 'rule note': 'Written down. The player was told and can answer.', 'rule reply': 'Your answer is on the record.', 'rule start': (w, r) => /vote/i.test(r) ? 'Put to a vote of the department.' : 'The rule is in force.', 'rule stop': (w, r) => /vote/i.test(r) ? 'Put to a vote of the department.' : 'The rule has ended.',
  'immigration apply': (w, r) => /officer will decide/i.test(r) ? 'Applied. An immigration officer will decide.' : 'Applied. Your permit starts once any fee is paid in game.', 'immigration approve': 'Approved.', 'immigration deny': 'Denied.', 'immigration revoke': 'Permit revoked.', 'immigration remove': 'Notice given. They have time to contest it.',
  'immigration contest': 'Contested. A judge will decide, and you may stay until then.', 'immigration appeal': 'Appealed. Another judge will decide.', 'immigration rule': 'Ruling entered.', 'immigration fine': 'Fined.', 'immigration set': 'Immigration rule updated.', 'immigration renounce': 'You have given up your citizenship.',
  'plot transfer': (w, r) => /approv/i.test(r) ? 'Sent to a land registrar for approval.' : 'Plot transferred.',
  'plot accept': 'You are now a tenant.', 'plot decline': 'Offer declined.', 'plot leave': 'You have left the plot.', 'plot evict': 'Eviction notice given.',
  'business approve': 'Business approved.', 'business deny': 'Business denied.', 'business suspend': 'Business suspended.', 'business reinstate': 'Business reinstated.',
  'dept create': 'Department created.', 'dept set': 'Department updated.', 'dept policy': (w, r) => /vote/i.test(r) ? 'Put to a vote of the department.' : 'Policy changed.', 'dept vote': 'Your vote is recorded.', 'dept assign': 'Office moved.', 'war declare': (w, r) => /vote|proposal|legislature/i.test(r) ? 'Put to the legislature for a vote.' : 'War declared.', 'war surrender': 'Surrendered.',
};

/** A refusal, without the chat commands it may contain. */
function reason(response, perms = []) {
  let t = String(response || '').replace(/Sec\. (?=\d)/g, '§').replace(/\r/g, '');
  if (/^\s*Usage:/i.test(t) || /^\s*\/\w+/.test(t)) return 'Some details are missing or not valid. Check the form and try again.';
  const need = t.match(/You need ([A-Z_]+) in (.+?)\. Roles with it: (.*?)\.?\s*$/m) || t.match(/Requires ([A-Z_]+) in (.+)/);
  if (need) {
    const what = perms.find(p => p.key === need[1])?.description;
    const offices = need[3] && !/^(none|nobody)?$/i.test(need[3]) ? ` Offices that can: ${nice(need[3])}.` : '';
    return `Your office does not allow this${what ? `: it needs the power to ${what[0].toLowerCase() + what.slice(1).replace(/\s*\(.*\)$/, '')}` : ''}.${offices}`;
  }
  t = t.split('\n').map(l => l.trim()).filter(l => l && !/^[-/]/.test(l)).slice(0, 2).join(' ');
  t = t.replace(/\s*\([^()]*\/[a-z]+ [^()]*\)/g, '');
  const kept = t.split(/(?<=[.!?])\s+/).map(s => {
    const cut = s.search(/(?:^|[\s:(])\/[a-z]+(?:\s|$)/);
    if (cut < 0) return s;
    const before = s.slice(0, cut);
    // "The judge sets bail: /case bail ..." keeps its first half; "See /law code X" is only a command.
    return /[:;]\s*$/.test(s.slice(0, cut + 1)) || s[cut] === ':' ? before.replace(/[:;\s]+$/, '') + '.' : '';
  }).filter(Boolean).join(' ').trim();
  return cap(kept.replace(/<[^<>]*>/g, '').replace(/\b[a-z]+(?:_[a-z]+)+\b/g, nice).trim()) || 'That could not be done. Check the details and try again.';
}

/** The result of a queued command: { ok, text, detail? }. `row` is its gov_web_requests row. */
function outcome(row, perms = []) {
  if (!row || row.status !== 'done') return { ok: false, text: 'The game server has not answered yet. Your request is saved and will run when it does.' };
  const words = String(row.command || '').trim().replace(/^\//, '').split(/\s+/), key = `${words[0]} ${words[1] || ''}`.toLowerCase();
  const response = String(row.response || '');
  // Rows from before the plugin reported success are judged by their wording.
  const ok = row.ok == null ? !/^(Usage:|You need |Only |Unknown |No |Restricted|Requires )/.test(response) : Boolean(Number(row.ok));
  if (!ok) return { ok, text: reason(response, perms) };
  if (key === 'election audit') return { ok, text: 'Audit finished.', detail: response.split('\n').slice(1).map(l => l.trim()).filter(Boolean) };
  if (words[0] === 'civic') {
    const no = (response.match(/#(\d+)/) || [])[1], title = (CIVIC[(words[2] || '').toLowerCase()] || ['Request'])[0];
    return { ok, text: /^Opened draft case/.test(response) ? 'Case opened. Add the charges next.' : `${title}: done.${/^Recorded/.test(response) && no ? ` Record no. ${no}.` : ''}` };
  }
  const said = DONE[key] ?? (/^Private ballot/.test(row.command) ? DONE['election webvote'] : 'Done.');
  return { ok, text: typeof said === 'function' ? said(words, response) : said };
}

/** Where to go after creating something, or null to stay on the page. */
function next(row) {
  const words = String(row?.command || '').trim().split(/\s+/), r = String(row?.response || ''), key = `${words[0]} ${words[1]}`;
  const at = (re, to) => { const m = r.match(re); return m ? to + m[1] : null; };
  if (row?.ok != null && !Number(row.ok)) return null;
  if (key === 'bill create') return at(/bill #(\d+)/, '/bill/');
  if (key === 'case file' || key === 'suit file' || words[0] === 'civic' && words[2] === 'charge') return at(/case #(\d+)/, '/case/');
  if (key === 'case appeal') return at(/Appeal #(\d+)/, '/case/');
  if (key === 'treaty create') return at(/treaty #(\d+)/, '/treaty/');
  if (key === 'election create') return at(/[Ee]lection #(\d+)/, '/election/');
  if (key === 'review file' || key === 'review appeal') return at(/#(\d+)/, '/review/');
  if (key === 'nation found') return '/n/' + encodeURIComponent(words[2]);
  return null;
}

/** A notice or log line for the website: chat commands removed, "case #12" left for the page to link. */
const notice = s => String(s || '').replace(/<[^>]+>/g, '').replace(/Sec\. (?=\d)/g, '§')
  .replace(/\s*\((?:[^()]*\s)?\/[a-z]+ [^()]*\)/g, '')
  .replace(/[:.]?\s*(?:(?:See|Read it with|Read it|Pay with|Vote with|Legislators vote with|Retain counsel with|Post it with)\s+)?\/(?:case|bill|leg|civic|ticket|review|election|treaty|warrant|fine|law|petition|incident|extradite|suit|tax|salary|bail|dept|license|immigration|plot|business)\b[^.]*(?=\.|$)/g, '')
  .replace(/\s{2,}/g, ' ').replace(/\.{2,}/g, '.').trim();

/** The heading a constitution rule is listed under in the editor: the first pattern that matches its key. */
const RULE_GROUPS = [
  ['Who may use a service', /^access_/],
  ['Head of state and lawmaking', /^(sovereign_role|ratif|amend|referendum|vote_|auto_close|quorum|pass_percent|max_open|veto|line_veto|committee|upper_role|debate|filibuster|proxy|order_hours|treaty_rat)/],
  ['Elections', /^(poll_|election|web_voting|auto_elections|campaign|runoff|registration_hours|absentee|ballot|measure|initiative|resident_vote|honorary_vote)/],
  ['Police, arrest and prison', /^(warrant|unpaid_fine|arrest|cuff|rearrest|redetention|detention|prison|max_warrants|armed_entry|escape|recapture|work_release|citation|max_citations|intake|probable|witness|combat)/],
  ['Courts and trials', /^(jury|judicial|judge|trial|court|defen[sd]e|public_defen|allow_pro_se|appeal|max_appeals|hearing|bail|civil|case|double|speedy|max_resched|conflict|ex_post|max_cases|frivolous|class_actions|habeas|review|contempt|limitation|repeat|attempt|conspiracy|expunge|conditional|suspended|supreme|record_trials|sentence_limit)/],
  ['Crime and punishment', /^(penalty|max_sentence|fine|remove_offices|exile)/],
  ['Money and taxes', /^(payroll|treasury|spend|tax|income|salary|max_salary|auto_audit|vault|max_exempt|welfare|bankruptcy|departments)/],
  ['Land, trade and business', /^(plot|business|rent|max_rent|eviction|license|immigration|tariff|minimum_wage|price|trade|transfer|zoning|permit)/],
  ['War, coups and emergencies', /^(coup|emergency|war|pow|release_pows|surrender|absorb|mutual)/],
  ['Citizens and everything else', /./],
];
const ruleGroup = key => RULE_GROUPS.find(([, re]) => re.test(key))[0];

module.exports = { ruleNames, terms, termLine, lawRule, lawValue, PERMITS, LEVELS, HINTS, unit, STATUS_RULES, POLICY_RULES, every, RENT_FIELDS, rentField, rentValue, RULE_GROUPS, ruleGroup, bonus, brackets, nice, cap, word, rule, change, appointer, CIVIC, field, outcome, reason, next, notice, OFFICE_FIELDS, COURT_FIELDS, DEPT_FIELDS, TAX_FIELDS };
