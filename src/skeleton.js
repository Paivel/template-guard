'use strict';
// Template skeleton of a project: taken from an unfilled reference note (made from the project template), it lists the
// parts every note of the project should keep — section headings, field labels (**yield**::), tables and button blocks —
// in template order. Used to protect these parts in the editor, to find and restore missing ones, and to add parts that
// are new in the template to the existing notes. No Obsidian here.

const CODE_RE = /^([A-Za-z]+)_(\d+)(?![\d])/;

/** "Exp_12 Suzuki" -> { project: "Exp", code: "Exp_12" } or null */
function codeOf(basename) {
  const m = String(basename || '').match(CODE_RE);
  return m ? { project: m[1], code: `${m[1]}_${m[2]}` } : null;
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const FIELD_RE = /^(\s*)(\*\*|__)?([A-Za-z0-9_][A-Za-z0-9_ -]*?)(\*\*|__)?::/;
const HEADING_RE = /^(#{1,6})\s+(.*?)\s*$/;
const SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const ID_FIELD_RE = /^id\d*$/i; // the note number set by the template (id:: / id1:: 0012): protected with its value
const HTML_RE = /^\s*<\/?[a-zA-Z][^>]*>.*$/; // an HTML line of the template, e.g. the page break for PDF
const FENCE_RE = /^\s*(```+|~~~+)\s*([\w-]*)/;

/** Lines of the body (after the front matter) with their start offsets */
function linesOf(text) {
  const lines = []; let pos = 0;
  for (const line of String(text).split('\n')) { lines.push({ text: line, from: pos, to: pos + line.length }); pos += line.length + 1; }
  let start = 0;
  if (lines.length && lines[0].text.trim() === '---') {
    const end = lines.findIndex((l, i) => i > 0 && l.text.trim() === '---');
    if (end > 0) start = end + 1;
  }
  return { lines, start };
}

// split at every "|" that is not escaped as "\|" (written without a regex lookbehind, which iOS before 16.4 lacks)
const splitCells = (t) => {
  const out = [];
  let cur = '';
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '|' && t[i - 1] !== '\\') { out.push(cur); cur = ''; } else cur += t[i];
  }
  out.push(cur);
  return out;
};
const cells = (row) => {
  const t = row.trim().replace(/^\|/, '').replace(/\|$/, '');
  return splitCells(t).map((c) => c.trim());
};
/** Key of a table: the first word of its first header cell ("TLC eluent EtOAc/Hex= : " -> "TLC") */
const tableWord = (header) => ((cells(header)[0] || '').match(/^[^\s|:=]+/) || [''])[0];

/**
 * Elements of a note in order: { kind: heading|field|table|block, key, lines: [template text], ... }.
 * `code` (e.g. Exp_1) is replaced by {{code}} so the skeleton fits every note of the project.
 */
function parseSkeleton(text, code) {
  const { lines, start } = linesOf(text);
  const generic = (s) => (code ? s.split(code).join('{{code}}') : s);
  const out = []; const seen = new Set();
  const push = (el) => { if (seen.has(el.key)) return; seen.add(el.key); out.push(el); };
  for (let i = start; i < lines.length; i++) {
    const line = lines[i].text;
    const fence = line.match(FENCE_RE);
    if (fence) {
      let j = i + 1;
      while (j < lines.length && !lines[j].text.trim().startsWith(fence[1])) j++;
      const block = lines.slice(i, j + 1).map((l) => l.text);
      if (/^meta-bind/.test(fence[2])) {
        const label = (block.find((l) => /^\s*label:/.test(l)) || block[0]).trim();
        push({ kind: 'block', key: `b:${fence[2]}:${label}`, lines: block.map(generic) });
      }
      i = j; continue;
    }
    const h = line.match(HEADING_RE);
    if (h) { push({ kind: 'heading', key: `h:${h[1].length}:${generic(h[2]).toLowerCase()}`, level: h[1].length, text: generic(h[2]), lines: [generic(line).trimEnd()] }); continue; }
    if (line.trim().startsWith('|') && i + 1 < lines.length && SEP_RE.test(lines[i + 1].text)) {
      let j = i + 2;
      while (j < lines.length && lines[j].text.trim().startsWith('|')) j++;
      const word = tableWord(line);
      if (word) push({ kind: 'table', key: `t:${word.toLowerCase()}`, word, lines: lines.slice(i, j).map((l) => generic(l.text)) });
      i = j - 1; continue;
    }
    if (HTML_RE.test(line)) { push({ kind: 'html', key: `x:${generic(line.trim())}`, lines: [generic(line.trim())] }); continue; }
    const f = line.match(FIELD_RE);
    if (f && f[3].trim()) push({ kind: 'field', key: `f:${f[3].trim().toLowerCase()}`, name: f[3].trim(), lines: [generic(line).trimEnd()] });
  }
  return out;
}

/** Where each skeleton element is in a note: key -> { first, last } line indexes */
function locate(text, skeleton, code) {
  const { lines, start } = linesOf(text);
  const found = new Map();
  const want = new Map(skeleton.map((e) => [e.key, e]));
  for (let i = start; i < lines.length; i++) {
    const line = lines[i].text;
    const fence = line.match(FENCE_RE);
    if (fence) {
      let j = i + 1;
      while (j < lines.length && !lines[j].text.trim().startsWith(fence[1])) j++;
      if (/^meta-bind/.test(fence[2])) {
        const block = lines.slice(i, j + 1).map((l) => l.text);
        const label = (block.find((l) => /^\s*label:/.test(l)) || block[0]).trim();
        const key = `b:${fence[2]}:${label}`;
        if (want.has(key) && !found.has(key)) found.set(key, { first: i, last: Math.min(j, lines.length - 1) });
      }
      i = j; continue;
    }
    const h = line.match(HEADING_RE);
    if (h) {
      for (const e of skeleton) {
        if (e.kind !== 'heading' || e.level !== h[1].length || found.has(e.key)) continue;
        const ref = e.text.split('{{code}}').join(code || '{{code}}');
        if (h[2] === ref || h[2].startsWith(`${ref} `) || (ref.endsWith(code || '\u0000') && h[2].startsWith(ref))) {
          // a heading with the note code ("# Exp_12 Suzuki"): only "# Exp_12" is fixed; other headings: the whole line
          const coded = e.text.includes('{{code}}');
          found.set(e.key, { first: i, last: i, prefix: coded ? line.indexOf(h[2]) + ref.length : line.trimEnd().length, coded }); break;
        }
      }
      continue;
    }
    if (line.trim().startsWith('|') && i + 1 < lines.length && SEP_RE.test(lines[i + 1].text)) {
      let j = i + 2;
      while (j < lines.length && lines[j].text.trim().startsWith('|')) j++;
      const key = `t:${tableWord(line).toLowerCase()}`;
      if (want.has(key) && !found.has(key)) found.set(key, { first: i, last: j - 1 });
      i = j - 1; continue;
    }
    if (HTML_RE.test(line)) {
      const key = `x:${line.trim().split(code || '\u0000').join('{{code}}')}`;
      if (want.has(key) && !found.has(key)) found.set(key, { first: i, last: i });
      continue;
    }
    const f = line.match(FIELD_RE);
    if (f && f[3].trim()) {
      const key = `f:${f[3].trim().toLowerCase()}`;
      if (want.has(key) && !found.has(key)) found.set(key, { first: i, last: i, label: line.indexOf('::') + 2 });
    }
  }
  return { found, lines, start };
}

/** Skeleton elements missing from the note */
function missing(text, skeleton, code) {
  const { found } = locate(text, skeleton, code);
  return skeleton.filter((e) => !found.has(e.key));
}

/**
 * Character ranges the editor must not change: headings, field labels, table pipes, separator lines and the first word of table headers ("| TLC "),
 * button blocks. [{ from, to }]
 */
function protectedRanges(text, skeleton, code) {
  const { found, lines } = locate(text, skeleton, code);
  const byKey = new Map(skeleton.map((e) => [e.key, e]));
  const out = [];
  // end: 'closed' - nothing may be typed right after the range; 'space' - only after a space (title after the code)
  let table = null; // table ranges carry the table key: a change there is judged by the table's shape (tablesKept)
  const add = (from, to, end) => out.push({ from, to, end, table, lineStart: from === 0 || text[from - 1] === '\n' });
  for (const [key, at] of found) {
    const e = byKey.get(key);
    const L = lines[at.first];
    if (e.kind === 'heading') add(L.from, L.from + at.prefix, at.coded ? 'space' : 'closed');
    else if (e.kind === 'field' && ID_FIELD_RE.test(e.name)) add(L.from, L.to, 'closed'); // id:: 0012 — label and value
    else if (e.kind === 'field') add(L.from, L.from + at.label);
    else if (e.kind === 'block' || e.kind === 'html') add(L.from, lines[at.last].to, 'closed');
    else if (e.kind === 'table') {
      table = key;
      // pipes and the separator line; in the header also the first word ("| TLC "), by which plugins find the table
      const h = lines[at.first]; const m = h.text.match(/^\s*\|\s*/); const w = tableWord(h.text);
      if (m && w && h.text.startsWith(w, m[0].length)) {
        let to = m[0].length + w.length;
        if (h.text[to] === ' ') to++;
        add(h.from, h.from + to, h.text[to - 1] === ' ' ? undefined : 'space');
      }
      for (let i = at.first; i <= at.last; i++) {
        const l = lines[i];
        if (i === at.first + 1) { add(l.from, l.to, 'closed'); continue; }
        for (let k = 0; k < l.text.length; k++) if (l.text[k] === '|' && l.text[k - 1] !== '\\') add(l.from + k, l.from + k + 1);
      }
      table = null;
    }
  }
  return out.sort((a, b) => a.from - b.from);
}

/**
 * Labels of all Dataview fields of a note (setting "Protect all Dataview fields"): "key::" at a line start (also
 * "**key**::", "- key::") and inline "[key:: …]" / "(key:: …)" up to "::". Frontmatter and code blocks are skipped.
 */
const LINE_FIELD_RE = /^(\s*(?:[-*+]\s+)?)(\*\*|__)?[\p{L}\p{N}_][\p{L}\p{N}_ -]*?(\*\*|__)?::/u;
const INLINE_FIELD_RE = /[[(][\p{L}\p{N}_][\p{L}\p{N}_ -]*?::/gu;
function fieldRanges(text) {
  const { lines, start } = linesOf(text);
  const out = [];
  let fence = null;
  for (let i = start; i < lines.length; i++) {
    const l = lines[i];
    const f = l.text.match(FENCE_RE);
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null; continue; }
    if (f) { fence = f[1]; continue; }
    const m = l.text.match(LINE_FIELD_RE);
    if (m) { const from = l.from + m[1].length; out.push({ from, to: l.from + m[0].length, lineStart: m[1].length === 0 }); }
    for (const x of l.text.matchAll(INLINE_FIELD_RE)) {
      const from = l.from + x.index;
      if (!m || from >= l.from + m[0].length) out.push({ from, to: from + x[0].length, lineStart: x.index === 0 });
    }
  }
  return out;
}

/**
 * A change { from, to, insert } is refused when it removes or replaces protected text, inserts inside a protected
 * range, puts text in front of a protected line start (a new line is fine), or extends a closed range
 * ("#### NMR" + "x"; after "# Exp_12" only a space may follow), or deletes a line break so that text gets glued to
 * a protected line. change.before / change.after: the document characters just before `from` and at `to`.
 * Typing after "::" stays possible.
 */
function changeAllowed(ranges, change, tables = null) {
  for (const r of ranges) {
    if (hitsRange(r, change)) {
      if (tables && r.table) { tables.add(r.table); continue; } // decided later by the table's shape
      return false;
    }
  }
  return true;
}

function hitsRange(r, change) {
  const ins = change.insert || '';
  if (change.to > change.from) {
    if (change.from < r.to && change.to > r.from) return true;
    // deleting a line break must not glue other text to a protected line ("#### NMR" + "NMR id::")
    const before = change.before === undefined ? '\n' : change.before; const after = change.after === undefined ? '\n' : change.after;
    if (change.to === r.from && r.lineStart && before !== '' && before !== '\n') return true;
    if (change.from === r.to && r.end === 'closed' && after !== '' && after !== '\n') return true;
    if (change.from === r.to && r.end === 'space' && after !== '' && !/\s/.test(after)) return true;
    return false;
  }
  const p = change.from;
  if (p > r.from && p < r.to) return true;
  if (p === r.from && r.lineStart && ins && !ins.endsWith('\n')) return true;
  if (p === r.to && ins && !ins.startsWith('\n')) {
    if (r.end === 'closed') return true;
    if (r.end === 'space' && !/^\s/.test(ins)) return true;
  }
  return false;
}

/**
 * Shape of the guarded tables of a note: key -> { word, cols, rows, ok } (ok: separator line valid and every row has
 * as many cells as the header).
 */
function tableShapes(text, skeleton, code) {
  const { found, lines } = locate(text, skeleton, code);
  const out = new Map();
  for (const e of skeleton) {
    if (e.kind !== 'table') continue;
    const a = found.get(e.key); if (!a) continue;
    const head = lines[a.first].text; const cols = cells(head).length;
    let ok = SEP_RE.test(lines[a.first + 1].text) && cells(lines[a.first + 1].text).length === cols;
    for (let i = a.first + 2; i <= a.last; i++) if (cells(lines[i].text).length !== cols) ok = false;
    out.set(e.key, { word: tableWord(head), cols, rows: a.last - a.first + 1, ok });
  }
  return out;
}

/**
 * Tables after an edit keep their structure: still found (same first word of the header, at a line start), same number
 * of columns, a valid separator, no row lost. Cell text and column widths may change (Obsidian's table editor rewrites
 * the whole table with new padding when a cell is typed in).
 */
function tablesKept(before, after, skeleton, code, keys = null) {
  const a = tableShapes(before, skeleton, code); const b = tableShapes(after, skeleton, code);
  for (const [key, x] of a) {
    if (keys && !keys.has(key)) continue;
    const y = b.get(key);
    if (!y || y.cols !== x.cols || y.rows < x.rows || (x.ok && !y.ok)) return false;
  }
  return true;
}

/** The part of a change that really differs: common start and end of the replaced and the inserted text removed */
function trimChange(replaced, change) {
  const ins = change.insert || '';
  let p = 0; const max = Math.min(replaced.length, ins.length);
  while (p < max && replaced[p] === ins[p]) p++;
  let q = 0;
  while (q < max - p && replaced[replaced.length - 1 - q] === ins[ins.length - 1 - q]) q++;
  return { ...change, from: change.from + p, to: change.to - q, insert: ins.slice(p, ins.length - q) };
}

/**
 * Adds the missing skeleton elements (all, or only `keys`) to a note: each after the nearest earlier element that the
 * note has, so they land in the right section; also pads table rows that lost cells. Returns { text, added: [keys] }.
 */
function restore(text, skeleton, code, keys = null) {
  let { found, lines, start } = locate(text, skeleton, code);
  const out = lines.map((l) => l.text);
  const fill = (s) => s.split('{{code}}').join(code || '');
  const added = [];
  // inserts shift line numbers: work on the array and re-locate after each insert
  for (let idx = 0; idx < skeleton.length; idx++) {
    const e = skeleton[idx];
    if (found.has(e.key) || (keys && !keys.includes(e.key))) continue;
    let anchor = -1;
    for (let k = idx - 1; k >= 0; k--) { const a = found.get(skeleton[k].key); if (a) { anchor = a.last; break; } }
    let at = anchor >= 0 ? anchor + 1 : start;
    // an HTML line that is last in the template (the page break) goes to the end of the note
    if (e.kind === 'html' && !skeleton.slice(idx + 1).some((x) => found.has(x.key))) { at = out.length; while (at > 0 && out[at - 1].trim() === '') at--; }
    // a section heading goes after the end of the previous section's content
    if (e.kind === 'heading' && anchor >= 0) {
      while (at < out.length && !HEADING_RE.test(out[at])) at++;
    }
    let block = e.lines.map(fill);
    if (e.kind === 'field') block = [block[0].replace(/::.*$/, '::') + block[0].replace(/^.*?::/, '')];
    if (e.kind === 'field' && ID_FIELD_RE.test(e.name)) { const n = (code || '').match(/_(\d+)$/); if (n) block = [block[0].replace(/::.*$/, `:: 00${n[1]}`)]; }
    if (e.kind === 'table' || e.kind === 'block' || e.kind === 'heading' || e.kind === 'html') {
      if (at > 0 && out[at - 1].trim() !== '') block = ['', ...block];
      if (at < out.length && out[at].trim() !== '') block = [...block, ''];
    }
    out.splice(at, 0, ...block);
    added.push(e.key);
    ({ found, start } = locate(out.join('\n'), skeleton, code));
  }
  // tables: rows with fewer cells than the header get empty cells
  const fixed = [];
  for (const e of skeleton.filter((x) => x.kind === 'table')) {
    const a = found.get(e.key); if (!a) continue;
    const n = cells(out[a.first]).length;
    for (let i = a.first + 2; i <= a.last; i++) {
      const c = cells(out[i]);
      if (c.length < n) { out[i] = `| ${[...c, ...Array(n - c.length).fill('')].join(' | ')} |`; fixed.push(i); }
    }
  }
  return { text: out.join('\n'), added, fixedRows: fixed.length };
}

/** Table rows with a different number of cells than the header: [{ key, line, cells, header }] */
function brokenRows(text, skeleton, code) {
  const { found, lines } = locate(text, skeleton, code);
  const out = [];
  for (const e of skeleton.filter((x) => x.kind === 'table')) {
    const a = found.get(e.key); if (!a) continue;
    const n = cells(lines[a.first].text).length;
    for (let i = a.first + 2; i <= a.last; i++) { const c = cells(lines[i].text).length; if (c !== n) out.push({ key: e.key, line: i, cells: c, header: n }); }
  }
  return out;
}

/** Elements of `next` that `prev` does not have (new in the template) */
function newElements(prev, next) {
  const old = new Set((prev || []).map((e) => e.key));
  return next.filter((e) => !old.has(e.key));
}

/** Elements of `prev` that `next` no longer has */
function removedElements(prev, next) {
  const now = new Set((next || []).map((e) => e.key));
  return (prev || []).filter((e) => !now.has(e.key));
}

/** Short name of an element for messages */
function describe(e) {
  if (e.kind === 'field') return `${e.name}::`;
  if (e.kind === 'heading') return `${'#'.repeat(e.level)} ${e.text.split('{{code}}').join('…')}`;
  if (e.kind === 'table') return `${e.word} table`;
  if (e.kind === 'html') return /page-break/.test(e.key) ? 'page break' : e.lines[0];
  return `button ${e.key.replace(/^b:[^:]+:\s*label:\s*/, '')}`;
}

/**
 * Skeleton of a project template file (Templates/Exp_.md): Templater code removed, "Exp_<% id %>" read as the note's
 * code, so it compares with notes like a reference note does.
 */
function templateSkeleton(templateText, project) {
  const placeholder = `${project}_987654321`;
  const text = String(templateText)
    .replace(new RegExp(`${escapeRe(project)}_<%[^%]*%>`, 'g'), placeholder)
    .replace(/<%[*_-]?[\s\S]*?[-_]?%>/g, '');
  return parseSkeleton(text, placeholder);
}

/** `base` plus the elements of `extra` it lacks, each placed after its predecessor in `extra` (template order) */
function mergeSkeleton(base, extra) {
  const out = [...(base || [])];
  const keys = new Set(out.map((e) => e.key));
  (extra || []).forEach((e, i) => {
    if (keys.has(e.key)) return;
    let pos = out.length;
    for (let k = i - 1; k >= 0; k--) { const j = out.findIndex((x) => x.key === extra[k].key); if (j >= 0) { pos = j + 1; break; } }
    out.splice(pos, 0, e); keys.add(e.key);
  });
  return out;
}

module.exports = { templateSkeleton, mergeSkeleton, codeOf, parseSkeleton, locate, missing, protectedRanges, changeAllowed, restore, brokenRows, fieldRanges, tableShapes, tablesKept, trimChange, newElements, removedElements, describe };
