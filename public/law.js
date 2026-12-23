// Law text shared by the bill editor and the server: penalties written out in words, and whole laws pasted as text.
(function (root, make) { if (typeof module === 'object') module.exports = make(); else root.Law = make(); })(this, () => {
  /** "1-7 days, fine 0-64, jury, class felony" -> the penalty fields it names. */
  function penalty(text) {
    const p = {};
    for (const part of String(text || '').split(/[,;]/).map(x => x.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean)) {
      let m;
      if ((m = part.match(/^(?:a )?fine (?:of )?(?:(\d+)\s*(?:-|–|to)\s*)?(\d+)/))) { p.minf = Number(m[1] || 0); p.maxf = Number(m[2]); }
      else if ((m = part.match(/^(?:prison )?(?:up to )?(?:(\d+)\s*(?:-|–|to)\s*)?(\d+)(?: \w+)*$/))) { p.min = Number(m[1] || 0); p.max = Number(m[2]); }
      else if (/^(jury|jury required|requires? (a )?jury)$/.test(part)) p.jury = 'required';
      else if (/^(no jury|bench|bench only|judge only)$/.test(part)) p.jury = 'none';
      else if ((m = part.match(/^convict(?:ion)?\s*(\d{1,3}|unanimous|majority)%?$/))) p.convict = { unanimous: 100, majority: 51 }[m[1]] || Number(m[1]);
      else if (/^(no bail|non-bailable|not bailable)$/.test(part)) p.nobail = true;
      else if (/^(no suspension|not suspendable|no suspended sentence)$/.test(part)) p.nosuspend = true;
      else if ((m = part.match(/^class\s+([a-z_ ]{1,16})$/))) p.cls = m[1];
      else if ((m = part.match(/^ticket(?:able)?\s*(\d{1,5})$/))) p.ticket = Number(m[1]);
    }
    return p;
  }
  /** Splits a pasted law into sections: each starts with CHAPTER: HEADING in capitals, and one without a "Penalty:" line is a rule. */
  function parse(source) {
    const sections = [];
    let cur = null;
    for (const raw of String(source || '').split(/\r?\n/)) {
      const l = raw.trim(), head = l.match(/^(?:§\s*)?(\d+(?:\.\d+){0,4})?\s*([A-Z][A-Z0-9 '&-]{1,63}?)\s*:\s*(\S.{0,127})$/);
      if (head && head[3] === head[3].toUpperCase() && !/^penalty/i.test(l)) {
        cur = { code: head[1] || '', title: head[2].trim(), heading: head[3].trim(), body: '', offence: false };
        sections.push(cur);
      } else if (cur && l) {
        const pen = l.match(/^penalt(?:y|ies)\s*:\s*(.*)$/i);
        if (!pen) cur.body += (cur.body ? '\n' : '') + l;
        else if (!/^none\.?$/i.test(pen[1].trim())) Object.assign(cur, { offence: true }, penalty(pen[1]));
      }
    }
    return sections.filter(s => s.body);
  }
  return { penalty, parse };
});
