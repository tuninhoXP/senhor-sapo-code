// Senhor Sapo Code — UI. JS puro, sem framework.
// Tudo que aparece vem de eventos reais: do claude (`agent`), do disco (`fs`) e dos processos (`task`).

const T = window.__TAURI__;
if (T) document.documentElement.classList.add('tauri');
const invoke = (cmd, args) => T ? T.core.invoke(cmd, args) : Promise.reject(new Error('Abra pelo app Senhor Sapo Code'));
const listen = (ev, fn) => T && T.event.listen(ev, e => fn(e.payload));

const $ = s => document.querySelector(s);
const h = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

const S = {
  root: null, tree: [], git: null, stack: [], dev: null, deploy: null,
  view: 'idle', manual: false,
  agent: 'sleeping', models: [], model: null, commands: [],
  tools: new Map(),          // tool_use_id -> {name, input, kind, ref}
  files: new Map(),          // caminho relativo -> {op, at}
  todos: [],
  decisions: [], history: [],
  arch: null, msgs: [], tasks: {}, turn: null,
};
let COLORS = {};
fetch('icons/colors.json').then(r => r.json()).then(c => { COLORS = c; render('idle'); }).catch(() => {});

// ---------- render em lote (1x por frame) ----------
const dirty = new Set();
let raf = 0;
function render(...parts) {
  parts.forEach(p => dirty.add(p));
  if (!raf) raf = requestAnimationFrame(() => {
    raf = 0;
    const d = [...dirty]; dirty.clear();
    for (const p of d) R[p]?.();
  });
}

// ---------- caminhos ----------
const MODULE_ROOTS = ['src', 'crates', 'apps', 'packages', 'app', 'lib', 'libs', 'services'];
function rel(p) {
  if (!p || !S.root) return p || '';
  return p.startsWith(S.root + '/') ? p.slice(S.root.length + 1) : p;
}
function moduleOf(path) {
  const parts = path.split('/');
  if (parts.length <= 1) return '(raiz)';
  if (parts.length === 2) return parts[0];
  return MODULE_ROOTS.includes(parts[0]) ? parts[0] + '/' + parts[1] : parts[0];
}

// ---------- estados (Idle / Building / Architecture / Decision) ----------
const VIEWS = ['idle', 'building', 'architecture', 'decision'];
let prevView = 'idle';
function go(view, manual = true) {
  if (view === S.view) return;
  if (S.view === 'file') { S.file = null; document.querySelector('.row.sel')?.classList.remove('sel'); }
  S.view = view; if (manual) S.manual = true;
  // Troca instantânea: sem foto da página (view transition) nem animação de entrada.
  document.body.dataset.view = view; render('seg', view);
  // A arquitetura só é recalculada quando o projeto muda (abrir, fim de turno, arquivos novos),
  // nunca na troca de aba.
  if (view === 'architecture') { if (!S.arch) archSync(); render('arch'); }
  if (view === 'building') render('building');
}
$('#seg').addEventListener('click', e => { const v = e.target.closest('button')?.dataset.v; if (v) go(v); });
addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && /^[1-4]$/.test(e.key)) { e.preventDefault(); go(VIEWS[+e.key - 1]); }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(''); }
  if (e.key === 'Escape') { if (S.view === 'file' && !document.querySelector('#palette:not(.hidden), #sheet:not(.hidden)')) go(prevView); closeOverlays(); }
});

const R = {};
R.seg = () => {
  document.querySelectorAll('#seg button').forEach(b => b.classList.toggle('on', b.dataset.v === S.view));
  const on = $(`#seg button[data-v="${S.view}"]`), pill = $('#segpill');
  pill.style.opacity = on ? 1 : 0;
  if (on) { pill.style.left = on.offsetLeft + 'px'; pill.style.width = on.offsetWidth + 'px'; }
  $('#dbadge').classList.toggle('on', S.decisions.length > 0);
};

// ---------- projeto ----------
async function openProject(path) {
  if (!path) {
    if (!T) return toast('Abra pelo app Senhor Sapo Code');
    path = await T.dialog.open({ directory: true, title: 'Abrir projeto' });
    if (!path) return;
  }
  try {
    const p = await invoke('open_project', { path });
    Object.assign(S, { root: p.root, tree: p.tree, git: p.git, stack: p.stack, dev: p.dev, deploy: p.deploy, arch: null,
      files: new Map(), turn: newTurn(), todos: [], decisions: [], msgs: [] });
    Gb.fitted = Ga.fitted = false;
    store.set('last-project', p.root);
    $('#pname').textContent = p.name;
    $('#convo-list').replaceChildren(); $('#convo').classList.add('empty'); live = null; botBody = null;
    render('tree', 'git', 'idle', 'building', 'decision', 'seg');
    archSync();
  } catch (e) { toast(String(e)); }
}
$('#open').onclick = () => openProject();

// ---------- árvore + git ----------
const ICON = {
  caret: '<svg class="caret" viewBox="0 0 20 20"><path d="M8 5l5 5-5 5"/></svg>',
  folder: '<svg class="fi" viewBox="0 0 20 20"><path d="M2.5 6a2 2 0 0 1 2-2h3.2l1.6 1.8h6.2a2 2 0 0 1 2 2V14a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2z"/></svg>',
  file: '<svg class="fi" viewBox="0 0 20 20"><path d="M5 2.5h6.5L15 6v11.5H5z"/><path d="M11.5 2.5V6H15"/></svg>',
};
const openDirs = new Set(JSON.parse(store.get('open-dirs') || '[]'));
let childrenOf = new Map(); // dir -> [entries]
const rowEls = new Map();   // path -> .row

R.tree = () => {
  childrenOf = new Map([['', []]]);
  for (const e of S.tree) {
    const parent = e.path.includes('/') ? e.path.slice(0, e.path.lastIndexOf('/')) : '';
    if (!childrenOf.has(parent)) childrenOf.set(parent, []);
    childrenOf.get(parent).push(e);
  }
  for (const list of childrenOf.values()) list.sort((a, b) => (b.dir - a.dir) || a.path.localeCompare(b.path));
  rowEls.clear();
  const root = $('#tree'); root.replaceChildren(buildList(''));
  render('git');
};
// Só renderiza os filhos de pastas abertas: árvores enormes continuam leves.
function buildList(dir) {
  const ul = h('ul');
  for (const e of childrenOf.get(dir) || []) {
    const li = h('li'); const name = e.path.slice(e.path.lastIndexOf('/') + 1);
    const row = h('button', 'row press', (e.dir ? ICON.caret + ICON.folder : '<span class="sp"></span>' + ICON.file) + `<span class="name">${esc(name)}</span><span class="stat"></span>`);
    row.dataset.path = e.path; rowEls.set(e.path, row); li.append(row);
    if (e.dir) {
      if (openDirs.has(e.path)) { li.classList.add('open'); li.append(buildList(e.path)); }
      row.onclick = () => {
        if (li.classList.toggle('open')) { openDirs.add(e.path); li.append(buildList(e.path)); render('git'); }
        else { openDirs.delete(e.path); li.querySelector('ul')?.remove(); }
        store.set('open-dirs', JSON.stringify([...openDirs]));
      };
    } else row.onclick = () => openFile(e.path);
    ul.append(li);
  }
  return ul;
}
R.git = () => {
  const files = S.git?.files || {};
  const dirStat = new Map();
  for (const [p, f] of Object.entries(files)) {
    let d = p; while (d.includes('/')) { d = d.slice(0, d.lastIndexOf('/')); const s = dirStat.get(d) || { a: 0, d: 0 }; s.a += f.added; s.d += f.deleted; dirStat.set(d, s); }
  }
  for (const [p, row] of rowEls) {
    const f = files[p], ds = dirStat.get(p), stat = row.querySelector('.stat');
    row.className = 'row press' + (f ? ' git-' + ({ '?': 'untracked', A: 'untracked', D: 'deleted' }[f.status] || 'modified') : ds ? ' git-dir' : '') + (S.files.has(p) && S.files.get(p).op !== 'read' ? ' agent' : '');
    const s = f || (ds && { added: ds.a, deleted: ds.d });
    stat.innerHTML = s ? (s.added ? `<span class="a">+${s.added}</span>` : '') + (s.deleted ? `<span class="d">−${s.deleted}</span>` : '') : '';
  }
  const n = Object.keys(files).length;
  $('#n-changes').textContent = n || '';
  $('#n-ahead').textContent = S.git?.ahead || '';
  $('#branch').textContent = S.git?.branch || '';
  $('#a-commit').disabled = !n; $('#a-push').disabled = !S.git?.branch;
  $('#a-dev').disabled = !S.dev; $('#a-deploy').disabled = !S.deploy;
  $('#a-dev').title = S.dev ? `Servidor local: ${S.dev.label}` : 'Nenhum servidor detectado';
  $('#a-deploy').title = S.deploy ? `Deploy: ${S.deploy.label}` : 'Nenhum deploy detectado';
};
function focusFile(path) {
  const b = blockOfFile(path); if (!b) return;
  if (S.view !== 'architecture' && S.view !== 'building') go('architecture');
  (S.view === 'building' ? Gb : Ga).select(b.id);
}

listen('fs', ({ paths, git }) => {
  S.git = git; render('git');
  const known = new Set(S.tree.map(e => e.path));
  if (paths.some(p => p.path.startsWith('.sapo/'))) archLoad();
  if (S.file && paths.some(p => p.path === S.file)) openFile(S.file, true);
  const structural = paths.some(p => !p.path.startsWith('.sapo/') && (!p.exists || (p.path && !known.has(p.path)) || p.path === ''));
  if (structural) { refreshTree(); archSyncSoon(); }
});
let treeTimer = 0;
function refreshTree() { clearTimeout(treeTimer); treeTimer = setTimeout(async () => { S.tree = await invoke('refresh_tree'); render('tree'); }, 250); }

