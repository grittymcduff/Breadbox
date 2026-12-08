// Quick Spanish dictionary checks (no browser): js/es.js loads, its patterns are valid,
// and no English phrase is listed twice (the second one would silently win).
// The full check, every screen opened in Spanish, is scripts/i18n_test.py.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../public/js/es.js', import.meta.url), 'utf8');
let failures = 0;
const fail = m => {
  console.log('FAIL ' + m);
  failures++;
};

const ctx = { window: {} };
try {
  vm.runInNewContext(src, ctx);
} catch (e) {
  fail('js/es.js does not load: ' + e.message);
}
const d = ctx.window.ES_DICT;
if (d) {
  if (
    !d.patterns.every(
      p => Object.prototype.toString.call(p[0]) === '[object RegExp]' && ['string', 'function'].includes(typeof p[1]),
    )
  )
    fail('a pattern in js/es.js is not [regex, text or function]');
  const start = src.search(/exact\s*:\s*\{/);
  const exact = src.slice(src.indexOf('{', start), src.search(/patterns\s*:\s*\[/));
  // keys may be quoted ('Save', "Can't") or bare (Today) after formatting
  const keys = [
    ...exact.matchAll(/[{,]\s*(?:\/\/[^\n]*\n\s*)*([A-Za-z_$][\w$]*|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")\s*:/g),
  ].map(m => (/^['"]/.test(m[1]) ? m[1].slice(1, -1) : m[1]));
  if (keys.length !== Object.keys(d.exact).length + (keys.length - new Set(keys).size))
    fail(`js/es.js: found ${keys.length} phrases in the file but ${Object.keys(d.exact).length} in the dictionary`);
  const seen = new Set();
  for (const k of keys) {
    if (seen.has(k)) fail(`"${k}" is listed twice in js/es.js`);
    seen.add(k);
  }
  if (!failures) console.log(`PASS Spanish dictionary: ${keys.length} phrases, ${d.patterns.length} patterns`);
}
process.exit(failures ? 1 : 0);
