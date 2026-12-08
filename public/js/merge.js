// Three-way merge for care data: combines my changes and someone else's,
// both made from the same starting point (base).
//
// - Objects merge key by key, so editing a med's dose and someone else
//   adding an appointment both survive.
// - Lists of items with an id (meds, appointments, events, messages) merge
//   item by item; new items from both sides are kept, in order.
// - Activity entries (no id) are matched by their time and text.
// - When both sides changed the very same value, the newest save (mine) wins.

export const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

// Order-insensitive equality for plain JSON data
export function same(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  const ka = Object.keys(a).filter(k => a[k] !== undefined),
    kb = Object.keys(b).filter(k => b[k] !== undefined);
  return ka.length === kb.length && ka.every(k => same(a[k], b[k]));
}

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const keyOf = x =>
  isObj(x) ? (x.id != null ? 'id:' + x.id : x.ts != null ? 'ts:' + x.ts + ':' + (x.text ?? '') : null) : null;
const keyed = arr => arr.length > 0 && arr.every(x => keyOf(x) !== null) && new Set(arr.map(keyOf)).size === arr.length;

export function merge3(base, mine, theirs) {
  if (same(mine, base)) return clone(theirs);
  if (same(theirs, base) || same(mine, theirs)) return clone(mine);

  if (isObj(mine) && isObj(theirs)) {
    const b = isObj(base) ? base : {},
      out = {};
    for (const k of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
      const inM = k in mine,
        inT = k in theirs,
        inB = k in b;
      if (inM && inT) out[k] = merge3(b[k], mine[k], theirs[k]);
      else if (inM) {
        if (!(inB && same(mine[k], b[k]))) out[k] = clone(mine[k]);
      } // they deleted it, unless I changed it
      else if (!(inB && same(theirs[k], b[k]))) out[k] = clone(theirs[k]); // I deleted it, unless they changed it
    }
    return out;
  }

  if (
    Array.isArray(mine) &&
    Array.isArray(theirs) &&
    (keyed(mine) || mine.length === 0) &&
    (keyed(theirs) || theirs.length === 0)
  ) {
    const b = Array.isArray(base) && keyed(base) ? base : [];
    if (keyed(mine) || keyed(theirs)) return mergeList(b, mine, theirs);
  }
  return clone(mine); // same value changed on both sides: keep mine
}

function mergeList(base, mine, theirs) {
  const B = new Map(base.map(x => [keyOf(x), x])),
    M = new Map(mine.map(x => [keyOf(x), x])),
    T = new Map(theirs.map(x => [keyOf(x), x]));
  const out = [];
  for (const t of theirs) {
    const k = keyOf(t);
    if (M.has(k)) out.push(merge3(B.get(k), M.get(k), t));
    else if (!B.has(k) || !same(t, B.get(k))) out.push(clone(t)); // I deleted it: drop, unless they changed it
  }
  // items only I have: new ones, or ones they deleted that I changed
  mine.forEach((m, i) => {
    const k = keyOf(m);
    if (T.has(k)) return;
    if (B.has(k) && same(m, B.get(k))) return; // they deleted it and I didn't touch it
    // place it before the next item that follows it in my list
    let at = out.length;
    for (let j = i + 1; j < mine.length; j++) {
      const idx = out.findIndex(o => keyOf(o) === keyOf(mine[j]));
      if (idx >= 0) {
        at = idx;
        break;
      }
    }
    out.splice(at, 0, clone(m));
  });
  return out;
}