// ---------- Idle: mascote + stack real em órbita ----------
const iconUrl = slug => `icons/${slug}.svg`;
const darkMQ = matchMedia('(prefers-color-scheme: dark)');
// Cor da marca legível nos dois temas: marcas pretas viram a cor do texto.
function readable(hex) {
  if (!hex) return 'var(--fg-2)';
  const n = parseInt(hex.slice(1), 16), l = (0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
  return (darkMQ.matches ? l < .28 : l > .9) ? 'var(--fg)' : hex;
}
// Stack detectada nos manifestos: ícones fixos na sidebar. Acendem quando o agente mexe no manifesto.
function stackIcon(t) {
  const el = h('button', 'chip-ico press', `<span class="ico"></span>`);
  el.style.setProperty('--m', `url(${iconUrl(t.icon)})`);
  el.style.setProperty('--c', readable(COLORS[t.icon]));
  el.dataset.icon = t.icon; el.setAttribute('aria-label', `${t.name} (${t.source})`);
  el.onmouseenter = e => tipShow(e, `${esc(t.name)}<small>${esc(t.source)} · ${t.kind === 'infra' ? 'infra' : 'stack'}</small>`);
  el.onmousemove = tipMove; el.onmouseleave = tipHide;
  el.onclick = () => { tipHide(); if (S.tree.some(e => e.path === t.source)) openFile(t.source); };
  return el;
}
let stackKey = '';
R.idle = () => {
  const key = S.stack.map(t => t.icon).join() + '|' + Object.keys(COLORS).length;
  if (key !== stackKey) { stackKey = key; $('#stackbar').replaceChildren(...S.stack.map(stackIcon)); }
  $('#idle-hint').textContent = !S.root ? 'Abra um projeto para começar.' : '';
  litOrbs();
};
const mascot = $('#mascot');
let lastMouse = null, mouseRaf = 0;
addEventListener('mousemove', e => {
  if (reduced.matches || S.view !== 'idle') return;
  lastMouse = e;
  if (mouseRaf) return;
  mouseRaf = requestAnimationFrame(() => {
    mouseRaf = 0;
    const r = mascot.getBoundingClientRect();
    const dx = (lastMouse.clientX - (r.left + r.width / 2)) / innerWidth, dy = (lastMouse.clientY - (r.top + r.height / 2)) / innerHeight;
    mascot.style.transform = `perspective(600px) rotateY(${dx * 14}deg) rotateX(${-dy * 10}deg) translate(${dx * 10}px, ${dy * 6}px)`;
  });
}, { passive: true });
function cheer() { const m = $('#mascot-img'); m.classList.remove('cheer'); void m.offsetWidth; m.classList.add('cheer'); setTimeout(() => m.classList.remove('cheer'), 1000); }
// Ícone da stack acende quando o agente mexe no manifesto dela.
function litOrbs() {
  const recent = [...S.files].filter(([, f]) => Date.now() - f.at < 15000 && f.op !== 'read').map(([p]) => p);
  for (const el of document.querySelectorAll('#stackbar .chip-ico')) {
    const t = S.stack.find(t => t.icon === el.dataset.icon);
    el.classList.toggle('lit', !!t && recent.includes(t.source));
  }
}

// ---------- mascote personalizável ----------
const savedMascot = store.get('mascot');
if (savedMascot) document.querySelectorAll('#mascot-img').forEach(i => i.src = savedMascot);
$('#customize').onclick = () => $('#mascot-file').click();
$('#mascot-file').onchange = e => {
  const f = e.target.files[0]; if (!f) return;
  if (f.size > 1.5e6) return toast('Imagem grande demais (máx. 1,5 MB)');
  const r = new FileReader();
  r.onload = () => { $('#mascot-img').src = r.result; store.set('mascot', r.result); toast('Mascote atualizado'); };
  r.readAsDataURL(f);
};

// ---------- agente ----------
const AGENT_LABEL = { sleeping: 'dormindo', starting: 'acordando…', ready: 'pronto', working: 'trabalhando' };
function setAgent(s) {
  S.agent = s; document.body.dataset.agent = s;
  $('#astate span').textContent = AGENT_LABEL[s] || s;
  $('#send').innerHTML = s === 'working'
    ? '<svg viewBox="0 0 20 20"><rect x="6" y="6" width="8" height="8" rx="1.5"/></svg>'
    : '<svg viewBox="0 0 20 20"><path d="M10 15V5M5.5 9.5L10 5l4.5 4.5"/></svg>';
}
// ---------- turno atual (recorte do Building) ----------
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|rs|py)$/;
function newTurn() { return { files: new Map(), steps: [], deps: [], tests: [], blocks: new Set(), added: new Set(), reads: new Set(), nreads: 0 }; }
S.turn = newTurn();
const stepOfTool = new Map();

function blockOfFile(path) {
  const bs = S.arch?.blocks || [];
  return bs.find(b => b.files.includes(path)) || bs.find(b => b.id === moduleOf(path)) || null;
}
const blockIdOf = path => blockOfFile(path)?.id || moduleOf(path);
const blockName = id => S.arch?.blocks.find(b => b.id === id)?.name || (id === '(raiz)' ? 'raiz do projeto' : id);
// Mesmas regras do core (arch::kind_of), para blocos que ainda não foram sincronizados.
function kindOf(id) {
  const l = id.split('/').pop().toLowerCase(), has = ws => ws.some(w => l === w || l.startsWith(w) || l.endsWith(w));
  return has(['auth', 'login', 'session', 'identity', 'oauth']) ? 'auth' : has(['api', 'routes', 'router', 'handlers', 'controllers', 'endpoints', 'graphql', 'rpc']) ? 'api'
    : has(['db', 'database', 'models', 'schema', 'migrations', 'prisma', 'drizzle', 'repo', 'store']) ? 'database' : has(['queue', 'jobs', 'workers', 'worker', 'events']) ? 'queue'
    : has(['storage', 'uploads', 'files', 'assets', 'media']) ? 'storage' : has(['components', 'pages', 'views', 'ui', 'web', 'frontend', 'client', 'app', 'hooks']) ? 'frontend'
    : has(['server', 'backend', 'core', 'services', 'service', 'domain']) ? 'backend' : 'module';
}

listen('agent', ev => {
  const { kind, data } = ev;
  if (kind === 'status') { setAgent(data); return render('building'); }
  if (kind === 'error') return toast(data);
  if (kind === 'init') { S.modelId = data.model; return render('model'); }
  if (kind === 'control_response') {
    if (data.request_id === 'sapo-init') {
      S.commands = (data.response?.commands || []).map(c => ({ name: c.name, desc: c.description || '', hint: c.argumentHint || '' }));
      S.models = data.response?.models || [];
    }
    if (data.response?.model) S.modelId = data.response.model;
    return render('model');
  }
  if (kind === 'text_delta') return liveText(data.text);
  if (kind === 'text') return finalText(data.text);
  if (kind === 'tool_use') return onToolUse(data);
  if (kind === 'tool_result') return onToolResult(data);
  if (kind === 'permission') return onPermission(data);
  if (kind === 'result') return endTurn(data);
});

function step(key, label, toolId) {
  const steps = S.turn.steps, last = steps.at(-1);
  let st;
  if (last && last.key === key) { st = last; st.n++; }
  else {
    if (last && last.status === 'running') last.status = last.failed ? 'failed' : 'done';
    st = { key, label, n: 1, status: 'running', failed: false };
    steps.push(st);
  }
  if (toolId) stepOfTool.set(toolId, st);
}

const INSTALL = /\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add)\b|\bcargo\s+add\b|\b(?:pip|pip3|uv\s+pip)\s+install\b|\buv\s+add\b|\bpoetry\s+add\b|\bgo\s+get\b/;
const TEST = /\b(?:vitest|jest|pytest|playwright|mocha)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|\bcargo\s+(?:test|nextest)\b|\bgo\s+test\b/;
function depNames(cmd) {
  const m = cmd.match(INSTALL); if (!m) return [];
  return cmd.slice(m.index + m[0].length).split(/&&|;|\|/)[0].trim().split(/\s+/).filter(t => /^@?[a-z0-9][\w.\/-]*(@[\w.^~-]+)?$/i.test(t)).map(t => t.replace(/(.)@[\^~]?[\d.].*$/, '$1'));
}

function onToolUse({ id, name, input }) {
  const t = { name, input, kind: 'other' };
  const path = rel(input.file_path || input.notebook_path || '');
  if (path) {
    const existed = S.tree.some(e => e.path === path) || S.files.has(path);
    const op = name === 'Write' && !existed ? 'create' : ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'].includes(name) ? 'edit' : 'read';
    const prev = S.files.get(path);
    if (!(prev && prev.op !== 'read' && op === 'read')) S.files.set(path, { op, at: Date.now(), live: op !== 'read' });
    t.kind = 'file'; t.ref = path;
    if (op === 'read') { step('analyze', 'Analisando estrutura existente', id); S.turn.nreads++; if (CODE.test(path)) S.turn.reads.add(blockIdOf(path)); }
    else if (!CODE.test(path)) step('file:' + path, 'Alterando ' + path.slice(path.lastIndexOf('/') + 1), id);
    else {
      const b = blockIdOf(path);
      S.turn.blocks.add(b); S.turn.files.set(path, op);
      const known = S.arch?.blocks.some(x => x.id === b);
      step((op === 'create' && !known ? 'new:' : 'edit:') + b, (op === 'create' && !known ? 'Criando ' : 'Alterando ') + blockName(b), id);
      if (op === 'create') archSyncSoon(1800);
    }
  } else if (name === 'Bash') {
    const cmd = input.command || '';
    if (INSTALL.test(cmd)) { t.kind = 'dep'; t.ref = depNames(cmd).map(n => { let d = S.turn.deps.find(x => x.name === n); if (!d) S.turn.deps.push(d = { name: n }); d.status = 'run'; return d; }); step('deps', 'Instalando dependências', id); }
    else if (TEST.test(cmd)) { t.kind = 'test'; t.ref = { cmd, status: 'run', note: '' }; S.turn.tests.push(t.ref); step('test', 'Executando testes', id); }
    else { const w = cmd.trim().split(/\s+/)[0] || 'comando'; step('cmd:' + w, 'Executando ' + w, id); }
  } else if (['Grep', 'Glob', 'LS'].includes(name)) step('analyze', 'Analisando estrutura existente', id);
  else if (['WebSearch', 'WebFetch'].includes(name)) step('research', 'Pesquisando referências', id);
  else if (['Task', 'Agent'].includes(name)) step('agent', 'Delegando para um subagente', id);
  else if (name === 'AskUserQuestion') step('decision', 'Aguardando sua decisão', id);
  else if (name === 'TodoWrite') S.todos = (input.todos || []).map(x => ({ content: x.content, status: x.status, active: x.activeForm }));
  S.tools.set(id, t);
  if (name !== 'TodoWrite') t.msg = addTool(name, path, input);
  if (!S.manual && S.view === 'idle' && name !== 'AskUserQuestion') go('building', false);
  render('building', 'git', 'arch'); litOrbs();
}

