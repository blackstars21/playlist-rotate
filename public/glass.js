// Liquid Glass extras the stylesheet cannot do alone. Everything works without them.
(() => {
  const nav = document.querySelector?.('nav');
  if (!nav) return; // test DOM

  // Where the finger is, for the light on a pressed button. Listening to touches also lets iOS show :active.
  document.addEventListener('pointerdown', e => {
    const b = e.target.closest?.('button.glass');
    if (!b) return;
    const r = b.getBoundingClientRect();
    b.style.setProperty('--px', `${e.clientX - r.left}px`);
    b.style.setProperty('--py', `${e.clientY - r.top}px`);
  }, { passive: true });
  document.addEventListener('touchstart', () => {}, { passive: true });

  // The tab capsule stretches while it slides.
  const current = () => [...nav.querySelectorAll('button')].findIndex(b => b.getAttribute('aria-current') === 'page');
  let at = current();
  new MutationObserver(() => {
    const to = current();
    if (to === at) return;
    at = to;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const wide = matchMedia('(min-width: 800px)').matches;
    nav.querySelector(wide ? '.sidedrop' : '.tabdrop')?.animate?.([{ scale: '1' }, { scale: wide ? '.97 1.22' : '1.14 .92', offset: .3 }, { scale: '1' }],
      { duration: 420, easing: 'ease-out' });
  }).observe(nav, { subtree: true, attributeFilter: ['aria-current'] });

  // Edge refraction. Other engines accept url() in backdrop-filter yet draw nothing, so ask for Chromium itself.
  if (!navigator.userAgentData?.brands.some(b => b.brand === 'Chromium') || !window.ResizeObserver) return;
  const BEZEL = 16, SHIFT = 14;

  // Rounded-rect lens: red and green say how far to look inward; the middle stays still.
  function lensMap(w, h, radius) {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d'), img = ctx.createImageData(w, h);
    const r = Math.min(radius, w / 2, h / 2), bezel = Math.min(BEZEL, w / 2, h / 2);
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i += 4) {
        const dx = x + .5 - w / 2, dy = y + .5 - h / 2;
        const qx = Math.abs(dx) - (w / 2 - r), qy = Math.abs(dy) - (h / 2 - r);
        let inside, nx = 0, ny = 0;
        if (qx > 0 && qy > 0) {
          const len = Math.hypot(qx, qy);
          inside = r - len; nx = qx / len; ny = qy / len;
        } else if (qx > qy) { inside = r - qx; nx = 1; } else { inside = r - qy; ny = 1; }
        const bend = Math.max(0, 1 - Math.max(0, inside) / bezel) ** 2;
        img.data[i] = 128 - Math.sign(dx) * nx * bend * 127;
        img.data[i + 1] = 128 - Math.sign(dy) * ny * bend * 127;
        img.data[i + 2] = 128;
        img.data[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return canvas.toDataURL();
  }

  const make = (tag, attrs, ...kids) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const k in attrs) node.setAttribute(k, attrs[k]);
    node.append(...kids);
    return node;
  };
  const defs = make('svg', { class: 'sprite', 'aria-hidden': 'true' });
  document.body.append(defs);

  // Three surfaces only: tab bar, message pill, sidebar. A map is redrawn only when its size changes.
  const lenses = new Map([[nav, 'lens-tabs'], [document.getElementById('toast'), 'lens-pill'], [document.querySelector('.side'), 'lens-side']]);
  const sizes = new Map();
  const observer = new ResizeObserver(entries => {
    for (const { target } of entries) {
      const w = target.offsetWidth, h = target.offsetHeight, size = `${w}x${h}`;
      if (sizes.get(target) === size) continue;
      sizes.set(target, size);
      if (!w || !h) continue; // hidden: keep the last map
      const id = lenses.get(target), box = { x: 0, y: 0, width: w, height: h };
      const filter = make('filter', { id, ...box, filterUnits: 'userSpaceOnUse', 'color-interpolation-filters': 'sRGB' },
        make('feImage', { ...box, href: lensMap(w, h, parseFloat(getComputedStyle(target).borderTopLeftRadius) || 0), result: 'map' }),
        make('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: SHIFT * 2, xChannelSelector: 'R', yChannelSelector: 'G' }));
      document.getElementById(id)?.remove();
      defs.append(filter);
      target.style.setProperty('--lens', `url(#${id})`);
    }
  });
  for (const el of lenses.keys()) observer.observe(el);
  document.documentElement.classList.add('lens');
})();
