const CDN = 'https://cdn.jsdelivr.net/npm/simple-icons@13.21.0/icons/';
const STACK = [
  { slug: 'react', name: 'React', color: '#61DAFB', src: 'package.json' },
  { slug: 'typescript', name: 'TypeScript', color: '#3178C6', src: 'tsconfig.json' },
  { slug: 'rust', name: 'Rust', color: '#000000', src: 'Cargo.toml' },
  { slug: 'tauri', name: 'Tauri', color: '#24C8DB', src: 'src-tauri/tauri.conf.json' },
  { slug: 'cloudflare', name: 'Cloudflare', color: '#F38020', src: 'wrangler.toml' },
  { slug: 'docker', name: 'Docker', color: '#2496ED', src: 'Dockerfile' },
  { slug: 'postgresql', name: 'Postgres', color: '#4169E1', src: 'docker-compose.yml' },
];
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const tip = document.getElementById('tip');

// Ícone monocromático via mask; cor da marca no hover
function orb(s) {
  const el = document.createElement('div');
  el.className = 'orb';
  el.innerHTML = `<img alt="${s.name}" src="${CDN + s.slug}.svg">`;
  const img = el.firstChild;
  el.addEventListener('mouseenter', () => {
    img.style.filter = `drop-shadow(0 0 0 ${s.color})`;
    img.src = `${CDN + s.slug}.svg`;
    // simple-icons serve SVG preto; colorimos via CSS mask
    img.style.display = 'none';
    el.style.setProperty('--c', s.color);
    el.insertAdjacentHTML('beforeend', `<span class="tint" style="width:18px;height:18px;background:${s.color};-webkit-mask:url(${CDN + s.slug}.svg) center/contain no-repeat;mask:url(${CDN + s.slug}.svg) center/contain no-repeat"></span>`);
    tip.innerHTML = `${s.name}<small>${s.src}</small>`;
    tip.classList.add('show');
  });
  el.addEventListener('mousemove', e => { tip.style.left = e.clientX + 14 + 'px'; tip.style.top = e.clientY + 14 + 'px'; });
  el.addEventListener('mouseleave', () => {
    el.querySelector('.tint')?.remove(); img.style.display = ''; img.style.filter = '';
    tip.classList.remove('show');
  });
  return el;
}

// Órbita
const orbit = document.getElementById('orbit');
const orbs = STACK.map(s => { const o = orb(s); orbit.appendChild(o); return o; });
let angle = 0, paused = false;
orbit.addEventListener('mouseover', () => paused = true);
orbit.addEventListener('mouseout', () => paused = false);
function tick() {
  if (!paused && !reduced.matches) angle += 0.0012;
  orbs.forEach((o, i) => {
    const a = angle + (i / orbs.length) * Math.PI * 2;
    const x = Math.cos(a) * 200, y = Math.sin(a) * 150;
    o.style.transform = `translate(${x}px, ${y}px)`;
    o.style.zIndex = y > 0 ? 3 : 1;
    o.style.opacity = 0.75 + 0.25 * Math.sin(a);
  });
  requestAnimationFrame(tick);
}
tick();

// Mascote inclina na direção do cursor (transform no conjunto)
const mascot = document.getElementById('mascot');
addEventListener('mousemove', e => {
  if (reduced.matches || document.body.dataset.view !== 'home') return;
  const r = mascot.getBoundingClientRect();
  const dx = (e.clientX - (r.left + r.width / 2)) / innerWidth;
  const dy = (e.clientY - (r.top + r.height / 2)) / innerHeight;
  mascot.style.transform = `perspective(600px) rotateY(${dx * 14}deg) rotateX(${-dy * 10}deg) translate(${dx * 10}px, ${dy * 6}px)`;
});
document.addEventListener('mouseleave', () => mascot.style.transform = '');

// Árvore de arquivos
const TREE = [
  { n: 'src', c: [{ n: 'auth', c: [{ n: 'login.ts', editing: true }, { n: 'session.ts' }] }, { n: 'main.tsx' }] },
  { n: 'components', c: [{ n: 'Button.tsx' }, { n: 'LoginForm.tsx' }] },
  { n: 'lib', c: [{ n: 'validate.ts' }] },
  { n: 'index.ts' }, { n: 'package.json' }, { n: 'README.md' },
];
const I = {
  caret: '<svg class="caret" viewBox="0 0 20 20"><path d="M8 5l5 5-5 5"/></svg>',
  folder: '<svg class="ficon" viewBox="0 0 20 20"><path d="M2.5 6a2 2 0 0 1 2-2h3.2l1.6 1.8h6.2a2 2 0 0 1 2 2V14a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2z"/></svg>',
  json: '<span class="ts">{ }</span>',
  ts: '<span class="ts">TS</span>',
  file: '<svg class="ficon" viewBox="0 0 20 20"><path d="M5 2.5h6.5L15 6v11.5H5z"/><path d="M11.5 2.5V6H15"/></svg>',
};
function fileIcon(n) { return /\.tsx?$/.test(n) ? I.ts : n.endsWith('.json') ? I.json : I.file; }
function build(items) {
  const ul = document.createElement('ul'); const wrap = document.createElement('div'); ul.appendChild(wrap);
  items.forEach(it => {
    const li = document.createElement('li');
    if (it.editing) li.className = 'editing';
    const b = document.createElement('button'); b.className = 'press';
    b.innerHTML = it.c ? I.caret + I.folder + `<span>${it.n}</span>` : `<span class="spacer"></span>${fileIcon(it.n)}<span>${it.n}</span>`;
    li.appendChild(b);
    if (it.c) { li.appendChild(build(it.c)); b.onclick = () => li.classList.toggle('open'); }
    wrap.appendChild(li);
  });
  return ul;
}
document.getElementById('tree').appendChild(build(TREE));

// Stack bar na vista de conversa (Cloudflare acesa = sendo tocada)
const bar = document.getElementById('stackbar');
STACK.forEach(s => { const o = orb(s); if (s.slug === 'cloudflare') o.classList.add('lit'); bar.appendChild(o); });

// Toggle de vistas
document.getElementById('composer').addEventListener('submit', e => {
  e.preventDefault();
  const v = document.getElementById('ask').value.trim();
  if (v) document.getElementById('user-msg').textContent = v;
  go('chat');
});
document.getElementById('back').onclick = () => go('home');
function go(view) {
  const swap = () => { document.body.dataset.view = view; };
  document.startViewTransition && !reduced.matches ? document.startViewTransition(swap) : swap();
}
