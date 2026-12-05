// End-to-end check against a running local server (npm run dev).
// Two people: Sarah creates a circle for Margaret, invites James, both edit.
import { createApi } from '../public/js/api.js';
import { recoveryCode, keyFromRecoveryCode, decryptJSON, parseInviteLink, encryptBytes, decryptBytes } from '../public/js/vault.js';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
let failures = 0;
const ok = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) failures++; };

async function signIn(name) {
  const r = await fetch(BASE + '/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
  const { token } = await r.json();
  return createApi({ base: BASE, headers: { authorization: 'Bearer ' + token } });
}
const expectError = async (p, status) => { try { await p; return false; } catch (e) { return e.status === status; } };

const sarah = await signIn('Sarah'), james = await signIn('James'), linda = await signIn('Linda');
ok((await sarah.me()).user.displayName === 'Sarah', 'Sarah signs in');

// Nobody can store health information before agreeing to it
const fresh = await signIn('Fresh ' + Date.now());
const meFresh = await fresh.me();
ok(meFresh.consent.health === null && !!meFresh.consent.version, 'New account starts without health-data consent');
ok(await expectError(fresh.createCircle({ name: 'X', log: {} }), 403), 'Creating a circle without consent is refused');
ok(await expectError(fresh.raw('PATCH', '/me', { consent: 'health:1999-01-01' }), 400), 'Outdated consent wording is rejected');
const agree = async a => { const v = (await a.me()).consent.version; await a.raw('PATCH', '/me', { consent: 'health:' + v }); };
await agree(fresh);
ok((await fresh.me()).consent.health?.current === true, 'Consent is recorded with its wording version and time');
await fresh.raw('DELETE', '/me');
for (const a of [sarah, james, linda]) await agree(a);

const circle = await sarah.createCircle({ name: 'Margaret', meds: [{ name: 'Lisinopril', times: ['08:00'] }], log: {} });
ok(circle.version === 1, 'Sarah creates a circle and saves the first version');

// What the server actually holds
const raw = (await sarah.raw('GET', `/circles/${circle.id}`)).out;
ok(!JSON.stringify(raw).includes('Lisinopril') && !JSON.stringify(raw).includes('Margaret'), 'Server copy contains no readable care details');

// Invite James as a caregiver
const { link } = await sarah.invite(circle, 'caregiver', 'https://app.example');
ok(link.startsWith('https://app.example/join#'), 'Invite link made, secret is after the #');
const { inviteId, secret } = parseInviteLink(link);
const jc = await james.acceptInvite(inviteId, secret, 'James');
ok(jc.data.meds[0].name === 'Lisinopril' && jc.role === 'caregiver', 'James joins and can read the data');

ok(await expectError(linda.acceptInvite(inviteId, secret, 'Linda'), 410), 'A used invite cannot be reused by someone else');
ok(await expectError(linda.raw('GET', `/circles/${circle.id}`), 404), 'A non-member cannot see the circle');

// Wrong secret: server hands over the wrapped key but it cannot be opened
const inv2 = parseInviteLink((await sarah.invite(circle, 'viewer', 'https://x')).link);
let opened = true; try { await linda.acceptInvite(inv2.inviteId, 'A'.repeat(43), 'Linda'); } catch { opened = false; }
ok(!opened, 'An invite without the right secret cannot unlock the data');

// Both edit at once: James saves first, Sarah's save is replayed on top of his
await jc.save(d => { d.meds.push({ name: 'Metformin', times: ['08:00', '18:00'] }); });
await circle.save(d => { d.log['2026-12-04'] = { 'm1@08:00': 1 }; });
await jc.refresh();
ok(jc.data.meds.length === 2 && jc.data.log['2026-12-04'], 'Simultaneous edits are merged, nothing lost');
ok(jc.version === 3 && circle.version === 3, 'Versions agree after the merge');

// Polling is cheap when nothing changed
ok((await jc.refresh()) === false, 'Refresh with no changes downloads nothing');

// View-only members cannot save
const v = parseInviteLink((await sarah.invite(circle, 'viewer', 'https://x')).link);
const lc = await linda.acceptInvite(v.inviteId, v.secret, 'Linda');
ok(await expectError(lc.save(d => { d.meds = []; }), 403), 'A viewer cannot change anything');
ok(!(await linda.raw('POST', `/circles/${circle.id}/invites`, { role: 'caregiver', wrappedKey: 'x', wrapIv: 'y' }).then(() => true, () => false)), 'A viewer cannot invite people');

// Recovery code round trip
const code = await recoveryCode(circle.key);
const back = await keyFromRecoveryCode(code.toLowerCase());
const blob = (await sarah.raw('GET', `/circles/${circle.id}`)).out.data;
ok((await decryptJSON(back, blob, circle.id)).name === 'Margaret', `Recovery code unlocks the data (${code.slice(0, 9)}...)`);
const swap = code[10] === '7' ? '8' : '7';
let typo = false; try { await keyFromRecoveryCode(code.slice(0, 10) + swap + code.slice(11)); } catch { typo = true; }
ok(typo, 'A typo in the recovery code is caught');

// Members and ownership
// Document vault: encrypted on the device, the server stores only ciphertext
const photo = new TextEncoder().encode('pretend this is a photo of the insurance card: MEMBER ID 12345');
await sarah.raw('PUT', `/circles/${circle.id}/docs/doc_insurance1`, await encryptBytes(circle.key, photo, circle.id, 'doc_insurance1'));
const stored = (await james.raw('GET', `/circles/${circle.id}/docs/doc_insurance1`)).out;
ok(!JSON.stringify(stored).includes('12345') && !JSON.stringify(stored).includes('MEMBER'), 'The server copy of a document is unreadable');
ok(new TextDecoder().decode(await decryptBytes(jc.key, stored, circle.id, 'doc_insurance1')).includes('MEMBER ID 12345'), 'Another caregiver can open the document');
let swapped = true; try { await decryptBytes(jc.key, stored, circle.id, 'doc_other0001'); } catch { swapped = false; }
ok(!swapped, 'A document cannot be passed off under another id');
ok(await expectError(linda.raw('PUT', `/circles/${circle.id}/docs/doc_linda001`, { iv: 'a', ciphertext: 'b' }), 403), 'A viewer cannot add documents');
ok(await expectError(sarah.raw('PUT', `/circles/${circle.id}/docs/doc_big00001`, { iv: 'a', ciphertext: 'x'.repeat(1_900_000) }), 400), 'Oversized documents are refused');
ok(await expectError(sarah.raw('GET', `/circles/${circle.id}/docs/..%2Fetc`), 400), 'Bad document ids are refused');
await james.raw('DELETE', `/circles/${circle.id}/docs/doc_insurance1`);
ok(await expectError(sarah.raw('GET', `/circles/${circle.id}/docs/doc_insurance1`), 404), 'A deleted document is gone');

const members = (await sarah.raw('GET', `/circles/${circle.id}`)).out.members;
ok(members.map(m => m.role).join() === 'owner,caregiver,viewer', 'Member list shows roles');
const jamesId = members.find(m => m.displayName === 'James').userId;
ok(await expectError(james.raw('DELETE', `/circles/${circle.id}`), 403), 'Only the owner can delete the circle');

// Account deletion hands the circle to the next caregiver
await sarah.raw('DELETE', '/me');
const after = (await james.raw('GET', `/circles/${circle.id}`)).out;
ok(after.members.find(m => m.userId === jamesId).role === 'owner', 'Deleting the owner account passes the circle to a caregiver');
ok(await expectError(sarah.me(), 401), 'Deleted account is signed out');

console.log(failures ? `\n${failures} failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
