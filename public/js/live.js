// Live mode: runs when the page is served by the Porchlight server.
// Handles sign-in, loads and decrypts each care circle, saves changes
// (merging with anyone else's), polls for updates, and manages invites.
import { createApi, Circle } from './api.js';
import { keyStore, recoveryCode, keyFromRecoveryCode, parseInviteLink, encryptBytes, decryptBytes } from './vault.js';
import { merge3, same, clone } from './merge.js';

const POLL_MS = 8000;
const ROLE_LABEL = { owner: 'Owner', caregiver: 'Caregiver', aide: 'Aide', viewer: 'View only', recipient: 'Person cared for' };
const INVITE_ROLES = [['caregiver', 'Caregiver: can change everything'], ['aide', 'Aide: day-to-day care'], ['viewer', 'View only'], ['recipient', 'The person cared for (their simple screen)']];

export async function start(PL) {
  const api = createApi();
  const cfg = (await api.raw('GET', '/config')).out;
  document.title = cfg.appName;
  const entries = new Map(); // circleId -> { circle, base, local }
  let user = null, consent = null, locked = [], step = 'signin', gateKey = '', note = '', devLink = '';
  let saveTimer = null, saving = false, needRender = false, recipientShown = new Set();

  // ---------- links that open the app ----------
  let pendingInvite = null;
  try { pendingInvite = JSON.parse(sessionStorage.getItem('pl-invite') || 'null'); } catch {}
  if (location.pathname === '/join' && location.hash.length > 1) {
    try { pendingInvite = parseInviteLink(location.href); sessionStorage.setItem('pl-invite', JSON.stringify(pendingInvite)); }
    catch (e) { note = e.message; }
  }
  const emailToken = location.pathname === '/signin' && location.hash.startsWith('#email-token=') ? location.hash.slice(13) : null;
  // keep secrets out of the address bar; stay on /signin until signed in so a refresh doesn't land on the home page
  if (location.pathname !== '/' || location.hash) history.replaceState(null, '', location.pathname === '/' ? '/' : '/signin');

  const esc = PL.esc;
  const gBox = document.getElementById('gBox'), gate = document.getElementById('gate');
  const S = () => PL.S;

  // ---------- data ----------
  function normalize(d, id) {
    const p = Object.assign(PL.blankPerson(d.name || 'Someone', d.full || d.name || 'Someone', d.rel || ''), d);
    p.id = id; p.prefs ??= {}; p.info ??= {}; p.alerts ??= PL.defAlerts();
    if (p.kind === 'child') PL.kidDefaults(p); // chores, check-ins, goals, achievements, theme
    return p;
  }
  function setPeople() {
    const prev = S()?.cur;
    const people = [...entries.values()].map(e => e.local);
    PL.S = { people, cur: people.some(p => p.id === prev) ? prev : people[0]?.id, me: user?.displayName || 'Me', team: [], mine: {}, signedIn: true };
  }
  async function addEntry(circle) {
    const local = normalize(circle.data || {}, circle.id);
    entries.set(circle.id, { circle, base: clone(local), local });
  }
  async function loadAll() {
    const me = await api.me();
    user = me.user; consent = me.consent; locked = [];
    for (const c of me.circles) {
      if (entries.has(c.id)) continue;
      const key = await keyStore.get(c.id).catch(() => null);
      if (!key) { locked.push(c); continue; }
      try { await addEntry(await new Circle(api, c.id, key).load()); }
      catch (e) { if (e.status === 404) await keyStore.remove(c.id); else locked.push(c); }
    }
    setPeople();
  }

  // ---------- saving ----------
  function changed() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, 700);
  }
  async function flush() {
    if (saving) { changed(); return; }
    saving = true;
    try {
      for (const e of entries.values()) {
        if (same(e.local, e.base)) continue;
        if (e.circle.role === 'viewer') { // view-only: quietly undo local edits
          replaceInPlace(e.local, clone(e.base)); PL.toast('View only', 'Your changes are not saved in this circle.'); needRender = true; continue;
        }
        const base = clone(e.base), mine = clone(e.local);
        try {
          await e.circle.save(theirs => merge3(base, mine, theirs));
        } catch (err) {
          PL.toast('Not saved yet', err.status === 403 ? 'You no longer have access to change this.' : 'Will retry shortly.');
          if (err.status !== 403) changed();
          continue;
        }
        const saved = normalize(e.circle.data, e.circle.id);
        // keep anything typed while the save was on its way
        const next = merge3(mine, clone(e.local), saved);
        e.base = saved;
        if (!same(next, e.local)) { replaceInPlace(e.local, next); needRender = true; }
        if (!same(e.local, e.base)) changed();
      }
    } finally { saving = false; }
    if (needRender) softRender();
  }
  function replaceInPlace(target, src) {
    for (const k of Object.keys(target)) if (!(k in src)) delete target[k];
    Object.assign(target, src);
  }
  // Avoid redrawing under someone's cursor while they type
  function softRender() {
    const a = document.activeElement;
    if (a && /INPUT|TEXTAREA|SELECT/.test(a.tagName) || document.getElementById('modal').classList.contains('on')) { needRender = true; return; }
    needRender = false; PL.render();
  }
  document.addEventListener('focusout', () => setTimeout(() => { if (needRender) softRender(); }, 50));

  // ---------- staying in sync ----------
  async function poll() {
    if (saving || !user || document.hidden) return;
    let any = false;
    for (const e of entries.values()) {
      const membersBefore = JSON.stringify(e.circle.members), roleBefore = e.circle.role;
      let got;
      try { got = await e.circle.refresh(); }
      catch (err) { if (err.status === 404) { dropCircle(e.circle.id); PL.toast('Removed', 'You no longer have access to a care circle.'); any = true; } continue; }
      if (got) {
        const theirs = normalize(e.circle.data, e.circle.id);
        const next = merge3(e.base, clone(e.local), theirs);
        e.base = theirs; replaceInPlace(e.local, next);
        if (!same(e.local, e.base)) changed();
        any = true;
      }
      if (JSON.stringify(e.circle.members) !== membersBefore || e.circle.role !== roleBefore) any = true;
    }
    if (any) softRender();
  }
  setInterval(poll, POLL_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

  function dropCircle(id) {
    entries.delete(id); keyStore.remove(id).catch(() => {});
    const s = S(); if (!s) return;
    s.people = s.people.filter(p => p.id !== id);
    if (s.cur === id) s.cur = s.people[0]?.id;
    if (!s.people.length) step = 'home';
  }

  // ---------- sign-in screen ----------
  const logo = `<div class="brand">${esc(cfg.appName)}</div>`;
  const lockNote = `<div class="lock"><svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="2" fill="var(--indt)"/><path d="M8 10V7a4 4 0 0 1 8 0v3" fill="none" stroke="var(--ind)" stroke-width="2.5"/></svg><span>Care details are encrypted on your device before they're saved. ${esc(cfg.appName)}'s server can't read them.</span></div>`;
  const noteHtml = () => note ? `<p class="fine" style="color:var(--coral);font-size:15px" role="alert">${esc(note)}</p>` : '';

  function gateHtml() {
    if (step === 'signin') return `${logo}<h1 id="gH">${pendingInvite ? '<span class="nb">You\'ve Been Invited</span> <span class="nb">to Help</span>' : '<span class="nb">Care for Someone,</span> <span class="nb">Together</span>'}</h1>
      <p class="lead">${pendingInvite ? 'Sign in to join the care team. It only takes a moment.' : 'Share a calendar, medicines and reminders with everyone who helps.'}</p>${noteHtml()}
      <div class="sso">${cfg.appleClientId ? '<button class="apl" data-l="apple">Continue with Apple</button>' : ''}${cfg.googleClientId ? '<div id="gGoogle" style="display:flex;justify-content:center;min-height:44px"></div>' : ''}</div>
      ${(cfg.appleClientId || cfg.googleClientId) && cfg.emailLogin ? '<div class="or">or</div>' : ''}
      ${!cfg.appleClientId && !cfg.googleClientId && !cfg.emailLogin && !cfg.devLogin ? `<p class="lock" style="display:block">Sign-in is still being set up. Check back soon.</p>` : ''}
      ${cfg.emailLogin ? `<form data-f="email"><label for="lEmail">Email</label><input id="lEmail" type="email" autocomplete="email" required placeholder="you@example.com"><div class="sso" style="margin-top:10px"><button class="pri">Email me a sign-in link</button></div></form>` : ''}
      ${cfg.devLogin ? `<form data-f="dev" style="margin-top:16px;padding-top:12px;border-top:1px dashed var(--line)"><label for="lDev">Local testing: sign in as</label><input id="lDev" required placeholder="Sarah"><div class="sso" style="margin-top:10px"><button class="pri">Sign in (dev only)</button></div></form>` : ''}
      <div class="sso" style="margin-top:14px"><a class="tryLink" href="/demo">See how it works</a></div>
      ${lockNote}`;
    if (step === 'emailSent') return `${logo}<h1 id="gH">Check Your Email</h1><p class="lead">We sent you a sign-in link. It works for 15 minutes.</p>
      ${devLink ? `<p class="fine">Local testing: <a href="${esc(devLink)}">open the sign-in link</a></p>` : ''}<div class="sso"><button class="ghost" data-l="back">Use a different way</button></div>`;
    if (step === 'name') return `${logo}<h1 id="gH">What Should We Call You?</h1><p class="lead">The care team sees this name next to your updates.</p>${noteHtml()}
      <form data-f="name"><label for="lName">Your name</label><input id="lName" required maxlength="80" autocomplete="name"><div class="sso" style="margin-top:12px"><button class="pri">Continue</button></div></form>`;
    if (step === 'consent') return `${logo}<h1 id="gH"><span class="nb">Before You Add</span> <span class="nb">Health Information</span></h1>
      <p class="lead">${esc(cfg.appName)} stores the care details you and your team enter, which can include health information.</p>${noteHtml()}
      <ul class="cons">
        <li><b>What:</b> medicines, appointments, conditions, notes, contacts and anything else you type in, about yourself or the person you help.</li>
        <li><b>Why:</b> only to show it to you and the people you invite, and to send the reminders you set up. Never sold, never used for ads.</li>
        <li><b>How:</b> it's encrypted on your device before it's saved, so ${esc(cfg.appName)}'s server can't read it.</li>
        <li><b>Your choice:</b> you can delete your account and its data at any time.</li>
      </ul>
      <form data-f="consent"><label class="agree"><input type="checkbox" required id="cHealth"> <span>I agree that ${esc(cfg.appName)} may store the health information I enter, as described in the <a href="/privacy#health" target="_blank" rel="noopener">privacy policy</a>. If I enter information about someone else, I have their permission or am authorized to manage their care.</span></label>
      <div class="sso" style="margin-top:14px"><button class="pri">Agree and continue</button><button type="button" class="ghost" data-l="signout">No thanks, sign out</button></div></form>`;
    // home: choose who to open, add someone, or unlock on this device
    const people = [...entries.values()].map(e => e.local);
    return `${logo}<h1 id="gH">Welcome, ${esc(user.displayName)}</h1>${noteHtml()}
      ${people.length ? `<p class="lead">Who would you like to open?</p><div class="sso">${people.map(p => `<button data-l="open" data-id="${esc(p.id)}">${esc(p.full)}</button>`).join('')}</div>` : `<p class="lead">Start by adding the person you help care for. You can invite the rest of the team next.</p>`}
      ${locked.map(c => `<form data-f="unlock" data-id="${esc(c.id)}" class="lock" style="display:block"><b>A care circle is locked on this device</b><p style="margin:4px 0 8px">Enter its recovery code, or ask someone on the team for a new invite link.</p><input data-code placeholder="XXXX-XXXX-XXXX-…" autocomplete="off" aria-label="Recovery code"><div class="sso" style="margin-top:8px"><button class="ghost">Unlock</button></div></form>`).join('')}
      <div class="sso" style="margin-top:14px"><button class="${people.length ? 'ghost' : 'pri'}" data-l="new">+ Add someone you care for</button><button class="ghost" data-l="signout">Sign out</button></div>`;
  }
  function renderGate() {
    const show = step !== 'app';
    gate.classList.toggle('on', show);
    if (!show) { gateKey = ''; return; }
    const key = step + '|' + note + '|' + entries.size + '|' + locked.length + '|' + devLink;
    if (key === gateKey) return; // don't wipe what someone is typing
    gateKey = key; gBox.innerHTML = gateHtml() + `<p class="fine" style="text-align:center;margin-top:20px"><a href="/privacy" style="color:inherit">Privacy policy</a> · <button type="button" class="linkb" data-l="lang" data-noi18n lang="${LANG === 'es' ? 'en' : 'es'}">${LANG === 'es' ? 'English' : 'Español'}</button></p>`;
    if (step === 'signin' && cfg.googleClientId) mountGoogle();
  }

  async function signedIn() {
    note = ''; if (location.pathname !== '/') history.replaceState(null, '', '/');
    await loadAll();
    if (!user.displayName) { step = 'name'; return PL.render(); }
    if (!consent?.health?.current) { step = 'consent'; return PL.render(); }
    if (pendingInvite) await acceptPending();
    // anything locked on this device is unlocked from the welcome screen (sidebar button)
    step = S().people.length ? 'app' : 'home';
    PL.render();
  }
  async function acceptPending() {
    const inv = pendingInvite; pendingInvite = null; sessionStorage.removeItem('pl-invite');
    try {
      const circle = await api.acceptInvite(inv.inviteId, inv.secret, user.displayName);
      await keyStore.put(circle.id, circle.key);
      if (!entries.has(circle.id)) await addEntry(circle);
      locked = locked.filter(c => c.id !== circle.id);
      setPeople(); S().cur = circle.id;
      if (circle.role === 'recipient') PL.view = 'p';
      PL.toast('Welcome to the team', `You can now help care for ${entries.get(circle.id).local.name}.`);
    } catch (e) { note = e.message || 'That invite could not be opened.'; step = 'home'; }
  }
  async function post(path, data) { return (await api.raw('POST', path, data)).out; }

  gBox.addEventListener('submit', async ev => {
    const f = ev.target.closest('[data-f]'); if (!f) return;
    ev.preventDefault(); note = '';
    const btn = f.querySelector('button'); if (btn) btn.disabled = true;
    try {
      if (f.dataset.f === 'dev') { await post('/auth/dev', { name: f.querySelector('input').value.trim() }); await signedIn(); }
      if (f.dataset.f === 'email') { const r = await post('/auth/email/start', { email: f.querySelector('input').value.trim() }); devLink = r.devLink || ''; step = 'emailSent'; }
      if (f.dataset.f === 'name') {
        const n = f.querySelector('input').value.trim();
        await api.raw('PATCH', '/me', { displayName: n }); user.displayName = n; await signedIn(); return;
      }
      if (f.dataset.f === 'consent') {
        await api.raw('PATCH', '/me', { consent: 'health:' + consent.version });
        consent = { ...consent, health: { version: consent.version, current: true } }; await signedIn(); return;
      }
      if (f.dataset.f === 'unlock') {
        const id = f.dataset.id, key = await keyFromRecoveryCode(f.querySelector('input').value);
        const circle = await new Circle(api, id, key).load().catch(() => { throw new Error("That code doesn't match this care circle"); });
        await keyStore.put(id, key); await addEntry(circle); locked = locked.filter(c => c.id !== id); setPeople();
        PL.toast('Unlocked', `${entries.get(id).local.name}'s care info is available on this device.`);
      }
    } catch (e) { note = e.message || 'Something went wrong'; }
    finally { if (btn) btn.disabled = false; }
    gateKey = ''; PL.render();
  });
  gBox.addEventListener('click', async ev => {
    const b = ev.target.closest('[data-l]'); if (!b) return;
    const a = b.dataset.l;
    if (a === 'lang') return setLang(LANG === 'es' ? 'en' : 'es');
    if (a === 'back') { step = 'signin'; devLink = ''; }
    if (a === 'signout') return signOut();
    if (a === 'new') { PL.openPersonForm(); return; }
    if (a === 'open') { S().cur = b.dataset.id; step = 'app'; }
    if (a === 'apple') { try { await appleSignIn(); return; } catch (e) { note = e.message || 'Apple sign-in did not finish'; } }
    gateKey = ''; PL.render();
  });

  // ---------- Apple and Google ----------
  const loadScript = src => new Promise((ok, fail) => { if (document.querySelector(`script[src="${src}"]`)) return ok(); const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => fail(new Error('Could not load sign-in')); document.head.append(s); });
  async function mountGoogle() {
    try {
      await loadScript('https://accounts.google.com/gsi/client');
      google.accounts.id.initialize({ client_id: cfg.googleClientId, callback: async r => {
        try { await post('/auth/google', { idToken: r.credential }); await signedIn(); } catch (e) { note = e.message; gateKey = ''; PL.render(); }
      } });
      const el = document.getElementById('gGoogle');
      if (el) google.accounts.id.renderButton(el, { theme: 'outline', size: 'large', text: 'continue_with', shape: 'rectangular', width: 320 });
    } catch (e) { /* Google unavailable: email and Apple still work */ }
  }
  async function appleSignIn() {
    await loadScript('https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js');
    AppleID.auth.init({ clientId: cfg.appleClientId, scope: 'name email', redirectURI: location.origin + '/signin', usePopup: true });
    const r = await AppleID.auth.signIn();
    const n = r.user?.name ? [r.user.name.firstName, r.user.name.lastName].filter(Boolean).join(' ') : '';
    await post('/auth/apple', { idToken: r.authorization.id_token, name: n });
    await signedIn();
  }

  // ---------- hooks used by the page ----------
  function beforeRender(C) {
    const e = entries.get(C.id); if (!e) return;
    const s = S();
    s.me = user.displayName;
    s.team = e.circle.members.map(m => ({ name: m.displayName || 'Helper', role: ROLE_LABEL[m.role] || m.role, userId: m.userId }));
    C.prefs ??= {}; s.mine = C.prefs;
    document.getElementById('selMe').style.display = 'none';
    document.querySelector('label[for="selMe"]').style.display = 'none';
    if (e.circle.role === 'recipient' && !recipientShown.has(C.id)) { recipientShown.add(C.id); PL.view = 'p'; }
    let lb = document.getElementById('lockedBtn');
    if (locked.length && !lb) {
      lb = document.createElement('button'); lb.id = 'lockedBtn'; lb.className = 'ghost addp';
      lb.onclick = () => { step = 'home'; gateKey = ''; PL.render(); };
      document.querySelector('.who').append(lb);
    }
    if (lb) { lb.textContent = `Unlock care info (${locked.length})`; lb.hidden = !locked.length; }
    if (!document.getElementById('acctLinks')) {
      const box = document.createElement('div'); box.id = 'acctLinks';
      box.style.cssText = 'display:flex;flex-direction:column;gap:2px;font-size:14px';
      box.innerHTML = `<button class="ghost" data-l="deleteMe" style="color:var(--mute);font-weight:400;text-align:start;min-height:36px">Delete my account</button><a href="/privacy" style="color:var(--mute);padding:4px 14px">Privacy policy</a>`;
      document.querySelector('.signout').after(box);
    }
    document.querySelector('.top .demo')?.remove(); // the sample-data note is for the demo only
    // the person cared for gets just their simple screen
    document.querySelector('.top .sw').style.display = e.circle.role === 'recipient' ? 'none' : '';
    if (e.circle.role === 'recipient') PL.view = 'p';
  }

  function teamCard(C) {
    const e = entries.get(C.id); if (!e) return '';
    const mine = e.circle.role, canInvite = mine === 'owner' || mine === 'caregiver';
    return `<div class="card"><h2>Care team</h2><p class="muted" style="margin-top:-6px;font-size:14px">Everyone here can see ${esc(C.name)}'s care info. Your role: <b>${esc(ROLE_LABEL[mine] || mine)}</b>.</p>
      ${e.circle.members.map(m => `<div class="ctc"><span><b>${esc(m.displayName || 'Helper')}</b> <span class="muted">${esc(m.role === 'recipient' && C.kind === 'child' ? 'Child' : ROLE_LABEL[m.role] || m.role)}</span></span>${m.userId === user.id ? '<span class="muted">You</span>' : mine === 'owner' ? `<button class="ghost" data-l="rmMember" data-u="${esc(m.userId)}" data-n="${esc(m.displayName)}">Remove</button>` : ''}</div>`).join('')}
      ${canInvite ? `<label for="tRole">Invite someone as</label><select id="tRole">${INVITE_ROLES.map(([v, l]) => [v, v === 'recipient' && C.kind === 'child' ? `${C.name} (their own screen)` : v === 'caregiver' && C.kind === 'child' ? 'Parent or guardian: can change everything' : l]).map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</select>
      <div class="acts" style="margin-top:10px"><button class="pri" data-l="invite">Create invite link</button><button class="ghost" data-l="showCode">Show recovery code</button></div>` : ''}</div>`;
  }
  document.addEventListener('click', async ev => {
    const b = ev.target.closest('#cgMain [data-l], #mBox [data-l]'); if (!b) return;
    const C = PL.C, e = entries.get(C?.id); if (!e) return;
    try {
      if (b.dataset.l === 'invite') {
        const role = document.getElementById('tRole').value;
        b.disabled = true;
        const { link } = await api.invite(e.circle, role, location.origin);
        b.disabled = false;
        PL.openM(`<h2>Invite link ready</h2><p>Send this to the person you're inviting, by text or email. It works once and expires in 7 days.</p>
          <input id="invLink" readonly value="${esc(link)}" style="font-size:14px"><div class="acts"><button data-a="close">Done</button><button class="pri" data-l="copy" data-t="invLink">Copy link</button></div>
          <p class="fine">Anyone who opens this link can join ${esc(C.name)}'s care team, so only send it to them.</p>`);
      }
      if (b.dataset.l === 'copy') {
        const el = document.getElementById(b.dataset.t); el.select();
        try { await navigator.clipboard.writeText(el.value); b.textContent = 'Copied'; } catch { b.textContent = 'Select and copy'; }
      }
      if (b.dataset.l === 'showCode') showRecovery(C, await recoveryCode(e.circle.key), false);
      if (b.dataset.l === 'rmMember') {
        PL.openM(`<h2>Remove ${esc(b.dataset.n)}?</h2><p>They'll lose access to ${esc(C.name)}'s care info in Porchlight.</p><div class="acts"><button data-a="close">Keep</button><button class="pri" data-l="rmMemberOk" data-u="${esc(b.dataset.u)}">Remove</button></div>`);
      }
      if (b.dataset.l === 'rmMemberOk') { await api.raw('DELETE', `/circles/${C.id}/members/${b.dataset.u}`); PL.closeM(); await e.circle.refresh(); PL.render(); }
      if (b.dataset.l === 'removeOk') {
        if (e.circle.role === 'owner') await api.raw('DELETE', `/circles/${C.id}`);
        else await api.raw('DELETE', `/circles/${C.id}/members/${user.id}`);
        PL.closeM(); dropCircle(C.id); PL.render();
      }
    } catch (err) { b.disabled = false; PL.toast('That did not work', err.message); }
  });

  document.addEventListener('click', ev => {
    const b = ev.target.closest('[data-l="deleteMe"], [data-l="deleteMeOk"]'); if (!b) return;
    if (b.dataset.l === 'deleteMe') {
      const owned = [...entries.values()].filter(e => e.circle.role === 'owner').map(e => e.local.name);
      PL.openM(`<h2>Delete your account?</h2><p>This signs you out and removes you from every care team. It can't be undone.</p>
        ${owned.length ? `<p>You own the care info for <b>${owned.map(esc).join(', ')}</b>. It passes to another caregiver on that team, or is deleted if there isn't one.</p>` : ''}
        <div class="acts"><button data-a="close">Keep my account</button><button class="pri" data-l="deleteMeOk" style="background:var(--coral)">Delete my account</button></div>`);
    } else {
      b.disabled = true;
      api.raw('DELETE', '/me').then(async () => {
        for (const id of entries.keys()) await keyStore.remove(id).catch(() => {});
        location.href = '/';
      }).catch(err => { b.disabled = false; PL.toast('Not deleted', err.message); });
    }
  });

  function showRecovery(C, code, isNew) {
    PL.openM(`<h2>${isNew ? `Save ${esc(C.name)}'s recovery code` : 'Recovery code'}</h2>
      <p>This is the only way to unlock ${esc(C.name)}'s care info if everyone on the team loses their devices. Write it down or keep it in a password manager. Anyone with it can read the care info.</p>
      <input id="recCode" readonly value="${esc(code)}" style="font:600 17px/1.4 ui-monospace,monospace;letter-spacing:.04em">
      <div class="acts"><button data-l="copy" data-t="recCode">Copy</button><button class="pri" data-a="close">${isNew ? "I've saved it" : 'Done'}</button></div>`);
  }

  async function createPerson(p) {
    try {
      p.prefs = {};
      const circle = await api.createCircle(p);
      await keyStore.put(circle.id, circle.key);
      await addEntry(circle); setPeople(); S().cur = circle.id; step = 'app'; PL.tab = 'info';
      PL.render();
      showRecovery(entries.get(circle.id).local, await recoveryCode(circle.key), true);
    } catch (e) { PL.toast('Could not add', e.message); }
  }
  function confirmRemove(C) {
    const owner = entries.get(C.id)?.circle.role === 'owner';
    PL.openM(owner
      ? `<h2>Delete ${esc(C.full)}'s care info?</h2><p>This deletes it for the whole care team and can't be undone.</p><div class="acts"><button data-a="close">Keep</button><button class="pri" data-l="removeOk">Delete for everyone</button></div>`
      : `<h2>Leave ${esc(C.full)}'s care team?</h2><p>You'll stop seeing their care info. Someone on the team can invite you back.</p><div class="acts"><button data-a="close">Stay</button><button class="pri" data-l="removeOk">Leave</button></div>`);
  }
  async function signOut() {
    await flush().catch(() => {});
    await api.raw('POST', '/auth/signout', {}).catch(() => {});
    location.href = '/';
  }

  PL.openPersonForm = () => { document.querySelector('[data-a="newPerson"]')?.click(); };

  // Document vault: files are encrypted here with the circle's key before upload.
  const docs = {
    async put(C, id, bytes) {
      const e = entries.get(C.id); const blob = await encryptBytes(e.circle.key, bytes, C.id, id);
      await api.raw('PUT', `/circles/${C.id}/docs/${id}`, blob);
    },
    async get(C, id) {
      const e = entries.get(C.id); const out = (await api.raw('GET', `/circles/${C.id}/docs/${id}`)).out;
      return decryptBytes(e.circle.key, out, C.id, id);
    },
    async del(C, id) { await api.raw('DELETE', `/circles/${C.id}/docs/${id}`); },
    canWrite: C => entries.get(C.id)?.circle.role !== 'viewer',
  };
  const live = { docs, gate: renderGate, beforeRender, teamCard, createPerson, confirmRemove, signOut, changed, _merge: merge3, _entries: entries };

  // ---------- start ----------
  PL.S = { people: [], cur: null, me: '', team: [], mine: {}, signedIn: false };
  setTimeout(async () => {
    try {
      if (emailToken) await post('/auth/email/verify', { token: emailToken }).catch(e => { note = e.message; });
      await api.me();
      await signedIn();
    } catch (e) { step = 'signin'; PL.render(); }
  });
  return live;
}
