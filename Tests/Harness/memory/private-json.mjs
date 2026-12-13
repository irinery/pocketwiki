// Kernel producers may use valid Go JSON escaping, so byte equality with
// JSON.stringify is not a safe interoperability requirement.
export function parseUnique(text) {
  let at = 0;
  const whitespace = () => { while (/[\x20\t\n\r]/.test(text[at] ?? '\0')) at++; };
  function string() {
    const start = at++;
    while (at < text.length) {
      if (text[at] === '\\') { at += 2; continue; }
      if (text[at++] === '"') {
        const decoded = JSON.parse(text.slice(start, at));
        if (!decoded.isWellFormed()) throw new Error();
        return decoded;
      }
    }
    throw new Error();
  }
  function value(depth = 0) {
    if (depth > 64) throw new Error();
    whitespace();
    if (text[at] === '{') {
      at++; whitespace(); const seen = new Set();
      if (text[at] === '}') { at++; return; }
      for (;;) {
        whitespace();
        if (text[at] !== '"') throw new Error();
        const key = string();
        if (seen.has(key)) throw new Error();
        seen.add(key); whitespace();
        if (text[at++] !== ':') throw new Error();
        value(depth + 1); whitespace();
        if (text[at] === '}') { at++; return; }
        if (text[at++] !== ',') throw new Error();
      }
    }
    if (text[at] === '[') {
      at++; whitespace();
      if (text[at] === ']') { at++; return; }
      for (;;) {
        value(depth + 1); whitespace();
        if (text[at] === ']') { at++; return; }
        if (text[at++] !== ',') throw new Error();
      }
    }
    if (text[at] === '"') { string(); return; }
    const start = at;
    while (at < text.length && !/[\x20\t\n\r,\]}]/.test(text[at])) at++;
    if (at === start) throw new Error();
  }
  value(); whitespace();
  if (at !== text.length) throw new Error();
  return JSON.parse(text);
}
