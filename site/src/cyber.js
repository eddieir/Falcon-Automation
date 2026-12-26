// Cyber Layer first screen: atmosphere canvas and the one-shot entrance.
{
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Atmosphere: a page drawn as stacked layers. A red reticle hovers two look-alike
  // controls, passes them, and locks onto the one with matching evidence. Loops every 9s.
  function atmosphere(canvas, opts) {
    const ctx = canvas.getContext('2d');
    let w = 0, h = 0, dpr = 1;
    const size = () => { dpr = Math.min(devicePixelRatio || 1, 2); w = canvas.clientWidth; h = canvas.clientHeight; canvas.width = w * dpr; canvas.height = h * dpr; };
    const ro = new ResizeObserver(() => { size(); if (reduce) draw(5200); }); ro.observe(canvas);
    size();
    const iso = (x, y, z, cx, cy, k) => [cx + (x - y) * 0.866 * k, cy + (x + y) * 0.5 * k - z * k];
    const ease = (t) => t < 0 ? 0 : t > 1 ? 1 : t * t * (3 - 2 * t);
    const lerp = (a, b, t) => a + (b - a) * t;
    // elements on the top layer: [x, y, w, d], two look-alikes and one target
    const els = [[20, 18, 36, 12], [20, 40, 36, 12], [70, 18, 30, 12], [70, 40, 30, 12], [20, 66, 80, 10], [20, 82, 50, 8]];
    const A = 2, B = 3, T = 0; // look-alikes A,B; true target T
    let pattern;
    const grain = document.createElement('canvas'); grain.width = grain.height = 128;
    { const g = grain.getContext('2d'), d = g.createImageData(128, 128); for (let i = 0; i < d.data.length; i += 4) { const v = Math.random() * 255; d.data[i] = d.data[i + 1] = d.data[i + 2] = v; d.data[i + 3] = 14; } g.putImageData(d, 0, 0); }
    function draw(ms) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
      const portrait = h > w * 1.05;
      const k = (portrait ? Math.min(w * .8 / 190, h * .42 / 220) : Math.min(w * .4 / 190, h * .64 / 220)) * (opts.scale || 1);
      const topY = portrait ? h * .1 : h * .21;
      const cx = (portrait ? w * .55 : w * .745) - 8.66 * k, cy = topY + 40 * k;
      const midY = cy + 70 * k;
      const t = (ms % 9000) / 1000;
      // glow wash behind the stack, red and low
      const gr = ctx.createRadialGradient(cx + 10 * k, midY, 0, cx + 10 * k, midY, 160 * k);
      gr.addColorStop(0, 'rgba(200,27,28,.3)'); gr.addColorStop(.5, 'rgba(120,14,15,.1)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = gr; ctx.fillRect(0, 0, w, h);
      const layers = 6;
      for (let L = 0; L < layers; L++) {
        const lift = L * 22 + Math.sin(ms / 1400 + L * .7) * 1.6;
        const p = (x, y) => iso(x, y, lift, cx, cy + 70 * k, k);
        const corners = [p(0, 0), p(120, 0), p(120, 100), p(0, 100)];
        ctx.beginPath(); corners.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.closePath();
        const top = L === layers - 1;
        ctx.fillStyle = top ? 'rgba(18,18,18,.92)' : `rgba(10,10,10,${.55 + L * .05})`; ctx.fill();
        ctx.strokeStyle = `rgba(255,255,255,${top ? .45 : .1 + L * .045})`; ctx.lineWidth = 1; ctx.stroke();
        if (!top) {
          // faint rows on lower layers: the page's lower DOM levels
          ctx.strokeStyle = 'rgba(255,255,255,.05)';
          for (let r = 12; r < 100; r += 14) { const [a1, b1] = p(8, r), [a2, b2] = p(112, r); ctx.beginPath(); ctx.moveTo(a1, b1); ctx.lineTo(a2, b2); ctx.stroke(); }
          continue;
        }
        // scan line sweeping the top layer
        const sy = ((ms / 30) % 140) - 20;
        if (sy > 0 && sy < 100) { const [a1, b1] = p(0, sy), [a2, b2] = p(120, sy); ctx.strokeStyle = 'rgba(255,255,255,.16)'; ctx.beginPath(); ctx.moveTo(a1, b1); ctx.lineTo(a2, b2); ctx.stroke(); }
        // reticle path: A -> B (hesitate, refuse) -> T (lock)
        const ctr = (i) => [els[i][0] + els[i][2] / 2, els[i][1] + els[i][3] / 2];
        let rx, ry, lock = 0, tie = 0;
        const [ax, ay] = ctr(A), [bx, by] = ctr(B), [tx, ty] = ctr(T);
        if (t < 1.4) { const e = ease(t / 1.4); rx = lerp(60, ax, e); ry = lerp(110, ay, e); }
        else if (t < 3.2) { const e = ease((t - 1.4) / 1.8); rx = lerp(ax, bx, e); ry = lerp(ay, by, e); tie = Math.sin(e * Math.PI); }
        else if (t < 4) { rx = bx; ry = by; tie = 1 - (t - 3.2) / .8; }
        else if (t < 5.2) { const e = ease((t - 4) / 1.2); rx = lerp(bx, tx, e); ry = lerp(by, ty, e); }
        else if (t < 8.2) { rx = tx; ry = ty; lock = ease((t - 5.2) / .5); }
        else { const e = ease((t - 8.2) / .8); rx = lerp(tx, 60, e); ry = lerp(ty, 110, e); lock = 1 - e; }
        els.forEach((el, i) => {
          const [x, y, ew, ed] = el;
          const q = [p(x, y), p(x + ew, y), p(x + ew, y + ed), p(x, y + ed)];
          const raise = i === T ? lock * 4 : (i === A || i === B) ? tie * 2 : 0;
          ctx.beginPath(); q.forEach(([qx, qy], j) => j ? ctx.lineTo(qx, qy - raise * k) : ctx.moveTo(qx, qy - raise * k)); ctx.closePath();
          ctx.fillStyle = i === T && lock > .01 ? `rgba(200,27,28,${.18 + .5 * lock})` : 'rgba(40,40,40,.9)'; ctx.fill();
          ctx.strokeStyle = i === T && lock > .01 ? `rgba(255,90,90,${.5 + .5 * lock})` : (i === A || i === B) && tie > .05 ? `rgba(255,255,255,${.3 + .4 * tie})` : 'rgba(255,255,255,.28)';
          ctx.stroke();
        });
        // reticle
        const [px, py] = p(rx, ry); const lk = lock;
        const r0 = (9 - 3 * lk) * k * .5;
        ctx.strokeStyle = lk > .5 ? '#ff3b3b' : 'rgba(255,255,255,.85)'; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(px, py - lock * 4 * k, r0, 0, Math.PI * 2); ctx.stroke();
        ctx.beginPath(); [[0, -1], [1, 0], [0, 1], [-1, 0]].forEach(([dx, dy]) => { ctx.moveTo(px + dx * r0 * 1.2, py - lock * 4 * k + dy * r0 * 1.2); ctx.lineTo(px + dx * r0 * 1.9, py - lock * 4 * k + dy * r0 * 1.9); }); ctx.stroke();
        // vertical beam from the locked element down through the layers
        if (lock > .02) { const g2 = ctx.createLinearGradient(0, py, 0, py + 90 * k); g2.addColorStop(0, `rgba(200,27,28,${.55 * lock})`); g2.addColorStop(1, 'rgba(200,27,28,0)'); ctx.fillStyle = g2; ctx.fillRect(px - .75, py, 1.5, 90 * k); }
        ctx.lineWidth = 1;
      }
      ctx.globalCompositeOperation = 'lighter'; ctx.fillStyle = (pattern ||= ctx.createPattern(grain, 'repeat')); ctx.fillRect(0, 0, w, h); ctx.globalCompositeOperation = 'source-over';
      // left fade so type sits on clean black
      if (!opts.noFade && w > h) { const f = ctx.createLinearGradient(0, 0, w * .62, 0); f.addColorStop(0, '#000'); f.addColorStop(.55, 'rgba(0,0,0,.85)'); f.addColorStop(1, 'rgba(0,0,0,0)'); ctx.fillStyle = f; ctx.fillRect(0, 0, w * .62, h); }
    }
    if (reduce) { draw(5200); return; }
    // Animate only while the canvas is on screen; hidden tabs already pause frames.
    let frame = 0;
    let last = 0; // 30 fps is enough for a slow loop, and halves the cost on 60 Hz screens
    const loop = (ms) => { if (ms - last >= 32) { last = ms; draw(ms); } frame = requestAnimationFrame(loop); };
    new IntersectionObserver(([e]) => {
      cancelAnimationFrame(frame);
      if (e.isIntersecting) frame = requestAnimationFrame(loop);
    }).observe(canvas);
  }
  atmosphere(document.getElementById('atmo'), {});
  atmosphere(document.getElementById('atmo2'), {scale: .8, noFade: true});

  // Entrance, timed per the reference's table
  const root = document.documentElement;
  if (root.classList.contains('intro')) {
    const EXPO = 'cubic-bezier(.16,1,.3,1)', QUINT = 'cubic-bezier(.22,1,.36,1)', QUART = 'cubic-bezier(.25,1,.5,1)', TYPE = 'cubic-bezier(.22,.85,.24,1)';
    const m = innerWidth < 600 ? .86 : 1;
    const anims = [];
    const q = (s) => [...document.querySelectorAll(s)].filter((el) => el.offsetParent !== null || getComputedStyle(el).position === 'fixed');
    const run = (sel, kf, t, dur, ease, stagger = 0) => q(sel).forEach((el, i) => anims.push(el.animate(kf, {delay: (t + i * stagger) * 1000 * m, duration: dur * 1000 * m, easing: ease, fill: 'both'})));
    let started = false;
    const start = () => {
      if (started) return; started = true;
      requestAnimationFrame(() => {
        const y = (n) => `calc(${n} * var(--s))`;
        run('.logo', [{opacity: 0, transform: 'scale(.9)'}, {opacity: 1, transform: 'none'}], 0, .7, EXPO);
        run('nav > *', [{opacity: 0, transform: `translateY(${y(7)})`}, {opacity: 1, transform: 'none'}], .12, .62, QUINT, .055);
        run('.burger', [{opacity: 0}, {opacity: 1}], .18, .55, QUART);
        run('.btn-top', [{clipPath: 'inset(0 100% 0 0)'}, {clipPath: 'inset(0 0 0 0)'}], .28, .66, EXPO);
        run('h1 .ln > span', [{transform: 'translateY(120%)'}, {transform: 'none'}], .34, .98, TYPE, .09);
        run('.sub', [{opacity: 0, transform: `translateY(${y(14)})`}, {opacity: 1, transform: 'none'}], .74, .72, QUINT);
        run('.btn-cta', [{clipPath: 'inset(0 100% 0 0)'}, {clipPath: 'inset(0 0 0 0)'}], .9, .7, EXPO);
        run('.rule', [{transform: 'scaleY(0)'}, {transform: 'none'}], .98, .6, QUART, .07);
        run('.st b', [{opacity: 0, transform: `translateY(${y(12)})`}, {opacity: 1, transform: 'none'}], 1.04, .66, QUINT, .085);
        run('.st em', [{opacity: 0, transform: `translateY(${y(10)})`}, {opacity: 1, transform: 'none'}], 1.1, .62, QUINT, .085);
        run('.foot', [{opacity: 0}, {opacity: 1}], 1.3, .6, QUINT);
        run('.cue', [{opacity: 0}, {opacity: 1}], 1.4, .6, QUINT);
        let done = false;
        const finish = () => { if (done) return; done = true; root.classList.remove('intro'); anims.forEach((a) => a.cancel()); };
        Promise.all(anims.map((a) => a.finished)).then(finish, finish);
        setTimeout(finish, 4000);
      });
    };
    (document.fonts ? document.fonts.ready : Promise.resolve()).then(start);
    setTimeout(start, 1000);
  }
}
