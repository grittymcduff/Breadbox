// Quick checks that need no server: run with `npm run check`.
// 1. The screen scripts in public/js/ui share one global scope, so a name declared twice,
//    or a function quietly replaced by a later file, would make behavior depend on load order.
// 2. Every English string the app can show has a Spanish translation (see scripts/i18n-check.mjs).
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

let failures = 0;
const fail = m => {
  console.log('FAIL ' + m);
  failures++;
};

const dir = new URL('../public/js/ui/', import.meta.url);
const files = readdirSync(dir).filter(f => f.endsWith('.js'));
const seen = new Map();
for (const f of files) {
  const src = readFileSync(new URL(f, dir), 'utf8');
  // top-level declarations only (no leading indentation)
  for (const m of src.matchAll(
    /^(?:async\s+)?(?:function\s*\*?\s*([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*))/gm,
  )) {
    const name = m[1] || m[2];
    if (seen.has(name)) fail(`"${name}" is declared in both ${seen.get(name)} and ${f}`);
    else seen.set(name, f);
  }
  // a top-level function replaced later: name=function / name=(...)=> at line start
  for (const m of src.matchAll(/^([A-Za-z_$][\w$]*)\s*=\s*(?:function|\(|async)/gm)) {
    if (seen.has(m[1])) fail(`${f} replaces "${m[1]}" from ${seen.get(m[1])}; change the original instead`);
  }
}
if (!failures) console.log(`PASS ${files.length} screen scripts declare each name once`);

// 3. Type sizes and corners come from the tokens at the top of app.css, so a new look is one edit.
{
  const before = failures;
  const css = readFileSync(new URL('../public/css/app.css', import.meta.url), 'utf8');
  const body = css.slice(css.indexOf('--font-body:'));
  const sources = [['app.css', body], ...files.map(f => [f, readFileSync(new URL(f, dir), 'utf8')])];
  for (const [name, src] of sources) {
    for (const m of src.matchAll(/(?:font-size:|font:[^;}"]*?\s)(\d+)px|border-radius:([3-9]|\d\d+)px/g))
      fail(`${name}: "${m[0]}" should use a token (var(--fs-…) or var(--r-…))`);
  }
  if (failures === before) console.log('PASS type sizes and corners use the design tokens');
}

try {
  execFileSync('node', [new URL('./i18n-check.mjs', import.meta.url).pathname], { stdio: 'inherit' });
} catch {
  failures++;
}

process.exit(failures ? 1 : 0);