function onToolResult({ tool_use_id, content, is_error }) {
  const t = S.tools.get(tool_use_id); if (!t) return;
  const st = stepOfTool.get(tool_use_id);
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map(c => c.text || '').join('\n') : '';
  if (t.msg) toolDone(t.msg, t.name, typeof content === 'string' ? content : Array.isArray(content) ? content.map(c => c.text || '').join('\n') : '', is_error);
  if (t.kind === 'file') { const f = S.files.get(t.ref); if (f) f.live = false; }
  if (t.kind === 'dep') t.ref.forEach(d => d.status = is_error ? 'fail' : 'ok');
  if (t.kind === 'test') {
    t.ref.status = is_error ? 'fail' : 'ok';
    const pass = text.match(/(\d+)\s+(?:passed|passing|passaram)/i), fail = text.match(/(\d+)\s+(?:failed|failing)/i);
    t.ref.note = [pass && `${pass[1]} ok`, fail && `${fail[1]} falharam`].filter(Boolean).join(' · ');
  }
  if (is_error && st && /^(test|deps|cmd:)/.test(st.key)) st.failed = true;
  render('building', 'arch');
}

function endTurn() {
  setAgent('ready');
  const last = S.turn.steps.at(-1); if (last && last.status === 'running') last.status = last.failed ? 'failed' : 'done';
  S.todos.forEach(t => t.status === 'in_progress' && (t.status = 'completed'));
  for (const f of S.files.values()) f.live = false;
  // Registra no histórico de cada bloco o que mudou neste turno.
  const byBlock = new Map();
  for (const [p, op] of S.turn.files) { const b = blockIdOf(p); if (!byBlock.has(b)) byBlock.set(b, []); byBlock.get(b).push((op === 'create' ? '+' : '~') + p.slice(p.lastIndexOf('/') + 1)); }
  const decisions = S.turn.decisionNotes || [];
  // Sincroniza primeiro: blocos novos só existem na arquitetura depois disso.
  archSync().then(() => {
    const ids = new Set(S.arch?.blocks.map(b => b.id));
    const patches = [...byBlock].filter(([id]) => ids.has(id)).map(([id, fs]) => ({ id, note: `Alterado pelo agente: ${fs.slice(0, 6).join(', ')}${fs.length > 6 ? '…' : ''}` }));
    for (const d of decisions) for (const id of S.turn.blocks) if (ids.has(id)) patches.push({ id, decision: d });
    if (patches.length) invoke('arch_patch', { patches }).then(a => { S.arch = a; render('arch'); }).catch(() => {});
  });
  endLive(); cheer(); render('building');
}

// ---------- arquitetura persistente ----------
let syncTimer = 0, syncing = false;
async function archSync() {
  if (!S.root || syncing) return; syncing = true;
  try {
    const { arch, report } = await invoke('arch_sync');
    S.arch = arch;
    report.added.forEach(id => S.turn.added.add(id));
    render('arch', 'building');
  } catch (e) { toast(String(e)); }
  syncing = false;
}
function archSyncSoon(ms = 2000) { clearTimeout(syncTimer); syncTimer = setTimeout(archSync, ms); }
async function archLoad() {
  try {
    const a = await invoke('arch_load'); if (!a) return;
    const before = new Set((S.arch?.blocks || []).map(b => b.id));
    if (S.agent === 'working') a.blocks.forEach(b => { if (!before.has(b.id)) S.turn.added.add(b.id); });
    S.arch = a; render('arch', 'building');
  } catch {}
}

