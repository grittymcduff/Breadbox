// Small, rare motion (see MOTION at the top of app.css). Nothing here runs with Reduce Motion on.
//  1. Once a day, the app opens with the breadbox clip: the roll-top lifts and the hearts rise. Tap to skip.
//  2. Tapping "I took it" sends a little heart up from the button.
{
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches || navigator.webdriver;
  const day = new Date().toDateString();
  let seen = '';
  try {
    seen = localStorage.getItem('pl-intro') || '';
  } catch (e) {}
  if (!calm && seen !== day) {
    try {
      localStorage.setItem('pl-intro', day);
    } catch (e) {}
    const ov = document.createElement('div');
    ov.className = 'intro';
    ov.setAttribute('aria-hidden', 'true');
    ov.innerHTML =
      '<div class="introbox"><video src="/img/opening.mp4" poster="/img/opening.jpg" muted playsinline autoplay preload="auto"></video></div><b>Breadbox</b>';
    document.body.appendChild(ov);
    const v = ov.querySelector('video');
    let gone = false;
    const done = () => {
      if (gone) return;
      gone = true;
      ov.classList.add('out');
      setTimeout(() => ov.remove(), 400);
    };
    v.addEventListener('ended', done);
    v.addEventListener('error', done);
    ov.addEventListener('click', done);
    addEventListener('keydown', done, { once: true });
    setTimeout(done, 4200);
    v.play?.()?.catch?.(done);
  }
  document.addEventListener(
    'click',
    e => {
      const b = e.target.closest?.('[data-a="take"]');
      if (!b || calm) return;
      const r = b.getBoundingClientRect(),
        h = document.createElement('div');
      h.className = 'heartfx';
      h.setAttribute('aria-hidden', 'true');
      h.style.left = r.left + r.width / 2 - 22 + 'px';
      h.style.top = r.top - 10 + 'px';
      h.innerHTML =
        '<svg width="44" height="40" viewBox="0 0 24 22"><path d="M12 21C4.5 15.8 2 12.4 2 8.9 2 5.9 4.4 3.6 7.3 3.6c1.9 0 3.6 1 4.7 2.6 1.1-1.6 2.8-2.6 4.7-2.6 2.9 0 5.3 2.3 5.3 5.3 0 3.5-2.5 6.9-10 12.1z" fill="#d9672e" stroke="#4a2e1f" stroke-width="1.4" stroke-linejoin="round"/></svg>';
      document.body.appendChild(h);
      setTimeout(() => h.remove(), 1900);
    },
    true,
  );
}
