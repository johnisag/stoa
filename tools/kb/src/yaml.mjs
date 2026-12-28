// yaml.mjs — bounded YAML-subset parser (mkb blueprint §3.1). Fail-closed:
// any construct outside the subset is a YamlError (exit-2 class), never a guess.
//
// Supported: 2-space block mappings; block sequences of mappings/scalars;
// flow sequences of plain/quoted scalars; single/double-quoted scalars;
// plain scalars (kept as strings); full-line and trailing # comments.
// Rejected: anchors/aliases, tags, multi-doc streams, block scalars (| > |- >+ …),
// flow mappings, nested sequences, empty flow items, tab indentation, a ': ' inside an
// unquoted value (YAML reads it as a mapping), and the key __proto__.

export class YamlError extends Error {
  constructor(message, file, line) {
    super(`${file ?? '<yaml>'}:${line}: ${message}`);
    this.name = 'YamlError';
    this.file = file;
    this.line = line;
  }
}

const REJECT_PATTERNS = [
  [/(^|\s)&\w/, 'anchors are not supported'],
  [/(^|\s)\*\w/, 'aliases are not supported'],
  [/(^|\s)!!?\w/, 'tags are not supported'],
];

function stripComment(raw) {
  // Remove a trailing comment, respecting quoted regions. A quote only OPENS a
  // region at a value-start position (line start, or after ':', ',', '[', '-')
  // — an apostrophe inside a plain scalar ("it's") is content, not a quote.
  let i = 0;
  let prev = ''; // last non-space char seen outside quoted regions
  while (i < raw.length) {
    const c = raw[i];
    if (c === '#' && (i === 0 || /\s/.test(raw[i - 1]))) return raw.slice(0, i);
    const atValueStart = prev === '' || prev === ':' || prev === ',' || prev === '[' || prev === '-';
    if ((c === "'" || c === '"') && atValueStart) {
      const quote = c;
      i++;
      while (i < raw.length) {
        if (quote === '"' && raw[i] === '\\') { i += 2; continue; }
        if (raw[i] === quote) {
          if (quote === "'" && raw[i + 1] === "'") { i += 2; continue; }
          break;
        }
        i++;
      }
      if (i >= raw.length) return raw; // unterminated — parseScalar reports it
      prev = quote;
      i++;
      continue;
    }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return raw;
}

function parseScalar(text, file, line) {
  const t = text.trim();
  if (t.startsWith("'")) {
    // Left-to-right scan: '' is an escaped quote; the terminator must be the
    // final character. An odd trailing quote ("'a''") is unterminated, not "a'".
    let out = '';
    let i = 1;
    let closed = false;
    while (i < t.length) {
      if (t[i] === "'") {
        if (t[i + 1] === "'") { out += "'"; i += 2; continue; }
        closed = true;
        i++;
        break;
      }
      out += t[i];
      i++;
    }
    if (!closed || i !== t.length) throw new YamlError('unterminated single-quoted scalar', file, line);
    return out;
  }
  if (t.startsWith('"')) {
    // Left-to-right scan consuming escapes as encountered (a global-replace
    // pipeline mis-parses "a\\n" as backslash-eats-itself-then-newline).
    // Fail-closed: unknown escapes are errors, never passed through.
    let out = '';
    let i = 1;
    let closed = false;
    while (i < t.length) {
      const c = t[i];
      if (c === '\\') {
        const e = t[i + 1];
        if (e === '"') out += '"';
        else if (e === '\\') out += '\\';
        else if (e === 'n') out += '\n';
        else if (e === 't') out += '\t';
        else throw new YamlError(`unsupported escape \\${e ?? '<end>'} in double-quoted scalar`, file, line);
        i += 2;
        continue;
      }
      if (c === '"') {
        closed = true;
        i++;
        break;
      }
      out += c;
      i++;
    }
    if (!closed || i !== t.length) throw new YamlError('unterminated double-quoted scalar', file, line);
    return out;
  }
  if (/^[|>]/.test(t)) throw new YamlError('block scalars (| >) are not supported — write the value on one line, quoted', file, line);
  if (t.startsWith('{')) throw new YamlError('flow mappings are not supported', file, line);
  for (const [re, msg] of REJECT_PATTERNS) {
    if (re.test(t)) throw new YamlError(msg, file, line);
  }
  if (/:(\s|$)/.test(t)) throw new YamlError(`': ' inside an unquoted value is read as a mapping by YAML — quote the value: '${t.replace(/'/g, "''")}'`, file, line);
  if (t === 'null' || t === '~' || t === '') return null;
  if (t === 'true') return true;
  if (t === 'false') return false;
  return t; // numbers stay strings — consumers coerce deliberately
}

function parseFlowSeq(text, file, line) {
  const inner = text.trim().slice(1, -1);
  if (inner.trim() === '') return [];
  const items = [];
  let cur = '';
  let inS = false;
  let inD = false;
  for (const c of inner) {
    if (c === "'" && !inD) { inS = !inS; cur += c; }
    else if (c === '"' && !inS) { inD = !inD; cur += c; }
    else if (c === ',' && !inS && !inD) { items.push(cur); cur = ''; }
    else if ((c === '[' || c === '{') && !inS && !inD) throw new YamlError('nested flow collections are not supported', file, line);
    else cur += c;
  }
  items.push(cur);
  if (items.some((s) => s.trim() === '')) throw new YamlError('empty item in a flow sequence (a stray comma?)', file, line);
  return items.map((s) => parseScalar(s, file, line));
}

function parseValue(text, file, line) {
  const t = text.trim();
  if (t.startsWith('[')) {
    if (!t.endsWith(']')) throw new YamlError('unterminated flow sequence', file, line);
    return parseFlowSeq(t, file, line);
  }
  return parseScalar(t, file, line);
}

const KEY_RE = /^([A-Za-z0-9_.-]+):(\s+(.*))?$/;

/** KEY_RE's match, refusing __proto__ (assigning it would swap the object's prototype, not add a key). */
function matchKey(text, file, line) {
  const m = KEY_RE.exec(text);
  if (m && m[1] === '__proto__') throw new YamlError("the key '__proto__' is not allowed", file, line);
  return m;
}

/**
 * Parse the bounded YAML subset. Returns plain objects/arrays/strings.
 * @param {string} src
 * @param {string} [file] label for error messages
 * @param {number} [lineOffset] lines before `src` in that file (frontmatter starts on line 2)
 */
export function parseYaml(src, file, lineOffset = 0) {
  const rawLines = src.split(/\r?\n/);
  // Pre-scan: token-level rejections that must fire regardless of nesting.
  const lines = [];
  for (let i = 0; i < rawLines.length; i++) {
    const n = i + 1 + lineOffset;
    const raw = rawLines[i];
    if (/^ *\t/.test(raw)) throw new YamlError('tab indentation is not supported', file, n);
    if (raw.trim() === '---' && i !== 0) throw new YamlError('multi-document streams are not supported', file, n);
    const noComment = stripComment(raw);
    if (noComment.trim() === '') continue;
    const indent = noComment.match(/^ */)[0].length;
    lines.push({ n, indent, text: noComment.trim(), rawIndent: noComment });
  }

  let pos = 0;

  function parseBlock(minIndent) {
    // Decide: mapping or sequence at this indent level.
    if (pos >= lines.length) return {};
    const first = lines[pos];
    if (first.text.startsWith('- ') || first.text === '-') return parseSequence(first.indent);
    return parseMapping(first.indent, minIndent);
  }

  function parseMapping(indent) {
    const obj = {};
    while (pos < lines.length) {
      const line = lines[pos];
      if (line.indent < indent) break;
      if (line.indent > indent) throw new YamlError(`unexpected indent (expected ${indent})`, file, line.n);
      if (line.text.startsWith('- ')) break;
      const m = matchKey(line.text, file, line.n);
      if (!m) throw new YamlError(`cannot parse mapping line: ${line.text}`, file, line.n);
      const key = m[1];
      if (Object.hasOwn(obj, key)) throw new YamlError(`duplicate key: ${key}`, file, line.n);
      const valueText = m[3];
      pos++;
      if (valueText !== undefined && valueText !== '') {
        obj[key] = parseValue(valueText, file, line.n);
      } else {
        // Nested block (mapping or sequence) or null.
        if (pos < lines.length && lines[pos].indent > indent) {
          obj[key] = parseBlock(indent + 1);
        } else {
          obj[key] = null;
        }
      }
    }
    return obj;
  }

  function parseSequence(indent) {
    const arr = [];
    while (pos < lines.length) {
      const line = lines[pos];
      if (line.indent !== indent || !(line.text === '-' || line.text.startsWith('- '))) break;
      const rest = line.text === '-' ? '' : line.text.slice(2);
      if (rest === '-' || rest.startsWith('- ')) throw new YamlError('nested sequences on one line (- - a) are not supported', file, line.n);
      if (rest === '') {
        pos++;
        arr.push(pos < lines.length && lines[pos].indent > indent ? parseBlock(indent + 1) : null);
        continue;
      }
      const m = matchKey(rest, file, line.n);
      if (m) {
        // Inline first key of a mapping item: "- key: value". Subsequent keys
        // are indented past the dash (indent + 2).
        const item = {};
        const key = m[1];
        const valueText = m[3];
        pos++;
        if (valueText !== undefined && valueText !== '') {
          item[key] = parseValue(valueText, file, line.n);
        } else if (pos < lines.length && lines[pos].indent > indent + 2) {
          item[key] = parseBlock(indent + 2 + 1);
        } else {
          item[key] = null;
        }
        while (pos < lines.length && lines[pos].indent === indent + 2 && !lines[pos].text.startsWith('- ')) {
          const cont = lines[pos];
          const cm = matchKey(cont.text, file, cont.n);
          if (!cm) throw new YamlError(`cannot parse mapping line: ${cont.text}`, file, cont.n);
          if (Object.hasOwn(item, cm[1])) throw new YamlError(`duplicate key: ${cm[1]}`, file, cont.n);
          pos++;
          if (cm[3] !== undefined && cm[3] !== '') {
            item[cm[1]] = parseValue(cm[3], file, cont.n);
          } else if (pos < lines.length && lines[pos].indent > indent + 2) {
            item[cm[1]] = parseBlock(indent + 3);
          } else {
            item[cm[1]] = null;
          }
        }
        arr.push(item);
      } else {
        pos++;
        arr.push(parseValue(rest, file, line.n));
      }
    }
    return arr;
  }

  const result = parseBlock(0);
  if (pos < lines.length) {
    throw new YamlError(`trailing content: ${lines[pos].text}`, file, lines[pos].n);
  }
  return result;
}