// ---------- renderizador de grafo compartilhado ----------
const BW = 224, BH = 64;
const KIND = { frontend: 'frontend', backend: 'backend', api: 'API', auth: 'autenticação', database: 'dados', queue: 'fila', storage: 'armazenamento', module: 'módulo', external: 'serviço externo', infra: 'infra' };
const STATUS = { planned: 'planejado', proposed: 'proposto', implemented: 'implementado', missing: 'ausente' };
const PATHS = new Map(); // slug -> d (ícones inline para poder colorir no hover)
async function iconPath(slug) {
  if (PATHS.has(slug)) return PATHS.get(slug);
  const p = fetch(`icons/${slug}.svg`).then(r => r.ok ? r.text() : '').then(t => (t.match(/ d="([^"]+)"/) || [])[1] || '').catch(() => '');
  PATHS.set(slug, p); const d = await p; PATHS.set(slug, d); return d;
}
const svgNS = 'http://www.w3.org/2000/svg';
const sv = (tag, attrs = {}) => { const e = document.createElementNS(svgNS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };

class GraphView {
  // Desempenho: o SVG inteiro é movido por transform CSS numa camada própria (GPU).
  // Pan e zoom não redesenham o SVG; tudo é aplicado no máximo uma vez por quadro.
  constructor(svg, { editable }) {
    this.svg = svg; this.editable = editable; this.fitted = false; this.v = { x: 0, y: 0, k: 1 };
    const host = this.host = h('div', 'graph-wrap'); host.id = svg.id + '-wrap';
    svg.replaceWith(host); host.append(svg);
    this.lanes = sv('g'); this.eg = sv('g'); this.bg = sv('g');
    svg.append(this.lanes, this.eg, this.bg);
    this.nodes = new Map(); this.edges = new Map(); this.pos = new Map(); this.sel = null;
    this.onSelect = () => {}; this.onMove = () => {};
    let drag = null, pending = null;
    this.frame = 0;
    host.addEventListener('pointerdown', e => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const g = e.target.closest('.b');
      try { host.setPointerCapture(e.pointerId); } catch {}
      drag = g ? { id: g.dataset.id, sx: e.clientX, sy: e.clientY, p: { ...this.pos.get(g.dataset.id) }, moved: false }
               : { pan: true, sx: e.clientX - this.v.x, sy: e.clientY - this.v.y, moved: false };
      if (drag.pan) host.classList.add('panning');
    });
    host.addEventListener('pointermove', e => {
      if (!drag) return;
      if (drag.pan) {
        this.v.x = e.clientX - drag.sx; this.v.y = e.clientY - drag.sy;
        if (!drag.moved) { drag.moved = true; hideCard(); }
        this.userMoved = true; return this.apply();
      }
      const dx = (e.clientX - drag.sx) / this.v.k, dy = (e.clientY - drag.sy) / this.v.k;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      if (!this.editable) return;
      if (!drag.moved) { drag.moved = true; hideCard(); }
      pending = { id: drag.id, x: Math.round((drag.p.x + dx) / 10) * 10, y: Math.round((drag.p.y + dy) / 10) * 10 };
      this.schedule(() => {
        if (!pending) return;
        this.pos.set(pending.id, pending); this.nodes.get(pending.id)?.setAttribute('transform', `translate(${pending.x} ${pending.y})`);
        this.drawEdges(pending.id); pending = null;
      });
    });
    host.addEventListener('pointerup', () => {
      if (!drag) return; host.classList.remove('panning');
      if (drag.id && drag.moved) this.onMove(drag.id, this.pos.get(drag.id));
      else if (drag.id) this.select(drag.id);
      else if (!drag.moved) { this.select(null); }
      drag = null;
    });
    host.addEventListener('wheel', e => {
      e.preventDefault();
      const r = host.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
      const k = Math.min(2.5, Math.max(.2, this.v.k * Math.exp(-e.deltaY * .0015)));
      this.v.x = mx - (mx - this.v.x) * k / this.v.k; this.v.y = my - (my - this.v.y) * k / this.v.k; this.v.k = k;
      if (!this.userMoved) hideCard();
      this.userMoved = true; this.apply();
    }, { passive: false });
    // Reenquadra quando a área muda (janela, divisória), a menos que o usuário tenha mexido na câmera.
    let rt = 0;
    new ResizeObserver(() => { clearTimeout(rt); rt = setTimeout(() => { if (!this.userMoved && host.clientHeight) this.fit(this.fitIds); }, 120); }).observe(host);
  }
  schedule(fn) { this.jobs = this.jobs || new Set(); this.jobs.add(fn); if (!this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; const j = [...this.jobs]; this.jobs.clear(); j.forEach(f => f()); }); }
  apply() { this.schedule(this.paint ||= () => { this.svg.style.transform = `translate3d(${this.v.x}px, ${this.v.y}px, 0) scale(${this.v.k})`; }); }
  // Atualiza só o que mudou: blocos existentes não são recriados (nem reanimados).
  set(blocks, links, cls = () => '') {
    const seen = new Set();
    for (const b of blocks) {
      seen.add(b.id);
      let g = this.nodes.get(b.id);
      // Só anima blocos que surgem depois do primeiro desenho (ex.: o agente criou um módulo).
      if (!g) { g = this.makeBlock(b, this.fitted); this.bg.append(g); this.nodes.set(b.id, g); }
      if (!this.dragging) this.pos.set(b.id, { x: b.x, y: b.y });
      const p = this.pos.get(b.id);
      g.setAttribute('transform', `translate(${p.x} ${p.y})`); g.style.setProperty('--t', `translate(${p.x}px, ${p.y}px)`);
      const key = b.name + '|' + b.kind + '|' + b.files.length + '|' + b.tech.join() + '|' + (b.members?.length || 0);
      if (g.dataset.key !== key) this.fillBlock(g, b), g.dataset.key = key;
      g.setAttribute('class', `b ${b.status} ${cls(b)}${g.classList.contains('enter') ? ' enter' : ''}${this.sel === b.id ? ' sel' : ''}`);
      g.querySelector('.gitdot').setAttribute('r', b.files.some(f => S.git?.files?.[f]) ? 3.5 : 0);
    }
    for (const [id, g] of this.nodes) if (!seen.has(id)) { g.remove(); this.nodes.delete(id); this.pos.delete(id); }
    this.links = links.filter(l => seen.has(l.from) && seen.has(l.to));
    this.linkCls = cls;
    this.drawEdges();
    if (!this.fitted && blocks.length && this.host.clientHeight) this.fit();
  }
  makeBlock(b, animate) {
    const g = sv('g', { class: animate ? 'b enter' : 'b' }); g.dataset.id = b.id;
    if (animate) setTimeout(() => g.classList.remove('enter'), 700);
    g.append(sv('rect', { class: 'card', width: BW, height: BH, rx: 14 }));
    g.append(sv('rect', { class: 'tile', x: 12, y: 15, width: 34, height: 34, rx: 10 }));
    g.append(sv('g', { class: 'logos' }));
    g.append(sv('text', { class: 'name', x: 58, y: 25 }), sv('text', { class: 'sub', x: 58, y: 44 }));
    g.append(sv('circle', { class: 'gitdot', cx: BW - 10, cy: 10, r: 0 }));
    g.append(sv('path', { class: 'check', d: `M${BW - 24} ${BH - 18} l3 3 l6 -7` }));
    return g;
  }
  fillBlock(g, b) {
    const name = b.name.length > 20 ? '…' + b.name.slice(-19) : b.name;
    g.querySelector('.name').textContent = name;
    g.querySelector('.sub').textContent = b.members
      ? `${b.members.length} bloco${b.members.length > 1 ? 's' : ''} · ${b.files.length} arq.`
      : `${KIND[b.kind] || b.kind}${b.files.length && !b.id.includes(':') ? ' · ' + b.files.length + ' arq.' : ''}`;
    const logos = g.querySelector('.logos'); logos.replaceChildren();
    b.tech.slice(0, 3).forEach(async (slug, i) => {
      const d = await iconPath(slug); if (!d) return;
      const s = i === 0 ? { x: 20, y: 23, w: 18 } : { x: BW - 12 - i * 16, y: 10, w: 11 };
      const icon = sv('svg', { x: s.x, y: s.y, width: s.w, height: s.w, viewBox: '0 0 24 24' });
      icon.style.width = icon.style.height = s.w + 'px';
      const path = sv('path', { class: i === 0 ? 'logo' : 'logo mini', d }); path.style.setProperty('--c', readable(COLORS[slug]));
      if (i === 0) g.querySelector('.tile').style.fill = `color-mix(in srgb, ${readable(COLORS[slug])} 16%, transparent)`;
      icon.append(path); logos.append(icon);
    });
    if (!b.tech.length) logos.append(sv('circle', { cx: 29, cy: 32, r: 4, class: 'logo mini' }));
  }
  drawEdges(only) {
    const seen = new Set();
    for (const l of this.links || []) {
      const k = l.from + '>' + l.to; seen.add(k);
      if (only && l.from !== only && l.to !== only) continue;
      const a = this.pos.get(l.from), b = this.pos.get(l.to); if (!a || !b) continue;
      let d;
      if (Math.abs(b.x - a.x) < BW * .75) {
        // Mesma coluna: liga pela borda de baixo/cima.
        const down = b.y > a.y, y1 = down ? a.y + BH : a.y, y2 = down ? b.y : b.y + BH, x1 = a.x + BW / 2, x2 = b.x + BW / 2, c = Math.max(24, Math.abs(y2 - y1) / 2) * (down ? 1 : -1);
        d = `M${x1} ${y1} C${x1} ${y1 + c} ${x2} ${y2 - c} ${x2} ${y2}`;
      } else {
        const fwd = b.x > a.x;
        const x1 = fwd ? a.x + BW : a.x, x2 = fwd ? b.x : b.x + BW, y1 = a.y + BH / 2, y2 = b.y + BH / 2;
        const c = Math.max(40, Math.abs(x2 - x1) / 2) * (fwd ? 1 : -1);
        d = `M${x1} ${y1} C${x1 + c} ${y1} ${x2 - c} ${y2} ${x2} ${y2}`;
      }
      let p = this.edges.get(k);
      if (!p) { p = sv('path', { class: 'e new' }); this.eg.append(p); this.edges.set(k, p); setTimeout(() => p.classList.remove('new'), 1000); }
      p.setAttribute('d', d);
      p.setAttribute('stroke-width', Math.min(2.4, .8 + Math.log2(l.weight + 1) * .35));
      p.setAttribute('class', `e ${l.status === 'proposed' ? 'proposed' : ''} ${this.linkCls?.(l) || ''}${p.classList.contains('new') ? ' new' : ''}`);
    }
    if (!only) for (const [k, p] of this.edges) if (!seen.has(k)) { p.remove(); this.edges.delete(k); }
  }
  fit(ids) {
    this.fitIds = ids;
    const ps = [...this.pos].filter(([id]) => !ids || ids.has(id)).map(([, p]) => p); if (!ps.length) return;
    // Desconta a faixa do composer, que flutua sobre a parte de baixo do canvas.
    const w = this.host.clientWidth || 900, hh = (this.host.clientHeight || 500) - (this.svg.id === 'g-arch' ? 70 : 10);
    const x0 = Math.min(...ps.map(p => p.x)), x1 = Math.max(...ps.map(p => p.x)) + BW, y0 = Math.min(...ps.map(p => p.y)), y1 = Math.max(...ps.map(p => p.y)) + BH;
    // Nunca menor que 0,8: texto legível vale mais que caber tudo (dá para arrastar).
    const k = Math.max(.5, Math.min(1.1, (w - 120) / (x1 - x0 || 1), (hh - 80) / (y1 - y0 || 1)));
    this.v = { k, x: w / 2 - (x0 + x1) / 2 * k, y: (this.svg.id === 'g-arch' ? 36 : 0) + hh / 2 - (y0 + y1) / 2 * k };
    this.apply(); this.fitted = true; this.userMoved = false;
  }
  select(id) {
    this.sel = id;
    for (const [bid, g] of this.nodes) g.classList.toggle('sel', bid === id);
    const near = new Set(id ? [id] : []);
    (this.links || []).forEach(l => { if (l.from === id) near.add(l.to); if (l.to === id) near.add(l.from); });
    for (const [k, p] of this.edges) { const [f, t] = k.split('>'); p.classList.toggle('hot', !!id && (f === id || t === id)); }
    this.onSelect(id, id && this.nodes.get(id));
  }
}

const Ga = new GraphView($('#g-arch'), { editable: true });
$('#fit').onclick = () => Ga.fit();
const Gb = new GraphView($('#g-build'), { editable: false });
Ga.onMove = (id, p) => invoke('arch_patch', { patches: [{ id, x: p.x, y: p.y }] }).then(a => { S.arch = a; }).catch(e => toast(String(e)));
Ga.onSelect = Gb.onSelect = (id, el) => id ? showCard(id, el) : hideCard();

// Nível "Sistema": agrupa os blocos por tipo (um bloco por camada).
let level = 'modules';
$('#level').addEventListener('click', e => {
  const l = e.target.closest('button')?.dataset.l; if (!l || l === level) return;
  level = l; document.querySelectorAll('#level button').forEach(b => b.classList.toggle('on', b.dataset.l === l));
  Ga.fitted = false; Ga.editable = l === 'modules'; hideCard(); render('arch');
});
function systemLevel(blocks, links) {
  const order = ['frontend', 'auth', 'api', 'backend', 'module', 'queue', 'storage', 'database', 'external', 'infra'];
  const groups = new Map();
  for (const b of blocks) { const k = b.kind; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(b); }
  const out = [...groups].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0])).map(([k, bs], i) => ({
    id: 'kind:' + k, name: (KIND[k] || k).replace(/^./, c => c.toUpperCase()), kind: k, status: bs.every(b => b.status === 'planned') ? 'planned' : 'implemented',
    tech: [...new Set(bs.flatMap(b => b.tech))].slice(0, 3), files: bs.flatMap(b => b.files), x: (i % 4) * (BW + 120), y: Math.floor(i / 4) * (BH + 90),
    members: bs.map(b => b.id), responsibility: '', history: [], decisions: [],
  }));
  const of = new Map(blocks.map(b => [b.id, 'kind:' + b.kind]));
  const agg = new Map();
  for (const l of links) { const f = of.get(l.from), t = of.get(l.to); if (!f || !t || f === t) continue; const k = f + '>' + t; agg.set(k, { from: f, to: t, weight: (agg.get(k)?.weight || 0) + l.weight, status: 'implemented' }); }
  return [out, [...agg.values()]];
}
const liveBlocks = () => { const s = new Set(); for (const [p, f] of S.files) if (f.live || (S.agent === 'working' && S.turn.files.has(p) && Date.now() - f.at < 8000)) s.add(blockIdOf(p)); return s; };

