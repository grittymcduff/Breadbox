// Live mode: runs when the page is served by the Porchlight server.
// Handles sign-in, loads and decrypts each care circle, saves changes
// (merging with anyone else's), polls for updates, and manages invites.
import { createApi, Circle, DEFAULT_SECTIONS } from './api.js';
import { encryptPush, fromB64, keyStore, parseInviteLink, decryptBytes, importKey, newDeviceKeys, deviceCode, newFileKey, encryptFile, decryptFile, newRecoveryKeys } from './vault.js';
import { merge3, same, clone } from './merge.js';

const POLL_MS = 8000;
const ROLE_LABEL = { owner: 'Owner', caregiver: 'Caregiver', aide: 'Aide', viewer: 'View only', recipient: 'Person cared for' };
const SECTION_LABEL = { core: 'Everyday care', care: 'Care info', docs: 'Documents', money: 'Expenses' };
const deviceLabel = () => { const u = navigator.userAgent; const b = /Edg\//.test(u) ? 'Edge' : /Chrome\//.test(u) ? 'Chrome' : /Firefox\//.test(u) ? 'Firefox' : /Safari\//.test(u) ? 'Safari' : 'Browser';
  const o = /iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) ? 'iPad' : /Android/.test(u) ? 'Android' : /Mac/.test(u) ? 'Mac' : /Windows/.test(u) ? 'Windows' : /Linux/.test(u) ? 'Linux' : 'a device'; return `${b} on ${o}`; };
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
  // This device's own key pair, made once per person signed in on it. The private half can't leave the device.
  let myCode = '';
  async function ensureDevice() {
    if (api.device?.userId === user.id) return;
    let d = await keyStore.get('device:' + user.id).catch(() => null);
    if (d) { const mine = (await api.raw('GET', '/devices')).out.devices; if (!mine.some(x => x.id === d.id)) d = null; }
    if (!d) {
      const keys = await newDeviceKeys(), reg = await api.registerDevice(keys, deviceLabel());
      d = { id: reg.id, keys, pub: reg.pub };
      await keyStore.put('device:' + user.id, d).catch(() => {});
    }
    api.device = { id: d.id, privateKey: d.keys.privateKey, publicKey: d.keys.publicKey, pub: d.pub, userId: user.id };
    myCode = await deviceCode(d.pub);
  }
  const upgraded = [];
  async function openCircle(id) {
    const c = new Circle(api, id);
    c.legacyKey = await keyStore.get(id).catch(() => null) || null; // the single key from version 1, if this device has it
    await c.load();
    if (c.v1 && c.manager && c.legacyKey) { const code = await c.upgrade().catch(() => null); if (code) upgraded.push({ id, code }); }
    if (c.manager && !c.locked) c.finishPendingRotation().then(() => c.fillKeys()).catch(() => {});
    return c;
  }
  async function loadAll() {
    const me = await api.me();
    user = me.user; consent = me.consent; locked = [];
    if (user.displayName && consent?.health?.current) await ensureDevice();
    for (const c of me.circles) {
      if (entries.has(c.id)) continue;
      try { const circle = await openCircle(c.id); if (circle.locked) locked.push(c); else await addEntry(circle); }
      catch (e) { if (e.status === 404) await keyStore.remove(c.id).catch(() => {}); else locked.push(c); }
    }
    setPeople();
  }
  // A locked circle opens by itself once another device approves this one.
  setInterval(async () => {
    if (!user || !locked.length || document.hidden) return;
    for (const c of [...locked]) {
      try { const circle = await openCircle(c.id); if (!circle.locked) { await addEntry(circle); locked = locked.filter(x => x.id !== c.id); setPeople(); PL.toast('Approved', `${entries.get(c.id).local.name}'s care info is available on this device.`); gateKey = ''; PL.render(); } }
      catch { }
    }
  }, 8000);

  // ---------- saving ----------
  function changed() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, 700);
    clearTimeout(remTimer); remTimer = setTimeout(() => { const C = PL.C; if (C) syncReminders(C).catch(() => {}); }, 6000);
  }
  let remTimer = null;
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
      ${locked.length ? `<div class="lock" style="display:block"><b>${esc(t('This device needs to be approved'))}</b><p style="margin:4px 0 0">${esc(t('Open Porchlight on a device you already use. It will ask to approve this one. Check that it shows this code:'))}</p><p class="devcode" aria-label="${esc(t('Approval code'))}">${esc(myCode)}</p><p class="muted" style="margin:0;font-size:14px">${esc(t('This screen updates by itself once you approve it.'))}</p></div>` : ''}
      ${locked.map(c => `<form data-f="unlock" data-id="${esc(c.id)}" class="lock" style="display:block"><b>A care circle is locked on this device</b><p style="margin:4px 0 8px">Owners and caregivers can enter its recovery code instead, or ask someone on the team for a new invite link.</p><input data-code placeholder="XXXX-XXXX-XXXX-…" autocomplete="off" aria-label="Recovery code"><div class="sso" style="margin-top:8px"><button class="ghost">Unlock</button></div></form>`).join('')}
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
    step = S().people.length && !locked.length ? 'app' : S().people.length ? 'app' : 'home';
    PL.render();
    for (const u of upgraded.splice(0)) { const p = entries.get(u.id)?.local; if (p) showRecovery(p, u.code, true, true); }
  }
  async function acceptPending() {
    const inv = pendingInvite; pendingInvite = null; sessionStorage.removeItem('pl-invite');
    try {
      await ensureDevice();
      const circle = await api.acceptInvite(inv.inviteId, inv.secret, user.displayName);
      if (circle.legacyKey) await keyStore.put(circle.id, circle.legacyKey);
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
        const id = f.dataset.id, circle = await api.unlockWithRecovery(id, f.querySelector('input').value);
        if (circle.legacyKey) await keyStore.put(id, circle.legacyKey);
        if (circle.v1 && circle.manager) { const code = await circle.upgrade().catch(() => null); if (code) upgraded.push({ id, code }); }
        await addEntry(circle); locked = locked.filter(c => c.id !== id); setPeople();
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
    const seeTxt = m => m.sections.map(s => t(SECTION_LABEL[s])).join(' · ');
    return `<div class="card"><h2>Care team</h2><p class="muted" style="margin-top:-6px;font-size:14px">Each person sees only the sections they have keys for. Your role: <b>${esc(ROLE_LABEL[mine] || mine)}</b>.</p>
      ${e.circle.members.map(m => `<div class="ctc"><span><b>${esc(m.displayName || 'Helper')}</b> <span class="muted">${esc(m.role === 'recipient' && C.kind === 'child' ? 'Child' : ROLE_LABEL[m.role] || m.role)}</span><br><span class="muted" style="font-size:14px">${esc(t('Can see: {list}', { list: seeTxt(m) }))}</span></span>
        <span class="acts" style="margin:0">${m.userId === user.id ? '<span class="muted">You</span>' : `${canInvite && m.role !== 'owner' ? `<button class="ghost" data-l="access" data-u="${esc(m.userId)}">Change access</button>` : ''}${mine === 'owner' ? `<button class="ghost" data-l="rmMember" data-u="${esc(m.userId)}" data-n="${esc(m.displayName)}">Remove</button>` : ''}`}</span></div>`).join('')}
      ${canInvite ? `<label for="tRole">Invite someone as</label><select id="tRole">${INVITE_ROLES.map(([v, l]) => [v, v === 'recipient' && C.kind === 'child' ? `${C.name} (their own screen)` : v === 'caregiver' && C.kind === 'child' ? 'Parent or guardian: can change everything' : l]).map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</select>
      <fieldset class="split"><legend>They can see</legend><div class="chs" id="tSecs">${secBoxes(DEFAULT_SECTIONS.caregiver)}</div></fieldset>
      <div class="acts" style="margin-top:10px"><button class="pri" data-l="invite">Create invite link</button><button class="ghost" data-l="newCode">Make a new recovery code</button></div>` : ''}</div>`;
  }
  const secBoxes = on => ['core', 'care', 'docs', 'money'].map(s => `<label class="chk"><input type="checkbox" name="sec" value="${s}" ${on.includes(s) ? 'checked' : ''} ${s === 'core' ? 'disabled' : ''}>${esc(t(SECTION_LABEL[s]))}</label>`).join('');
  const pickedSections = box => ['core', ...[...box.querySelectorAll('[name=sec]:checked')].map(x => x.value).filter(x => x !== 'core')];
  document.addEventListener('change', ev => { if (ev.target.id === 'tRole') document.getElementById('tSecs').innerHTML = secBoxes(DEFAULT_SECTIONS[ev.target.value] || ['core']); });
  document.addEventListener('click', async ev => {
    const b = ev.target.closest('#cgMain [data-l], #mBox [data-l]'); if (!b) return;
    const C = PL.C, e = entries.get(C?.id); if (!e) return;
    try {
      if (b.dataset.l === 'invite') {
        const role = document.getElementById('tRole').value, sections = pickedSections(document.getElementById('tSecs'));
        b.disabled = true;
        const { link } = await api.invite(e.circle, role, location.origin, sections);
        b.disabled = false;
        PL.openM(`<h2>Invite link ready</h2><p>Send this to the person you're inviting, by text or email. It works once and expires in 7 days.</p>
          <input id="invLink" readonly value="${esc(link)}" style="font-size:14px"><div class="acts"><button data-a="close">Done</button><button class="pri" data-l="copy" data-t="invLink">Copy link</button></div>
          <p class="fine">Anyone who opens this link can join ${esc(C.name)}'s care team, so only send it to them.</p>`);
      }
      if (b.dataset.l === 'copy') {
        const el = document.getElementById(b.dataset.t); el.select();
        try { await navigator.clipboard.writeText(el.value); b.textContent = 'Copied'; } catch { b.textContent = 'Select and copy'; }
      }
      if (b.dataset.l === 'newCode') {
        PL.openM(`<h2>Make a new recovery code?</h2><p>Porchlight doesn't keep recovery codes, so it can't show the old one again. A new code replaces it, and the old one stops working.</p><div class="acts"><button data-a="close">Cancel</button><button class="pri" data-l="newCodeOk">Make a new code</button></div>`);
      }
      if (b.dataset.l === 'newCodeOk') {
        const rec = await newRecoveryKeys(); await e.circle.load();
        await e.circle.putKeys(['core', 'care', 'docs', 'money'].map(s => ({ deviceId: 'recovery', pub: rec.pub, section: s })), { recoveryPub: rec.pub });
        showRecovery(C, rec.code, true);
      }
      if (b.dataset.l === 'access') {
        const m = e.circle.members.find(x => x.userId === b.dataset.u); if (!m) return;
        PL.openM(`<h2>${esc(t('What can {name} see?', { name: m.displayName || 'Helper' }))}</h2><form id="fAcc"><div class="chs">${secBoxes(m.sections)}</div>
          <p class="muted" style="font-size:14px">Turning something on hands them its key right away. Turning something off gives it a new key that they don't get, so they can't open it anymore. They keep anything they already saw.</p>
          <div class="acts"><button type="button" data-a="close">Cancel</button><button class="pri" data-l="accessOk" data-u="${esc(m.userId)}">Save</button></div></form>`);
      }
      if (b.dataset.l === 'accessOk') {
        ev.preventDefault(); b.disabled = true; b.textContent = t('Updating keys…');
        const r = (await api.raw('PATCH', `/circles/${C.id}/members/${b.dataset.u}`, { sections: pickedSections(document.getElementById('fAcc')) })).out;
        if (r.removed.length) await e.circle.rotate(r.removed);
        await e.circle.load(); await e.circle.fillKeys();
        PL.closeM(); PL.render();
        PL.toast(t('Access updated'), r.removed.length ? t('{list} got a new key.', { list: r.removed.map(s => t(SECTION_LABEL[s])).join(', ') }) : t('Keys handed over.'));
      }
      if (b.dataset.l === 'rmMember') {
        PL.openM(`<h2>Remove ${esc(b.dataset.n)}?</h2><p>They'll lose access to ${esc(C.name)}'s care info in Porchlight.</p><div class="acts"><button data-a="close">Keep</button><button class="pri" data-l="rmMemberOk" data-u="${esc(b.dataset.u)}">Remove</button></div>`);
      }
      if (b.dataset.l === 'rmMemberOk') {
        const had = e.circle.members.find(x => x.userId === b.dataset.u)?.sections || ['core'];
        b.disabled = true; b.textContent = t('Updating keys…');
        await api.raw('DELETE', `/circles/${C.id}/members/${b.dataset.u}`);
        await e.circle.rotate(had); // everything they could see gets a new key
        PL.closeM(); await e.circle.refresh(); PL.render();
      }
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
        await keyStore.remove('device:' + user.id).catch(() => {});
        location.href = '/';
      }).catch(err => { b.disabled = false; PL.toast('Not deleted', err.message); });
    }
  });

  function showRecovery(C, code, isNew, upgrade) {
    PL.openM(`<h2>${isNew ? `Save ${esc(C.name)}'s recovery code` : 'Recovery code'}</h2>
      ${upgrade ? `<p><b>${esc(t('Porchlight upgraded how care info is locked: each section now has its own key, so you can choose who sees what. This is a new recovery code; the old one no longer works.'))}</b></p>` : ''}
      <p>This is the only way to unlock ${esc(C.name)}'s care info if everyone on the team loses their devices. Write it down or keep it in a password manager. It only works for owners and caregivers on the team.</p>
      <input id="recCode" readonly value="${esc(code)}" style="font:600 17px/1.4 ui-monospace,monospace;letter-spacing:.04em">
      <div class="acts"><button data-l="copy" data-t="recCode">Copy</button><button class="pri" data-a="close">${isNew ? "I've saved it" : 'Done'}</button></div>`);
  }

  async function createPerson(p) {
    try {
      p.prefs = {};
      const circle = await api.createCircle(p);
      await addEntry(circle); setPeople(); S().cur = circle.id; step = 'app'; PL.tab = 'info';
      PL.render();
      showRecovery(entries.get(circle.id).local, circle.recoveryCode, true);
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
    // Each file gets its own key, kept inside the (encrypted) Documents section.
    async put(C, id, bytes) {
      const fk = await newFileKey();
      await api.raw('PUT', `/circles/${C.id}/docs/${id}`, await encryptFile(fk, bytes, C.id, id));
      return fk;
    },
    async get(C, d) {
      const out = (await api.raw('GET', `/circles/${C.id}/docs/${d.id}`)).out;
      if (d.fk) return decryptFile(d.fk, out, C.id, d.id);
      return decryptBytes(await importKey(d.lk), out, C.id, d.id); // uploaded before version 2
    },
    async del(C, id) { await api.raw('DELETE', `/circles/${C.id}/docs/${id}`); },
    canWrite: C => entries.get(C.id)?.circle.role !== 'viewer',
  };
  // Approving a new device for the same person: a bar on devices they already use.
  const dismissed = new Set(); let devCheck = 0;
  async function checkDevices() {
    if (!user || !api.device || !entries.size || document.hidden) return;
    const pend = (await api.raw('GET', '/devices').catch(() => ({ out: { devices: [] } }))).out.devices
      .filter(d => !d.admitted && d.id !== api.device.id && !dismissed.has(d.id) && d.createdAt > Date.now() / 1000 - 14 * 86400);
    let bar = document.getElementById('devBar');
    if (!pend.length) { if (bar) bar.hidden = true; return; }
    const d = pend[0], code = await deviceCode(d.pubkey);
    if (!bar) { bar = document.createElement('div'); bar.id = 'devBar'; bar.className = 'devbar'; bar.setAttribute('role', 'alertdialog'); bar.setAttribute('aria-labelledby', 'devBarT'); document.body.append(bar); }
    bar.hidden = false;
    bar.innerHTML = `<p id="devBarT"><b>${esc(t('A new device wants to see your care info: {label}', { label: d.label || t('a device') }))}</b></p><p>${esc(t('Approve it only if it shows this code:'))} <span class="devcode">${esc(code)}</span></p>
      <div class="acts"><button data-dev="no" data-id="${esc(d.id)}">${esc(t("That's not me"))}</button><button class="pri" data-dev="yes" data-id="${esc(d.id)}">${esc(t('Approve'))}</button></div>`;
    bar.onclick = async ev => {
      const btn = ev.target.closest('[data-dev]'); if (!btn) return; btn.disabled = true;
      try {
        if (btn.dataset.dev === 'yes') { for (const e of entries.values()) await e.circle.approveDevice(d); PL.toast(t('Approved'), t('That device can now see your care info.')); }
        else { await api.raw('DELETE', `/devices/${d.id}`); PL.toast(t('Blocked'), t('That device was removed.')); }
      } catch (err) { PL.toast(t('That did not work'), err.message); }
      dismissed.add(d.id); bar.hidden = true;
    };
  }
  setInterval(() => { if (++devCheck % 3 === 0) checkDevices(); }, POLL_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkDevices(); });
  // ---------- push notifications ----------
  // Each notification is encrypted here for each browser's own keys; the server only forwards it.
  const targetsCache = new Map(), HELPERS = ['owner', 'caregiver', 'aide'];
  async function targetsFor(C) {
    const c = targetsCache.get(C.id); if (c && Date.now() - c.at < (c.list.length ? 120000 : 10000)) return c.list; // check again soon if nobody had notifications on
    const list = (await api.raw('GET', `/circles/${C.id}/push-targets`)).out.targets;
    targetsCache.set(C.id, { at: Date.now(), list }); return list;
  }
  const pickTargets = (list, to) => list.filter(x => to === 'recipient' ? x.role === 'recipient' : x.userId !== user.id && HELPERS.includes(x.role));
  async function notify(C, to, payload) {
    const e = entries.get(C.id); if (!e || e.circle.role === 'viewer') return;
    const ts = pickTargets(await targetsFor(C), to); if (!ts.length) return;
    const items = [];
    for (const x of ts) items.push({ subId: x.subId, body: await encryptPush(x.p256dh, x.auth, { url: '/', ...payload }) });
    await api.raw('POST', `/circles/${C.id}/push`, { items });
  }
  // Reminders for the next day and a half, encrypted now and sent by the server at the right time.
  // Any team member's device that can write keeps them up to date; each one replaces the whole set.
  async function syncReminders(C) {
    const e = entries.get(C.id); if (!e || e.circle.role === 'viewer' || !e.circle.can('core')) return;
    const ts = await targetsFor(C); if (!ts.length) return;
    const P = e.local, al = P.alerts || {}, now = Date.now(), until = now + 36 * 3600e3, items = [];
    const rec = pickTargets(ts, 'recipient'), team = ts.filter(x => HELPERS.includes(x.role));
    const add = (list, at, tag, payload) => { if (at > now && at < until) for (const x of list) items.push({ x, at, tag, payload: { ...payload, tag } }); };
    for (let d = 0; d < 2; d++) {
      const date = PL.ds(PL.addD(new Date(), d));
      for (const x of PL.doses(date, P)) {
        if (x.st === 'ok' || x.st === 'skip') continue;
        const [h, m] = x.t.split(':').map(Number), due = PL.parseD(date); due.setHours(h, m);
        if (al.med?.push !== false) add(rec, +due, `r:${date}:${x.k}`, { title: `Time for your ${x.m.name}`, body: [x.m.dose, x.m.note].filter(Boolean).join(' · ') });
        add(team, +due + (al.retry || 60) * 60e3, `miss:${date}:${x.k}`, { title: `${P.name}: ${x.m.name} not taken yet`, body: `The ${PL.fmtT(x.t)} dose isn't marked taken. Open Porchlight to check in or mark it.` });
      }
    }
    if (al.appt?.push !== false) for (const a of P.appts || []) {
      if (!a.time) continue;
      const at = PL.parseD(a.date); const [h, m] = a.time.split(':').map(Number); at.setHours(h, m);
      add(rec, +at - (a.remind || 60) * 60e3, `a:${a.id}`, { title: `Coming up: ${a.title}`, body: `${PL.fmtT(a.time)}${a.place ? ' · ' + a.place : ''}` });
    }
    const out = [];
    for (const it of items) out.push({ subId: it.x.subId, fireAt: Math.floor(it.at / 1000), tag: it.tag, body: await encryptPush(it.x.p256dh, it.x.auth, { url: '/', ...it.payload }) });
    await api.raw('POST', `/circles/${C.id}/push`, { items: out, cancel: ['r:', 'miss:', 'a:'] });
  }
  setInterval(() => { for (const e of entries.values()) syncReminders(e.local).catch(() => {}); }, 15 * 60e3);
  const PUSH_KEY = 'pl-push';
  const push = {
    supported: () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window,
    on: () => { try { return !!localStorage.getItem(PUSH_KEY) && Notification.permission === 'granted'; } catch { return false; } },
    blocked: () => 'Notification' in window && Notification.permission === 'denied',
    async enable() {
      if (!push.supported()) throw new Error(t("This browser can't get notifications. On an iPhone or iPad, add Porchlight to your Home Screen first, then open it from there."));
      if ((await Notification.requestPermission()) !== 'granted') throw new Error(t('Notifications are turned off for Porchlight in this browser’s settings.'));
      const reg = await navigator.serviceWorker.register('/sw.js'); await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription() || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64(cfg.vapidPublic) });
      const j = sub.toJSON(), r = (await api.raw('POST', '/push/subscribe', { endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, label: deviceLabel() })).out;
      localStorage.setItem(PUSH_KEY, r.id); targetsCache.clear();
      for (const e of entries.values()) syncReminders(e.local).catch(() => {});
    },
    async disable() {
      const id = localStorage.getItem(PUSH_KEY); localStorage.removeItem(PUSH_KEY);
      const reg = await navigator.serviceWorker.getRegistration(); const sub = await reg?.pushManager.getSubscription(); await sub?.unsubscribe();
      if (id) await api.raw('DELETE', `/push/subscribe/${id}`).catch(() => {});
      targetsCache.clear();
    },
    notify: (C, to, payload) => notify(C, to, payload).catch(() => {}),
    syncReminders: C => syncReminders(C).catch(() => {}),
  };

  const live = { docs, push, can: (C, s) => entries.get(C.id)?.circle.can(s) ?? true, gate: renderGate, beforeRender, teamCard, createPerson, confirmRemove, signOut, changed, _merge: merge3, _entries: entries };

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
