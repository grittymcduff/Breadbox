// The simple screen for the person being cared for.
// Plain script: shares top-level names with the other files in js/ui, loaded in order by index.html.
/* ---------- parent ---------- */
function rParent() {
  const now = new Date(),
    d = doses(today),
    pend = C.msgs.filter(m => !fromKid(m) && !m.ack),
    sched = C.appts.filter(a => a.date === today).sort((a, b) => a.time.localeCompare(b.time));
  const nx = upcoming().find(a => parseD(a.date).setHours(...a.time.split(':').map(Number)) > now);
  const h = now.getHours(),
    greet = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  return `<div class="phead"><div><h1>${greet}, ${esc(C.name)}</h1><div style="font-size:1.1em">${now.toLocaleDateString(LOC(), { weekday: 'long', month: 'long', day: 'numeric' })}</div></div>
  <div style="text-align:end"><div class="clock">${fmtT(pad(h) + ':' + pad(now.getMinutes()))}</div><div class="size" role="group" aria-label="Text size">${[
    [1, 'A'],
    [1.2, 'A+'],
    [1.4, 'A++'],
  ]
    .map(([z, l]) => `<button data-a="zoom" data-z="${z}" aria-pressed="${zoom === z}">${l}</button>`)
    .join('')}</div></div></div>
  ${pend
    .map(m => {
      const ph = IS_PHONE ? telNum(phoneFor(m.from)) : '';
      return `<div class="note"><b>Message from ${esc(m.from)}</b><p>${esc(m.text)}</p>
    <div class="nacts">${ph ? `<a class="big callb" href="tel:${esc(ph)}"><svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M6.6 10.8a15.2 15.2 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25c1.1.37 2.3.57 3.6.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.3.2 2.5.57 3.6a1 1 0 0 1-.25 1z"/></svg>Call ${esc(m.from)}</a><a class="big callb" href="sms:${esc(ph)}"><svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2z"/></svg>Text ${esc(m.from)}</a>` : ''}<button class="big pri" data-a="ack" data-id="${m.id}">Got it</button></div></div>`;
    })
    .join('')}
  ${(() => {
    const tev = eventsOn(today),
      hu = headsUps();
    if (!tev.length && !hu.length) return '';
    return `<div class="soon"><h2>Coming up soon</h2>${tev.map(e => `<div class="it"><span class="today-ev">Today: ${esc(e.title)}</span></div>`).join('')}
    ${hu.map(({ e, n, dt }) => `<div class="it"><b>${esc(e.title)}</b><span class="when muted">${esc(dayLbl(n))}, ${inTxt(dt)}</span><p>${esc(e.task)}${EV[e.type]?.mail ? ` <b>Mail by ${esc(dayLbl(mailBy(n)))}.</b>` : ''}</p><button class="big evb" data-a="evDone" data-id="${e.id}" data-n="${n}">Done</button></div>`).join('')}</div>`;
  })()}
  ${nx ? `<div class="next"><small>Next appointment</small><h2>${esc(nx.title)}</h2><div>${esc(dayLbl(nx.date))} at ${fmtT(nx.time)}</div><div style="opacity:.9">${esc(nx.place)}</div>${nx.notes ? `<div style="margin-top:.5em;font-weight:700">${esc(nx.notes)}</div>` : ''}</div>` : ''}
  <div class="pcard"${d.length ? '' : ' hidden'}><h2>Your medicines today</h2>${d
    .map(
      x => `<div class="dose"><div><b>${esc(x.m.name)}</b><span class="when">${fmtT(x.t)} · ${esc(x.m.note || x.m.dose)}</span></div>
  ${x.st === 'ok' ? `<div class="done">✓ Taken at ${fmtT(pad(new Date(x.at).getHours()) + ':' + pad(new Date(x.at).getMinutes()))}<br><button class="ghost" data-a="untake" data-k="${x.k}">Undo</button></div>` : `<button class="big took" data-a="take" data-k="${x.k}">I took it</button>`}</div>`,
    )
    .join('')}</div>
  <div class="pcard"><h2>Today's plans</h2>${sched.length ? sched.map(a => `<div class="sch"><span class="t">${fmtT(a.time)}</span><span><b>${esc(a.title)}</b><br><span class="muted">${esc(a.place)}</span></span></div>`).join('') : '<p class="muted">Nothing planned. Enjoy your day.</p>'}</div>
  <div${C.contacts.some(c => c.phone) ? '' : ' hidden'}><h2 style="font-size:1.25em;margin-bottom:12px">Call someone</h2><div class="calls">${C.contacts
    .filter(c => c.phone)
    .slice(0, 4)
    .map(
      c =>
        `<a href="tel:${esc(c.phone.replace(/[^\d+]/g, ''))}"><b>${esc(c.name)}</b><span>${esc(c.role)}</span><span style="display:block;white-space:nowrap;color:var(--ink);font-weight:700">${esc(c.phone)}</span></a>`,
    )
    .join('')}</div></div>
  ${recipientPlans()}${lockLine()}`;
}