R.arch = () => {
  const empty = !S.arch || !S.arch.blocks.length;
  $('#arch-empty').textContent = !S.root ? 'Abra um projeto para ver a arquitetura.' : empty ? 'Nenhum arquivo de código (JS/TS, Rust, Python) encontrado ainda.' : '';
  Ga.host.classList.toggle('hidden', empty); if (empty || S.view !== 'architecture') return;
  let blocks = S.arch.blocks.filter(b => b.status !== 'ignored'), links = S.arch.links;
  if (level === 'system') [blocks, links] = systemLevel(blocks, links);
  const live = liveBlocks();
  Ga.set(blocks, links, b => (b.members ? b.members.some(m => live.has(m)) : live.has(b.id)) ? 'building' : '');
  const proposed = S.arch.blocks.filter(b => b.status === 'proposed');
  const rv = $('#review'); rv.classList.toggle('hidden', !proposed.length);
  rv.textContent = `${proposed.length} mudança${proposed.length > 1 ? 's' : ''} proposta${proposed.length > 1 ? 's' : ''} · revisar`;
};
$('#review').onclick = () => {
  const proposed = S.arch.blocks.filter(b => b.status === 'proposed');
  const s = sheet(`<h3>Mudanças propostas na arquitetura</h3>
    <pre>${proposed.map(b => `+ ${esc(b.name)}  (${KIND[b.kind] || b.kind}${b.files.length ? ', ' + b.files.length + ' arquivos' : ', ainda sem arquivos'})`).join('\n')}</pre>
    <div class="decide-bar"><button class="btn ghost press" id="r-one">Revisar uma a uma</button><button class="btn primary press" id="r-all">Incorporar todas</button></div>`);
  s.querySelector('#r-one').onclick = () => { closeOverlays(); Ga.select(proposed[0].id); };
  s.querySelector('#r-all').onclick = async () => { closeOverlays(); S.arch = await invoke('arch_patch', { patches: proposed.map(b => ({ id: b.id, review: 'accept' })) }); render('arch'); };
};

// ---------- Building ----------
R.building = () => {
  const tn = S.turn, working = S.agent === 'working';
  const has = tn.steps.length > 0 || tn.blocks.size > 0;
  $('#s-building').classList.toggle('has', has);
  const done = S.todos.filter(t => t.status === 'completed').length, doing = S.todos.find(t => t.status === 'in_progress');
  const running = tn.steps.findLast?.(s => s.status === 'running');
  $('#task').textContent = doing?.active || doing?.content || running?.label || (working ? 'Pensando…' : has ? 'Concluído' : 'Nada sendo construído agora');
  const prog = $('#progress');
  prog.className = 'progress' + (S.todos.length ? '' : working ? ' indeterminate' : ' off');
  $('#prog').style.width = S.todos.length ? (done / S.todos.length * 100) + '%' : '';
  $('#prog-label').textContent = S.todos.length ? `${done} de ${S.todos.length} etapas` : '';

  $('#timeline').innerHTML = tn.steps.map(s => `<li class="${s.status === 'done' && s.failed ? 'failed' : s.status}">${s.status === 'running' ? '<i class="st"></i>' : s.failed ? '<i class="st fail"></i>' : '<i class="st ok"></i>'}${esc(s.label)}${s.n > 1 ? `<small>×${s.n}</small>` : ''}</li>`).join('');
  const tl = $('#timeline'); tl.scrollLeft = tl.scrollWidth;
  $('#deps').innerHTML = tn.deps.map(d => { const slug = depIcon(d.name); return `<span class="chip ${d.status}">${slug ? `<span class="ico" style="--m:url(icons/${slug}.svg);background:${COLORS[slug] || 'var(--fg-2)'}"></span>` : ''}${esc(d.name)}</span>`; }).join('');
  $('#tests').innerHTML = tn.tests.map(t => `<span class="testi"><i class="st ${t.status === 'run' ? '' : t.status}"></i>${esc(t.cmd.length > 40 ? t.cmd.slice(0, 40) + '…' : t.cmd)}${t.note ? ` <small class="muted">${esc(t.note)}</small>` : ''}</span>`).join('');

  if (!has || S.view !== 'building') return;
  // Recorte da tarefa: blocos tocados neste turno + vizinhos (apagados) para dar contexto.
  const archBlocks = new Map((S.arch?.blocks || []).map(b => [b.id, b]));
  const scope = new Set([...tn.blocks, ...tn.added]);
  const reads = new Set([...tn.reads].filter(id => !scope.has(id) && archBlocks.has(id)));
  const blocks = [];
  let ghostY = Math.max(0, ...[...archBlocks.values()].map(b => b.y)) + BH + 40;
  for (const id of scope) {
    const b = archBlocks.get(id) || { id, name: blockName(id), kind: kindOf(id), status: 'proposed', tech: [], files: [...tn.files.keys()].filter(p => moduleOf(p) === id), x: 0, y: (ghostY += BH + 30) };
    blocks.push(b);
  }
  for (const id of reads) blocks.push(archBlocks.get(id));
  const note = $('#build-note');
  note.classList.toggle('hidden', blocks.length > 0);
  note.textContent = blocks.length ? '' : tn.nreads
    ? `Este pedido ainda não tocou em código: o agente leu ${tn.nreads} arquivo${tn.nreads > 1 ? 's' : ''} fora dos blocos da arquitetura.`
    : 'Este pedido ainda não tocou em código.';
  const links = (S.arch?.links || []).filter(l => scope.has(l.from) || scope.has(l.to));
  for (const l of links) for (const id of [l.from, l.to]) if (!scope.has(id) && archBlocks.has(id) && !blocks.some(b => b.id === id)) blocks.push(archBlocks.get(id));
  const live = liveBlocks();
  // Reenquadra quando o recorte muda ou quando um bloco ganha a posição definitiva da arquitetura.
  const key = blocks.filter(b => scope.has(b.id) || reads.has(b.id)).map(b => `${b.id}@${b.x},${b.y}`).sort().join();
  if (Gb.scopeKey !== key) { Gb.scopeKey = key; Gb.fitted = false; }
  Gb.set(blocks, links, x => x.id ? (scope.has(x.id) ? (live.has(x.id) ? 'building' : 'done') : reads.has(x.id) ? 'reading' : 'faded') : (scope.has(x.from) && scope.has(x.to) ? '' : 'faded'));
};
const DEP_ICON = { next: 'nextdotjs', vue: 'vuedotjs', '@neondatabase/serverless': 'postgresql', pg: 'postgresql', postgres: 'postgresql', sqlx: 'postgresql', '@supabase/supabase-js': 'supabase', '@prisma/client': 'prisma', 'drizzle-orm': 'drizzle', '@tauri-apps/api': 'tauri', tauri: 'tauri', 'better-sqlite3': 'sqlite', rusqlite: 'sqlite', redis: 'redis', ioredis: 'redis', mongodb: 'mongodb', mongoose: 'mongodb', wrangler: 'cloudflare', '@anthropic-ai/sdk': 'anthropic', anthropic: 'anthropic' };
const depIcon = n => DEP_ICON[n] || (COLORS[n] ? n : COLORS[n.replace(/[^a-z0-9]/g, '')] ? n.replace(/[^a-z0-9]/g, '') : null);
setInterval(() => { if (S.agent === 'working' || [...S.files.values()].some(f => f.live)) { render('arch', 'building'); litOrbs(); } }, 2500);

