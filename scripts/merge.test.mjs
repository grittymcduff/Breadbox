// Unit checks for the three-way merge
import { merge3, same } from '../public/js/merge.js';
let f = 0;
const ok = (c, m) => {
  console.log((c ? 'PASS ' : 'FAIL ') + m);
  if (!c) f++;
};
const base = {
  name: 'Margaret',
  meds: [{ id: 'm1', dose: '10 mg', left: 30 }],
  appts: [],
  activity: [{ ts: 1, text: 'a' }],
  alerts: { med: { push: true, text: false } },
};
const c = x => JSON.parse(JSON.stringify(x));

let mine = c(base),
  theirs = c(base);
mine.meds[0].dose = '20 mg';
theirs.appts.push({ id: 'a1', title: 'Dr. Patel' });
let r = merge3(base, mine, theirs);
ok(r.meds[0].dose === '20 mg' && r.appts.length === 1, 'Edit a med + someone adds an appointment: both kept');

mine = c(base);
theirs = c(base);
mine.meds.push({ id: 'm2', dose: '5 mg' });
theirs.meds.push({ id: 'm3', dose: '1 mg' });
r = merge3(base, mine, theirs);
ok(
  r.meds
    .map(m => m.id)
    .sort()
    .join() === 'm1,m2,m3',
  'Both add a med: all three kept',
);

mine = c(base);
theirs = c(base);
mine.activity.unshift({ ts: 5, text: 'mine' });
theirs.activity.unshift({ ts: 4, text: 'theirs' });
r = merge3(base, mine, theirs);
ok(
  r.activity.length === 3 && r.activity[r.activity.length - 1].text === 'a',
  'Both log activity: newest entries stay on top',
);

mine = c(base);
theirs = c(base);
mine.meds = [];
theirs.alerts.med.text = true;
r = merge3(base, mine, theirs);
ok(r.meds.length === 0 && r.alerts.med.text === true, 'I delete a med, they change an alert: both apply');

mine = c(base);
theirs = c(base);
mine.meds = [];
theirs.meds[0].left = 29;
r = merge3(base, mine, theirs);
ok(r.meds.length === 1 && r.meds[0].left === 29, 'I delete a med they just changed: theirs is kept, not lost');

mine = c(base);
theirs = c(base);
mine.meds[0].left = 29;
theirs.meds[0].left = 28;
r = merge3(base, mine, theirs);
ok(r.meds[0].left === 29, 'Same value changed on both sides: newest save wins');

mine = c(base);
theirs = c(base);
delete theirs.alerts;
r = merge3(base, mine, theirs);
ok(!('alerts' in r), 'A field they removed stays removed');

ok(same({ a: 1, b: { c: 2 } }, { b: { c: 2 }, a: 1 }), 'Key order does not count as a change');
console.log(f ? `${f} failed` : 'All merge checks passed');
process.exit(f ? 1 : 0);