// ---------- popover do bloco ----------
function hideCard() { $('#ncard').classList.add('hidden'); }
const ago = s => { const d = Date.now() / 1000 - s; return d < 60 ? 'agora' : d < 3600 ? `${Math.round(d / 60)} min` : d < 86400 ? `${Math.round(d / 3600)} h` : `${Math.round(d / 86400)} d`; };
function showCard(id, el) {
  const sys = id.startsWith('kind:');
  const all = S.arch?.blocks || [];
  let b = all.find(x => x.id === id);
  if (sys) { const [bs] = systemLevel(all.filter(x => x.status !== 'ignored'), []); b = bs.find(x => x.id === id); }
  if (!b) return;
  const links = S.arch?.links || [];
  const ids = sys ? new Set(b.members) : new Set([id]);
  const uses = [...new Set(links.filter(l => ids.has(l.from) && !ids.has(l.to)).map(l => l.to))];
  const usedBy = [...new Set(links.filter(l => ids.has(l.to) && !ids.has(l.from)).map(l => l.from))];
  const isExt = x => /^(ext|infra):/.test(x);
  const btns = list => list.map(x => `<button class="press" data-go="${esc(x)}">${esc(blockName(x))}</button>`).join('');
  const git = S.git?.files || {};
  const card = $('#ncard');
  card.innerHTML = `
    <div><h3>${esc(b.name)}</h3><div class="meta"><span class="tag">${esc(KIND[b.kind] || b.kind)}</span><span class="tag ${b.status}">${esc(STATUS[b.status] || b.status)}</span><span>${esc(sys ? b.members.length + (b.members.length > 1 ? ' blocos' : ' bloco') : b.id)}</span></div></div>
    ${sys ? '' : `<div><h4>Responsabilidade</h4><textarea id="resp" placeholder="Qual é o papel deste bloco no sistema?">${esc(b.responsibility)}</textarea>
      ${b.responsibility ? '' : '<button class="btn ghost press" id="describe" style="padding:4px 8px;font-size:12px">Descrever com o agente</button>'}</div>`}
    ${b.tech.length ? `<div><h4>Stack</h4><div class="logos">${b.tech.map(t => `<span><span class="ico" style="--m:url(icons/${t}.svg);background:${COLORS[t] || 'var(--fg-2)'}"></span>${esc(t)}</span>`).join('')}</div></div>` : ''}
    ${uses.filter(x => !isExt(x)).length ? `<div><h4>Usa</h4><div class="links">${btns(uses.filter(x => !isExt(x)))}</div></div>` : ''}
    ${uses.filter(isExt).length ? `<div><h4>Serviços externos</h4><div class="links">${btns(uses.filter(isExt))}</div></div>` : ''}
    ${usedBy.length ? `<div><h4>Usado por</h4><div class="links">${btns(usedBy)}</div></div>` : ''}
    ${b.files.length ? `<div><h4>Arquivos</h4><ul>${b.files.slice(0, 40).map(f => { const s = git[f]; return `<li><span>${esc(f)}</span>${s ? `<span class="stat"><span class="a">+${s.added}</span><span class="d">−${s.deleted}</span></span>` : ''}</li>`; }).join('')}${b.files.length > 40 ? `<li class="muted">+${b.files.length - 40} arquivos</li>` : ''}</ul></div>` : ''}
    ${b.decisions?.length ? `<div><h4>Decisões</h4><ul>${b.decisions.slice(-5).reverse().map(n => `<li><span>${esc(n.text)}</span><span class="muted">${ago(n.at)}</span></li>`).join('')}</ul></div>` : ''}
    ${b.history?.length ? `<div><h4>Histórico</h4><ul>${b.history.slice(-6).reverse().map(n => `<li><span>${esc(n.text)}</span><span class="muted">${ago(n.at)}</span></li>`).join('')}</ul></div>` : ''}
    ${b.status === 'proposed' ? '<div class="decide-bar"><button class="btn ghost press" data-review="ignore">Ignorar</button><button class="btn primary press" data-review="accept">Incorporar</button></div>' : ''}`;
  card.classList.remove('hidden');
  // Posiciona ao lado do bloco, dentro da área central.
  const area = $('.states').getBoundingClientRect(), r = el?.getBoundingClientRect();
  if (r) {
    let x = r.right - area.left + 12, y = r.top - area.top;
    if (x + 340 > area.width) x = r.left - area.left - 342;
    card.style.left = Math.max(12, x) + 'px'; card.style.top = Math.max(8, Math.min(y, area.height - card.offsetHeight - 120)) + 'px';
  }
  card.querySelectorAll('[data-go]').forEach(x => x.onclick = () => { const g = S.view === 'building' ? Gb : Ga; if (g.nodes.has(x.dataset.go)) g.select(x.dataset.go); });
  const resp = card.querySelector('#resp');
  if (resp) resp.onchange = () => invoke('arch_patch', { patches: [{ id, responsibility: resp.value }] }).then(a => S.arch = a);
  const d = card.querySelector('#describe');
  if (d) d.onclick = () => { hideCard(); send(`Leia os arquivos do bloco "${b.name}" (${b.files.slice(0, 12).join(', ')}) e escreva em .sapo/architecture.json, só no campo "responsibility" do bloco com id "${b.id}", uma frase curta sobre o papel dele no sistema. Não altere mais nada.`); };
  card.querySelectorAll('[data-review]').forEach(x => x.onclick = async () => { S.arch = await invoke('arch_patch', { patches: [{ id, review: x.dataset.review }] }); hideCard(); render('arch'); });
}

// ---------- Decision ----------
function onPermission(req) {
  if (req.tool_name === 'AskUserQuestion') {
    S.decisions.push({ req, picks: {}, other: {} });
    if (!S.manual || S.view === 'idle' || S.view === 'building') go('decision', false);
    toast('O agente precisa de uma decisão sua');
    return render('decision', 'seg');
  }
  showPermission(req);
}
R.decision = () => {
  const box = $('#decision');
  const d = S.decisions[0];
  const hist = S.history.length ? `<div class="history"><h3>Decisões desta sessão</h3>${S.history.map(x => `<div>${esc(x.q)} → <b>${esc(x.a)}</b></div>`).join('')}</div>` : '';
  if (!d) {
    box.innerHTML = `<p class="empty">Nenhuma decisão pendente. Quando o agente chegar numa escolha de arquitetura, as alternativas aparecem aqui para você decidir.</p>
      ${S.root ? '<div style="text-align:center;margin-top:16px"><button class="btn ghost press" id="ask-alts">Pedir alternativas para a arquitetura atual</button></div>' : ''}${hist}`;
    const b = $('#ask-alts'); if (b) b.onclick = () => send('Analise a arquitetura atual deste projeto e, se houver uma decisão importante em aberto ou um ponto fraco, me apresente as alternativas com AskUserQuestion.');
    return;
  }
  const qs = d.req.input.questions || [];
  box.innerHTML = qs.map((q, qi) => `<div class="q" data-q="${qi}">
      <div class="hdr">${esc(q.header || 'Decisão')}</div><h2>${esc(q.question)}</h2>
      <div class="opts">${q.options.map((o, oi) => `<button class="opt press${(d.picks[qi] || []).includes(oi) ? ' sel' : ''}" data-o="${oi}">
        <strong>${esc(o.label)}</strong>${o.description ? `<p>${esc(o.description)}</p>` : ''}${o.preview ? `<pre>${esc(o.preview)}</pre>` : ''}</button>`).join('')}</div>
      <div class="other"><input placeholder="Ou responda com outra coisa…" data-other="${qi}" value="${esc(d.other[qi] || '')}"></div>
    </div>`).join('') + `<div class="decide-bar"><button class="btn ghost press" id="d-deny">Deixar o agente decidir</button><button class="btn primary press" id="d-ok">Confirmar escolha</button></div>${hist}`;
  box.querySelectorAll('.opt').forEach(b => b.onclick = () => {
    const qi = +b.closest('.q').dataset.q, oi = +b.dataset.o, q = qs[qi];
    const cur = d.picks[qi] || [];
    d.picks[qi] = q.multiSelect ? (cur.includes(oi) ? cur.filter(x => x !== oi) : [...cur, oi]) : [oi];
    render('decision');
  });
  box.querySelectorAll('[data-other]').forEach(i => i.oninput = () => d.other[+i.dataset.other] = i.value);
  $('#d-ok').onclick = () => {
    const answers = {};
    for (const [qi, q] of qs.entries()) {
      const other = (d.other[qi] || '').trim();
      const picked = (d.picks[qi] || []).map(i => q.options[i].label);
      const a = other || picked.join(', ');
      if (!a) return toast('Escolha uma opção em cada pergunta');
      answers[q.question] = a; S.history.push({ q: q.question, a });
    }
    // A decisão fica registrada nos blocos que o agente está construindo.
    const notes = Object.entries(answers).map(([q, a]) => `${q} → ${a}`).join(' · ');
    (S.turn.decisionNotes ||= []).push(notes); // gravada nos blocos do turno quando ele terminar
    invoke('agent_decide', { decision: { request_id: d.req.request_id, allow: true, updated_input: { ...d.req.input, answers } } }).catch(e => toast(String(e)));
    S.decisions.shift(); render('decision', 'seg');
    if (!S.decisions.length && S.agent === 'working') go('building', false);
  };
  $('#d-deny').onclick = () => {
    invoke('agent_decide', { decision: { request_id: d.req.request_id, allow: false, message: 'O usuário preferiu que você decida com base no seu melhor julgamento. Explique a escolha.' } });
    S.decisions.shift(); render('decision', 'seg');
  };
};

// ---------- permissões ----------
function showPermission(req) {
  const p = $('#perm'), i = req.input || {};
  const what = i.command || i.file_path || i.url || i.pattern || JSON.stringify(i).slice(0, 120);
  p.innerHTML = `<div><strong>Permitir ${esc(req.tool_name)}?</strong><code>${esc(rel(what))}</code>${i.description ? `<span class="muted">${esc(i.description)}</span>` : ''}</div>
    <div class="decide-bar"><button class="btn ghost press" data-a="0">Negar</button><button class="btn primary press" data-a="1">Permitir</button></div>`;
  p.classList.remove('hidden');
  p.querySelectorAll('button').forEach(b => b.onclick = () => {
    invoke('agent_decide', { decision: { request_id: req.request_id, allow: b.dataset.a === '1' } }).catch(e => toast(String(e)));
    p.classList.add('hidden');
  });
}

// ---------- composer, modelo e comandos ----------
async function send(text) {
  text = text.trim(); if (!text) return;
  if (!S.root) return toast('Abra um projeto primeiro');
  addMsg('m-user', esc(text));
  S.manual = false;
  // Novo pedido = novo recorte no Building (a arquitetura persistente continua).
  if (S.agent !== 'working') { S.turn = newTurn(); stepOfTool.clear(); S.todos = []; render('building'); }
  try { await invoke('agent_send', { text }); } catch (e) { toast(String(e)); }
}
$('#composer').addEventListener('submit', e => {
  e.preventDefault();
  if (S.agent === 'working' && !$('#ask').value.trim()) return invoke('agent_control', { requestId: 'int-' + Date.now(), request: { subtype: 'interrupt' } });
  const v = ask.value; ask.value = ''; grow(); send(v);
});
const ask = $('#ask');
const grow = () => { ask.style.height = 'auto'; ask.style.height = Math.min(ask.scrollHeight, innerHeight * .3) + 'px'; };
ask.addEventListener('input', e => { if (e.target.value === '/') { e.target.value = ''; openPalette(''); } grow(); });
ask.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit(); }
});

R.model = () => {
  // Antes do primeiro turno o claude ainda não disse o modelo: mostra o padrão da conta.
  const m = S.models.find(m => m.resolvedModel === S.modelId || m.value === S.model) || (!S.modelId && S.models.find(m => m.value === 'default'));
  $('#mname').textContent = m ? m.displayName.replace(/\s*\(.*\)/, '') : (S.modelId || 'modelo').replace(/^claude-/, '');
};
$('#model').onclick = () => {
  const pop = $('#models');
  if (!pop.classList.contains('hidden')) return pop.classList.add('hidden');
  if (!S.models.length) return toast('Os modelos aparecem quando o agente acordar');
  pop.innerHTML = S.models.map(m => `<button class="press${m.resolvedModel === S.modelId ? ' on' : ''}" data-v="${esc(m.value)}">${esc(m.displayName)}<small>${esc(m.description || '')}</small></button>`).join('');
  pop.classList.remove('hidden');
  pop.querySelectorAll('button').forEach(b => b.onclick = () => {
    S.model = b.dataset.v; pop.classList.add('hidden');
    invoke('agent_control', { requestId: 'model-' + Date.now(), request: { subtype: 'set_model', model: b.dataset.v } }).catch(e => toast(String(e)));
  });
};

let pIndex = 0, pItems = [];
function openPalette(filter) {
  $('#palette').classList.remove('hidden'); $('#pq').value = filter; drawPalette(); $('#pq').focus();
}
function drawPalette() {
  const q = $('#pq').value.toLowerCase();
  const all = [{ name: 'model', desc: 'Trocar o modelo', action: () => $('#model').click() }, ...S.commands];
  pItems = all.filter(c => !q || c.name.toLowerCase().includes(q) || c.desc.toLowerCase().includes(q)).slice(0, 60);
  pIndex = Math.min(pIndex, Math.max(0, pItems.length - 1));
  $('#plist').innerHTML = pItems.map((c, i) => `<button class="${i === pIndex ? 'on' : ''}" data-i="${i}"><code>/${esc(c.name)}</code><span>${esc(c.desc)}</span></button>`).join('')
    || `<p class="muted" style="padding:10px 12px">${S.commands.length ? 'Nada encontrado' : 'Os comandos aparecem quando o agente acordar'}</p>`;
  $('#plist').querySelectorAll('button').forEach(b => b.onclick = () => runCommand(pItems[+b.dataset.i]));
}
function runCommand(c) {
  closeOverlays(); if (!c) return;
  if (c.action) return c.action();
  if (c.hint) { $('#ask').value = `/${c.name} `; $('#ask').focus(); } else send('/' + c.name);
}
$('#pq').addEventListener('input', () => { pIndex = 0; drawPalette(); });
$('#pq').addEventListener('keydown', e => {
  if (e.key === 'ArrowDown') { pIndex = Math.min(pIndex + 1, pItems.length - 1); drawPalette(); e.preventDefault(); }
  if (e.key === 'ArrowUp') { pIndex = Math.max(pIndex - 1, 0); drawPalette(); e.preventDefault(); }
  if (e.key === 'Enter') runCommand(pItems[pIndex]);
});
document.querySelectorAll('.shortcuts [data-filter]').forEach(b => b.onclick = () => openPalette(b.dataset.filter));
function closeOverlays() { ['#palette', '#sheet', '#models'].forEach(s => $(s).classList.add('hidden')); }
addEventListener('pointerdown', e => { if (!e.target.closest('#palette, #sheet, #models, #model, .shortcuts, #actions')) closeOverlays(); });

// ---------- conversa (sempre visível, incremental: nada é redesenhado) ----------
function inline(t) {
  return esc(t).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<i>$2</i>').replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" data-ext>$1</a>');
}
const LIST = /^\s*([-*+]|\d+[.)])\s+/;
function md(src) {
  const out = [], L = String(src).replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  while (i < L.length) {
    const l = L[i]; let m;
    if (/^\s*```/.test(l)) { const buf = []; i++; while (i < L.length && !/^\s*```/.test(L[i])) buf.push(L[i++]); i++; out.push(`<pre><code>${esc(buf.join('\n'))}</code></pre>`); continue; }
    if ((m = l.match(/^(#{1,6})\s+(.*)/))) { out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); i++; continue; }
    if (LIST.test(l)) {
      const ordered = /^\s*\d/.test(l), items = [];
      while (i < L.length && LIST.test(L[i])) items.push(L[i++].replace(LIST, '').replace(/^\[([ xX])\]\s*/, (_, c) => c.trim() ? '☑ ' : '☐ '));
      out.push(`<${ordered ? 'ol' : 'ul'}>${items.map(x => `<li>${inline(x)}</li>`).join('')}</${ordered ? 'ol' : 'ul'}>`); continue;
    }
    if (/^>\s?/.test(l)) { const q = []; while (i < L.length && /^>\s?/.test(L[i])) q.push(L[i++].replace(/^>\s?/, '')); out.push(`<blockquote>${inline(q.join(' '))}</blockquote>`); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { out.push('<hr>'); i++; continue; }
    if (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|?\s*:?-{2,}/.test(L[i + 1] || '')) {
      const row = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
      const head = row(l); i += 2; const rows = [];
      while (i < L.length && /^\s*\|.*\|\s*$/.test(L[i])) rows.push(row(L[i++]));
      out.push(`<table><thead><tr>${head.map(c => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`); continue;
    }
    if (!l.trim()) { i++; continue; }
    const p = [];
    while (i < L.length && L[i].trim() && !/^(#{1,6}\s|\s*```|>\s?)/.test(L[i]) && !LIST.test(L[i])) p.push(L[i++]);
    if (!p.length) p.push(L[i++]); // linha que nenhuma regra consumiu
    out.push(`<p>${inline(p.join('\n')).replace(/\n/g, '<br>')}</p>`);
  }
  return out.join('');
}
document.addEventListener('click', e => { const a = e.target.closest('a[data-ext]'); if (a) { e.preventDefault(); invoke('open_url', { url: a.getAttribute('href') }).catch(() => {}); } });

const convo = $('#convo'), clist = $('#convo-list');
if (store.get('convo-collapsed') === '1') convo.classList.add('collapsed');
$('#convo-toggle').onclick = () => { store.set('convo-collapsed', convo.classList.toggle('collapsed') ? '1' : '0'); stick(true); };
// Divisória entre o canvas e a conversa: arraste para dividir o espaço (fica salvo).
(() => {
  const saved = +store.get('convo-h');
  if (saved) convo.style.setProperty('--convo-h', saved + 'px');
  const sp = $('#splitter'); let start = null;
  sp.addEventListener('pointerdown', e => { start = { y: e.clientY, h: convo.getBoundingClientRect().height }; try { sp.setPointerCapture(e.pointerId); } catch {} sp.classList.add('drag'); document.body.classList.add('resizing'); });
  sp.addEventListener('pointermove', e => {
    if (!start) return;
    const hgt = Math.round(Math.min(innerHeight * .7, Math.max(90, start.h + start.y - e.clientY)));
    convo.style.setProperty('--convo-h', hgt + 'px');
  });
  sp.addEventListener('pointerup', () => { if (!start) return; start = null; sp.classList.remove('drag'); document.body.classList.remove('resizing'); store.set('convo-h', parseInt(getComputedStyle(convo).height)); });
})();
const nearBottom = () => clist.scrollHeight - clist.scrollTop - clist.clientHeight < 60;
function stick(force) { if (force || stick.auto) clist.scrollTop = clist.scrollHeight; }
clist.addEventListener('scroll', () => stick.auto = nearBottom(), { passive: true });
stick.auto = true;
// Cada resposta do agente vira um bloco com o avatar do sapo; texto e ferramentas entram nele.
let botBody = null;
function append(el) {
  clist.append(el); convo.classList.remove('empty');
  while (clist.childElementCount > 200) clist.firstElementChild.remove();
  stick(); return el;
}
function addMsg(cls, html) {
  if (cls === 'm-user') { botBody = null; return append(h('div', 'm-user', html)); }
  const el = h('div', cls, html); bot().append(el); stick(); return el;
}
function bot() {
  if (!botBody) {
    const wrap = h('div', 'm-bot-wrap', `<img class="avatar" src="${$('#mascot-img').src}" alt="">`);
    botBody = h('div', 'm-body'); wrap.append(botBody); append(wrap);
  }
  return botBody;
}
const TOOL_TARGET = i => i.command || i.pattern || i.url || i.query || i.description || '';
const clip = (t, n) => t.length > n ? t.slice(0, n) + '…' : t;
function diffHtml(oldS = '', newS = '') {
  const o = oldS.split('\n'), n = newS.split('\n'), max = 8;
  const rows = [...o.slice(0, max).map(l => `<div class="del">− ${esc(l)}</div>`), ...(o.length > max ? [`<div class="more">… ${o.length - max} linhas</div>`] : []),
                ...n.slice(0, max).map(l => `<div class="add">+ ${esc(l)}</div>`), ...(n.length > max ? [`<div class="more">… ${n.length - max} linhas</div>`] : [])];
  return `<div class="diff">${rows.join('')}</div>`;
}
function addTool(name, path, input) {
  const target = path ? `<button class="tpath" data-open="${esc(path)}">${esc(path)}</button>` : `<code>${esc(clip(String(TOOL_TARGET(input)).split('\n')[0], 140))}</code>`;
  let extra = '';
  if (name === 'Edit' && input.old_string != null) extra = diffHtml(input.old_string, input.new_string);
  else if (name === 'MultiEdit' && input.edits) extra = input.edits.slice(0, 3).map(e => diffHtml(e.old_string, e.new_string)).join('');
  const meta = name === 'Write' && input.content != null ? `+${input.content.split('\n').length} linhas` : '';
  const el = addMsg('tool', `<span class="tag">${esc(name)}</span>${target}<span class="meta">${meta}</span><i class="st"></i>${extra}`);
  const b = el.querySelector('[data-open]'); if (b) b.onclick = () => openFile(b.dataset.open);
  return el;
}
// Resultado da ferramenta: status e um resumo curto do que voltou (sem despejar o conteúdo).
function toolDone(el, name, text, isError) {
  el.querySelector('.st').className = 'st ' + (isError ? 'fail' : 'ok');
  const meta = el.querySelector('.meta'), lines = text.split('\n').filter(l => l.trim());
  if (name === 'Read') meta.textContent = `${lines.length} linhas`;
  else if (name === 'Bash' || isError) { const last = lines.at(-1) || (isError ? 'erro' : 'ok'); meta.textContent = clip(last.trim(), 70); meta.title = clip(text, 2000); }
  else if (['Grep', 'Glob'].includes(name)) meta.textContent = `${lines.length} resultado${lines.length === 1 ? '' : 's'}`;
}
let live = null, liveRaf = 0;
function liveText(t) {
  if (!live) live = { el: addMsg('m-text live', ''), text: '' };
  live.text += t;
  if (!liveRaf) liveRaf = requestAnimationFrame(() => { liveRaf = 0; if (live) { live.el.textContent = live.text; stick(); } });
}
function finalText(text) {
  if (live) { live.el.className = 'm-text'; live.el.innerHTML = md(text); live = null; }
  else addMsg('m-text', md(text));
  stick();
}
function endLive() { if (live) { live.el.className = 'm-text'; live.el.innerHTML = md(live.text); live = null; } }

// ---------- visualizador de arquivos ----------
const IMG = /\.(png|jpe?g|gif|webp|svg|ico|bmp)$/i, MD = /\.(md|markdown|mdx)$/i;
async function openFile(path, refresh = false) {
  if (S.view !== 'file') { prevView = S.view; S.view = 'file'; document.body.dataset.view = 'file'; render('seg'); }
  S.file = path;
  document.querySelector('.row.sel')?.classList.remove('sel'); rowEls.get(path)?.classList.add('sel');
  $('#file-path').textContent = path;
  const g = S.git?.files?.[path];
  $('#file-stat').innerHTML = g ? `${g.added ? `<span class="a">+${g.added}</span>` : ''}${g.deleted ? `<span class="d">−${g.deleted}</span>` : ''}` : '';
  $('#file-map').classList.toggle('hidden', !CODE.test(path));
  const body = $('#file-body'), keep = refresh ? body.scrollTop : 0;
  if (!refresh) body.innerHTML = '<p class="muted">Carregando…</p>';
  try {
    if (IMG.test(path)) {
      body.innerHTML = `<figure class="img-wrap"><img alt="${esc(path)}" src="${await invoke('read_image', { path })}"><figcaption></figcaption></figure>`;
      const img = body.querySelector('img'); img.onload = () => body.querySelector('figcaption').textContent = `${img.naturalWidth} × ${img.naturalHeight}px`;
    }
    else {
      const text = await invoke('read_file', { path });
      if (S.file !== path) return;
      if (MD.test(path)) body.innerHTML = `<article class="md">${md(text)}</article>`;
      else {
        const lines = text.split('\n'), n = Math.min(lines.length, 20000);
        let gutter = ''; for (let k = 1; k <= n; k++) gutter += k + '\n';
        body.innerHTML = `<div class="code"><pre class="gutter">${gutter}</pre><pre class="src"><code>${esc(lines.slice(0, n).join('\n'))}</code></pre></div>${lines.length > n ? `<p class="muted">Mostrando ${n} de ${lines.length} linhas.</p>` : ''}`;
      }
    }
    body.scrollTop = keep;
  } catch (e) { body.innerHTML = `<p class="empty">${esc(String(e))}</p>`; }
}
$('#file-close').onclick = () => go(prevView);
$('#file-map').onclick = () => { const p = S.file; go('architecture'); setTimeout(() => focusFile(p), 300); };

// ---------- git, servidor local e deploy ----------
function sheet(html) { const s = $('#sheet'); s.innerHTML = html; s.classList.remove('hidden'); return s; }
$('#a-commit').onclick = () => {
  const files = Object.entries(S.git?.files || {});
  const s = sheet(`<h3>Commitar ${files.length} arquivo(s)</h3>
    <pre>${files.slice(0, 40).map(([p, f]) => `${f.status} ${esc(p)}  +${f.added} −${f.deleted}`).join('\n')}</pre>
    <input id="cmsg" placeholder="Mensagem do commit">
    <div class="decide-bar"><button class="btn ghost press" id="c-ai">Pedir mensagem ao agente</button><button class="btn primary press" id="c-ok">Commitar</button></div>`);
  s.querySelector('#cmsg').focus();
  s.querySelector('#c-ai').onclick = () => { closeOverlays(); send('Escreva uma mensagem de commit curta (em uma linha) para as mudanças atuais, sem commitar. Responda só a mensagem.'); };
  const ok = async () => {
    try { const out = await invoke('git_commit', { message: s.querySelector('#cmsg').value }); closeOverlays(); toast(out.split('\n')[0]); }
    catch (e) { toast(String(e)); }
  };
  s.querySelector('#c-ok').onclick = ok;
  s.querySelector('#cmsg').onkeydown = e => e.key === 'Enter' && ok();
};
$('#a-push').onclick = async () => {
  $('#a-push').classList.add('busy');
  try { const out = await invoke('git_push'); toast(out.split('\n').pop() || 'Push feito'); } catch (e) { toast(String(e)); }
  $('#a-push').classList.remove('busy');
};
const logs = { dev: [], deploy: [] };
$('#a-dev').onclick = async () => {
  if (S.tasks.dev) { await invoke('task_stop', { kind: 'dev' }).catch(e => toast(String(e))); return; }
  try { const label = await invoke('task_start', { kind: 'dev' }); S.tasks.dev = { url: null }; logs.dev = []; $('#a-dev').classList.add('on'); toast(`Subindo: ${label}`); }
  catch (e) { toast(String(e)); }
};
$('#a-deploy').onclick = async () => {
  if (S.tasks.deploy) return showLog('deploy');
  const ok = T ? await T.dialog.ask(`Rodar o deploy?\n\n${S.deploy.label}`, { title: 'Deploy', kind: 'warning', okLabel: 'Fazer deploy', cancelLabel: 'Cancelar' }) : false;
  if (!ok) return;
  try { await invoke('task_start', { kind: 'deploy' }); S.tasks.deploy = {}; logs.deploy = []; $('#a-deploy').classList.add('busy'); showLog('deploy'); }
  catch (e) { toast(String(e)); }
};
function showLog(kind) {
  const s = sheet(`<h3>${kind === 'dev' ? 'Servidor local' : 'Deploy'}</h3><pre id="log"></pre><div class="decide-bar"><button class="btn ghost press" id="l-close">Fechar</button></div>`);
  s.querySelector('#l-close').onclick = closeOverlays; drawLog(kind);
}
function drawLog(kind) { const l = $('#log'); if (l && !$('#sheet').classList.contains('hidden')) { l.textContent = logs[kind].slice(-300).join('\n'); l.scrollTop = l.scrollHeight; } }
listen('task', ({ kind, line, url, exit }) => {
  if (line != null) {
    logs[kind].push(line); drawLog(kind);
    if (url && kind === 'dev' && S.tasks.dev && !S.tasks.dev.url) {
      S.tasks.dev.url = url;
      toastHtml(`Servidor no ar: <a href="#" id="t-open">${esc(url)}</a> · <a href="#" id="t-log">log</a>`);
      $('#t-open').onclick = e => { e.preventDefault(); invoke('open_url', { url }); };
      $('#t-log').onclick = e => { e.preventDefault(); showLog('dev'); };
    }
  }
  if (exit !== undefined) {
    delete S.tasks[kind];
    $('#a-' + kind).classList.remove('on', 'busy');
    if (kind === 'deploy') toast(exit === 0 ? 'Deploy concluído' : `Deploy falhou (código ${exit}). Veja o log.`);
    else toast('Servidor local parado');
  }
});

// ---------- tooltip e toast ----------
const tip = $('#tip');
function tipShow(e, html) { tip.innerHTML = html; tip.classList.add('show'); tipMove(e); }
function tipMove(e) { tip.style.left = e.clientX + 14 + 'px'; tip.style.top = e.clientY + 14 + 'px'; }
function tipHide() { tip.classList.remove('show'); }
let toastTimer = 0;
function toastHtml(html, ms = 6000) { const t = $('#toast'); t.innerHTML = html; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms); }
function toast(text) { toastHtml(esc(text), 4500); }

// ---------- início ----------
setAgent('sleeping');
render('seg', 'idle', 'building', 'decision', 'git');
// Pasta da linha de comando tem prioridade; senão, o último projeto aberto.
(async () => {
  if (!T) return;
  const arg = await invoke('initial_project').catch(() => null);
  const last = arg || store.get('last-project');
  if (last) openProject(last);
})();

// ---------- medidor de desempenho (⌘⇧F) ----------
// Mede no motor real (WebKit no app): quadros por segundo, pior quadro e quadros longos (>50 ms).
(() => {
  // Não fica salvo: o próprio medidor roda a cada quadro e não deve ficar ligado sem querer.
  let on = false, el = null, raf = 0;
  const frames = []; let long = 0, last = 0;
  function loop(t) {
    if (last) { const d = t - last; frames.push([t, d]); if (d > 50) long++; }
    last = t;
    while (frames.length && t - frames[0][0] > 1000) frames.shift();
    if (frames.length && (!loop.next || t > loop.next)) {
      loop.next = t + 250;
      const worst = Math.max(...frames.map(f => f[1]));
      el.textContent = `${frames.length} fps · pior ${worst.toFixed(0)} ms · longos ${long}`;
      el.dataset.bad = worst > 34 ? '1' : '';
    }
    raf = requestAnimationFrame(loop);
  }
  function set(v) {
    on = v;
    if (on) { el ||= document.body.appendChild(h('div', 'perf-hud')); el.hidden = false; long = 0; last = 0; raf = requestAnimationFrame(loop); }
    else { cancelAnimationFrame(raf); if (el) el.hidden = true; }
  }
  addEventListener('keydown', e => { if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); set(!on); } });
  window.__perfReset = () => { long = 0; };
})();
