// Senhor Sapo Code — UI. JS puro, sem framework.
// Tudo que aparece vem de eventos reais: do claude (`agent`), do disco (`fs`) e dos processos (`task`).

const T = window.__TAURI__;
if (T) document.documentElement.classList.add('tauri', navigator.platform.startsWith('Mac') ? 'mac' : 'other');
const invoke = (cmd, args) => T ? T.core.invoke(cmd, args) : Promise.reject(new Error('Abra pelo app Senhor Sapo Code'));
const listen = (ev, fn) => T && T.event.listen(ev, e => fn(e.payload));

const $ = s => document.querySelector(s);
const h = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

const S = {
  root: null, tree: [], git: null, stack: [], dev: null, deploy: null,
  view: 'none', manual: false, dismissed: false,
  agent: 'sleeping', models: [], model: null, commands: [],
  tools: new Map(),          // tool_use_id -> {name, input, kind, ref}
  files: new Map(),          // caminho relativo -> {op, at}
  todos: [],
  decisions: [], history: [],
  arch: null, msgs: [], tasks: {}, turn: null,
};
let COLORS = {};
fetch('icons/colors.json').then(r => r.json()).then(c => { COLORS = c; render('stack'); }).catch(() => {});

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

// ---------- painel contextual (Building / Architecture / Decision / arquivo) ----------
// Sem abas: o chat ocupa o centro e o painel abre sozinho quando faz sentido.
const PANEL_TITLE = { architecture: 'Arquitetura', decision: 'Decisão', review: 'Revisar projeto' };
let prevView = 'none';
function go(view, manual = true) {
  if (view === S.view) return;
  if (S.view === 'file') { S.file = null; document.querySelector('.row.sel')?.classList.remove('sel'); }
  S.view = view; if (manual) S.manual = true;
  document.body.dataset.view = view; render('panel');
  if (view === 'architecture') { if (!S.arch) archSync(); render('arch'); }
}
function closePanel() {
  if (S.view === 'file' && window.sapoEditor?.path && !window.sapoEditor.release()) return;
  S.dismissed = S.agent === 'working'; go('none');
}
$('#scrim').onclick = closePanel;
$('#panel-close').onclick = closePanel;
$('#open-arch').onclick = $('#open-map').onclick = () => go(S.view === 'architecture' ? 'none' : 'architecture');
addEventListener('keydown', e => {
  const k = { '2': 'architecture', '3': 'decision' }[e.key];
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && k) { e.preventDefault(); go(S.view === k ? 'none' : k); }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(''); }
  if (e.key === 'Escape') {
    const overlay = document.querySelector('#palette:not(.hidden), #sheet:not(.hidden), #models:not(.hidden)');
    if (!overlay && S.view !== 'none') S.view === 'file' && prevView !== 'none' ? go(prevView) : closePanel();
    closeOverlays();
  }
});

const R = {};
R.panel = () => {
  if (S.view !== 'file') $('#panel-title').textContent = PANEL_TITLE[S.view] || '';
  if (S.view !== 'file') $('#file-stat').innerHTML = '';
  $('#file-map').classList.toggle('hidden', S.view !== 'file' || !CODE.test(S.file || ''));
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
    Ga.fitted = false;
    store.set('last-project', p.root);
    invoke('agent_control', { requestId: 'mode-init', request: { subtype: 'set_permission_mode', mode: store.get('perm-mode') || 'acceptEdits' } }).catch(() => {});
    if (S.effort) invoke('agent_control', { requestId: 'effort-init', request: { subtype: 'sapo_set_effort', effort: S.effort } }).catch(() => {});
    $('#pname').textContent = p.name;
    $('#convo-list').replaceChildren(); $('#convo').classList.remove('has'); live = null; botBody = null;
    render('tree', 'git', 'stack', 'building', 'decision', 'panel', 'convo');
    archSync();
    rememberProject(p.root); loadStackPrefs();
    const lastId = store.get('last-session:' + p.root);
    if (lastId) restoreSession(lastId, true);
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
  const root = $('#tree'); root.replaceChildren(buildList(''), frog);
  render('git');
  if (S.frogPath) requestAnimationFrame(() => frogTo(S.frogPath, S.frogVerb, false));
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
// ---------- sapo no arquivo que o agente está criando ou editando ----------
const frog = h('div', 'tree-frog hidden', '<img alt=""><span></span>');
function revealRow(path) {
  const parts = path.split('/'); let acc = '';
  for (let i = 0; i < parts.length - 1; i++) {
    acc = acc ? acc + '/' + parts[i] : parts[i];
    if (!openDirs.has(acc)) rowEls.get(acc)?.click();
  }
  return rowEls.get(path);
}
function frogTo(path, verb, hop = true) {
  S.frogPath = path; S.frogVerb = verb;
  if (!path) return frog.classList.add('hidden');
  const row = revealRow(path);
  if (!row) return; // arquivo novo: aparece quando a árvore recarregar
  frog.querySelector('img').src = $('#mascot-img').src;
  frog.querySelector('span').textContent = verb;
  frog.style.transform = `translateY(${row.offsetTop}px)`;
  frog.classList.remove('hidden');
  if (hop) { frog.classList.remove('hop'); void frog.offsetWidth; frog.classList.add('hop'); }
  row.scrollIntoView({ block: 'nearest' });
}

function focusFile(path) {
  const b = blockOfFile(path); if (!b) return;
  if (S.view !== 'architecture') go('architecture');
  Ga.select(b.id);
}

listen('fs', ({ paths, git }) => {
  S.git = git; render('git');
  const known = new Set(S.tree.map(e => e.path));
  if (paths.some(p => p.path.startsWith('.sapo/'))) archLoad();
  if (S.file && paths.some(p => p.path === S.file)) IMG.test(S.file) || !window.sapoEditor ? openFile(S.file, true) : window.sapoEditor.reload(S.file);
  const structural = paths.some(p => !p.path.startsWith('.sapo/') && (!p.exists || (p.path && !known.has(p.path)) || p.path === ''));
  if (structural) refreshTree(); // a arquitetura só é recalculada no fim de cada resposta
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
R.stack = () => {
  const shown = S.stack.filter(t => !S.hiddenStack?.includes(t.icon));
  const key = shown.map(t => t.icon).join() + '|' + Object.keys(COLORS).length;
  if (key !== stackKey) { stackKey = key; $('#stackbar').replaceChildren(...shown.map(stackIcon)); }
  litOrbs();
};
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
    : '<svg viewBox="0 0 20 20"><path d="M3.5 10L16.5 4l-3.2 12.5-3.6-4.6z"/><path d="M9.7 11.9L16.5 4"/></svg>';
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
  if (kind === 'init') { S.modelId = data.model; if (S.root && data.session_id) store.set('last-session:' + S.root, data.session_id); return render('model'); }
  if (kind === 'control_response') {
    if (data.request_id === 'sapo-init') {
      S.commands = (data.response?.commands || []).map(c => ({ name: c.name, desc: c.description || '', hint: c.argumentHint || '', builtin: !!c.builtin, origin: (c.descriptionEnding || '').trim() }));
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
  if (kind === 'result') {
    endLive();
    return endTurn(data);
  }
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
      frogTo(path, op === 'create' ? 'criando' : 'editando');
      const known = S.arch?.blocks.some(x => x.id === b);
      step((op === 'create' && !known ? 'new:' : 'edit:') + b, (op === 'create' && !known ? 'Criando ' : 'Alterando ') + blockName(b), id);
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
  else if (name === 'Skill') { step('skill', 'Usando a skill ' + (input.skill || input.command || ''), id); skillPop(input.skill || input.command || 'skill'); }
  else if (name === 'TodoWrite') S.todos = (input.todos || []).map(x => ({ content: x.content, status: x.status, active: x.activeForm }));
  S.tools.set(id, t);
  if (name !== 'TodoWrite') t.msg = addTool(name, path, input);
  render('building', 'git'); // a arquitetura só muda no fim da resposta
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
  render('building');
}

function endTurn() {
  clearTimeout(endTurn.t); endTurn.t = setTimeout(() => frogTo(null), 2500);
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
    flashIds = new Set(S.turn.blocks); render('archlist');
    if (patches.length) invoke('arch_patch', { patches }).then(a => { S.arch = a; render('arch'); }).catch(() => {});
  });
  endLive(); hideTyping(); render('building');
  // comemoração curta do sapo no topo da sidebar (some junto com o "pensando")
  const fi = $('#mascot-img'); fi.classList.remove('cheer'); void fi.offsetWidth; fi.classList.add('cheer');
  document.body.classList.add('just-done'); $('#thinking-text').textContent = 'Pronto!';
  clearTimeout(endTurn.done); endTurn.done = setTimeout(() => document.body.classList.remove('just-done'), 1600);
}

// ---------- arquitetura persistente ----------
let syncTimer = 0, syncing = false;
async function archSync() {
  if (!S.root || syncing) return; syncing = true;
  try {
    const { arch, report } = await invoke('arch_sync');
    S.arch = arch;
    report.added.forEach(id => S.turn.added.add(id));
    invoke('arch_insights').then(r => { S.insights = r; render('insights'); }).catch(() => {});
    render('arch', 'building');
  } catch (e) { toast(String(e)); }
  syncing = false;
}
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
    const w = this.host.clientWidth || 900, hh = (this.host.clientHeight || 500) - 10;
    const x0 = Math.min(...ps.map(p => p.x)), x1 = Math.max(...ps.map(p => p.x)) + BW, y0 = Math.min(...ps.map(p => p.y)), y1 = Math.max(...ps.map(p => p.y)) + BH;
    // Nunca menor que 0,8: texto legível vale mais que caber tudo (dá para arrastar).
    const k = Math.max(.5, Math.min(1.1, (w - 120) / (x1 - x0 || 1), (hh - 80) / (y1 - y0 || 1)));
    this.v = { k, x: w / 2 - (x0 + x1) / 2 * k, y: hh / 2 - (y0 + y1) / 2 * k };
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

const Ga = new GraphView($('#g-arch'), { editable: false });
$('#fit').onclick = () => Ga.fit();
Ga.onMove = (id, p) => invoke('arch_patch', { patches: [{ id, x: p.x, y: p.y }] }).then(a => { S.arch = a; }).catch(e => toast(String(e)));
Ga.onSelect = (id, el) => id ? showCard(id, el) : hideCard();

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
R.arch = () => {
  render('archlist');
  const empty = !S.arch || !S.arch.blocks.length;
  $('#arch-empty').textContent = !S.root ? 'Abra um projeto para ver a arquitetura.' : empty ? 'Nenhum arquivo de código (JS/TS, Rust, Python) encontrado ainda.' : '';
  Ga.host.classList.toggle('hidden', empty); if (empty || S.view !== 'architecture') return;
  let blocks = S.arch.blocks.filter(b => b.status !== 'ignored'), links = S.arch.links;
  if (level === 'system') [blocks, links] = systemLevel(blocks, links);
  const touched = S.turn.blocks;
  Ga.set(blocks, links, b => (b.members ? b.members.some(m => touched.has(m)) : touched.has(b.id)) ? 'building' : '');
};

// ---------- sidebar direita: arquitetura em lista seca ----------
// Atualiza só quando a arquitetura muda (abrir projeto, fim de cada resposta). Sem animação.
const LAYERS = [['frontend', 'Frontend'], ['api', 'API'], ['auth', 'Autenticação'], ['backend', 'Backend'], ['module', 'Módulos'],
  ['queue', 'Filas'], ['storage', 'Armazenamento'], ['database', 'Dados'], ['external', 'Serviços externos'], ['infra', 'Infra']];
// Nome legível: "packages/domain/src/comercial" -> "domain › comercial".
function prettyName(b) {
  if (b.name !== b.id || b.id.includes(':')) return { main: b.name, pre: '' };
  const parts = b.id.split('/').filter(p => !['src', 'lib', 'apps', 'packages', 'crates', 'services', 'libs', 'app'].includes(p) || p === b.id);
  return parts.length > 1 ? { main: parts.at(-1), pre: parts.slice(0, -1).join(' › ') + ' › ' } : { main: parts[0] || b.id, pre: '' };
}
let flashIds = new Set();
R.archlist = () => {
  const box = $('#archlist'), bs = (S.arch?.blocks || []).filter(b => b.status !== 'ignored');
  const proposed = bs.filter(b => b.status === 'proposed');
  const rv = $('#review'); rv.classList.toggle('hidden', !proposed.length); rv.textContent = `${proposed.length} proposta${proposed.length > 1 ? 's' : ''}`;
  if (!bs.length) { box.innerHTML = `<p class="muted">${S.root ? 'Nenhum código JS/TS, Rust ou Python ainda.' : 'Abra um projeto.'}</p>`; return; }
  const touched = S.turn.blocks, links = S.arch.links;
  box.innerHTML = LAYERS.map(([k, label]) => {
    const group = bs.filter(b => b.kind === k); if (!group.length) return '';
    return `<h6>${label}<span>${group.length}</span></h6>` + group.map(b => {
      const out = links.filter(l => l.from === b.id).length, inn = links.filter(l => l.to === b.id).length;
      const { main, pre } = prettyName(b), git = b.files.filter(f => S.git?.files?.[f]).length;
      const logos = b.tech.slice(0, 3).map(t => `<span class="ico" style="--m:url(icons/${t}.svg);background:${readable(COLORS[t])}"></span>`).join('');
      const meta = [b.files.length && !b.id.includes(':') ? `${b.files.length} arq.` : '', out ? `usa ${out}` : '', inn ? `usado por ${inn}` : '', git ? `${git} mudou` : ''].filter(Boolean).join(' · ');
      return `<button class="ab ${b.status}${touched.has(b.id) ? ' touched' : ''}${flashIds.has(b.id) ? ' flash' : ''}" data-id="${esc(b.id)}" title="${esc(b.id)}">
        <span class="logos">${logos || '<span class="ico-none"></span>'}</span>
        <span class="txt"><span class="nm">${pre ? `<small>${esc(pre)}</small>` : ''}${esc(main)}</span>
        <span class="mt">${esc(meta)}</span>${b.responsibility ? `<span class="rs">${esc(b.responsibility)}</span>` : ''}</span></button>`;
    }).join('');
  }).join('');
  if (flashIds.size) { clearTimeout(R.archlist.t); R.archlist.t = setTimeout(() => flashIds = new Set(), 1200); } // brilho uma vez só, no fim do turno
};
$('#archlist').addEventListener('click', e => { const b = e.target.closest('.ab'); if (b) showCard(b.dataset.id, b); });
$('#review').onclick = () => {
  const proposed = S.arch.blocks.filter(b => b.status === 'proposed');
  const s = sheet(`<h3>Mudanças propostas na arquitetura</h3>
    <pre>${proposed.map(b => `+ ${esc(b.name)}  (${KIND[b.kind] || b.kind}${b.files.length ? ', ' + b.files.length + ' arquivos' : ', ainda sem arquivos'})`).join('\n')}</pre>
    <div class="decide-bar"><button class="btn ghost press" id="r-one">Revisar uma a uma</button><button class="btn primary press" id="r-all">Incorporar todas</button></div>`);
  s.querySelector('#r-one').onclick = () => { closeOverlays(); const el = document.querySelector(`.ab[data-id="${CSS.escape(proposed[0].id)}"]`); showCard(proposed[0].id, el); };
  s.querySelector('#r-all').onclick = async () => { closeOverlays(); S.arch = await invoke('arch_patch', { patches: proposed.map(b => ({ id: b.id, review: 'accept' })) }); render('arch'); };
};

// ---------- barra de progresso (cresce de verdade, sem inventar porcentagem) ----------
// Com TodoWrite: fração real de etapas concluídas. Sem ele: um segmento por etapa, que enche ao concluir.
function progressHtml(items) {
  if (S.todos.length) {
    const pct = Math.round(items.filter(i => i.st === 'done').length / items.length * 100);
    return `<div class="pbar"><i style="--p:${pct / 100}"></i></div>`;
  }
  return `<div class="pseg">${items.map(i => `<i class="${i.st}"></i>`).join('')}</div>`;
}

// ---------- card de plano na conversa (no estilo do sapo) ----------
// Usa o TodoWrite do agente quando existe; senão, as etapas derivadas dos eventos. Zero token extra.
function renderPlan() {
  const tn = S.turn, items = S.todos.length
    ? S.todos.map(t => ({ label: t.status === 'in_progress' ? (t.active || t.content) : t.content, st: t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'running' : 'pending' }))
    : tn.steps.map(s => ({ label: s.label + (s.n > 1 ? ` ×${s.n}` : ''), st: s.failed && s.status !== 'running' ? 'failed' : s.status }));
  if (!items.length) return;
  if (!tn.planEl || !tn.planEl.isConnected) { tn.planEl = addMsg('plan', ''); }
  const done = items.filter(i => i.st === 'done').length;
  tn.planEl.innerHTML = `<header><img src="${$('#mascot-img').src}" alt=""><span>${S.agent === 'working' ? 'Plano em andamento' : 'Plano'}</span><small>${done}/${items.length}</small></header>
    ${progressHtml(items)}
    <ol>${items.map(i => `<li class="${i.st}"><i></i>${esc(i.label)}</li>`).join('')}</ol>`;
}

// ---------- sidebar direita: o que está sendo construído (texto, sem grafo) ----------
R.building = () => {
  const tn = S.turn, working = S.agent === 'working';
  const has = tn.steps.length > 0;
  $('#rbuild').classList.toggle('hidden', !has && !working);
  $('#rbuild-title').textContent = working ? 'Construindo' : 'Último pedido';
  const done = S.todos.filter(t => t.status === 'completed').length, doing = S.todos.find(t => t.status === 'in_progress');
  const running = tn.steps.findLast?.(s => s.status === 'running');
  $('#task').textContent = (doing?.active || doing?.content || running?.label || (working ? 'Pensando…' : 'Concluído')) + (S.todos.length ? ` · ${done}/${S.todos.length}` : '');
  $('#thinking-text').textContent = working ? (doing?.active || running?.label || 'pensando…') : document.body.classList.contains('just-done') ? 'Pronto!' : '';
  if (working && !statusTimer) { statusTimer = 1; frogStatus(); } if (!working) { clearTimeout(statusTimer); statusTimer = null; $('#frogline').classList.add('hidden'); }
  // sapo dá um pulinho a cada passo novo (uma vez, sem loop)
  const stepTxt = $('#thinking-text').textContent;
  if (working && stepTxt !== R.building.last) { R.building.last = stepTxt; const fi = $('#mascot-img'); fi.classList.remove('hop'); void fi.offsetWidth; fi.classList.add('hop'); }
  const pitems = S.todos.length ? S.todos.map(t => ({ st: t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'running' : 'pending' }))
    : tn.steps.map(s => ({ st: s.failed && s.status !== 'running' ? 'failed' : s.status }));
  $('#rprog').innerHTML = pitems.length ? progressHtml(pitems) : '';
  renderPlan();
  const grew = tn.steps.length > (R.building.n || 0); R.building.n = tn.steps.length;
  $('#timeline').innerHTML = tn.steps.slice(-8).map((s, i, a) => `<li class="${s.status === 'done' && s.failed ? 'failed' : s.status}${grew && i === a.length - 1 ? ' new' : ''}"><i class="st ${s.status === 'running' ? '' : s.failed ? 'fail' : 'ok'}"></i>${esc(s.label)}${s.n > 1 ? `<small>×${s.n}</small>` : ''}</li>`).join('');
  $('#deps').innerHTML = tn.deps.map(d => { const slug = depIcon(d.name); return `<span class="chip ${d.status}">${slug ? `<span class="ico" style="--m:url(icons/${slug}.svg);background:${COLORS[slug] || 'var(--fg-2)'}"></span>` : ''}${esc(d.name)}</span>`; }).join('');
  $('#tests').innerHTML = tn.tests.map(t => `<span class="testi"><i class="st ${t.status === 'run' ? '' : t.status}"></i>${esc(t.cmd.length > 34 ? t.cmd.slice(0, 34) + '…' : t.cmd)}${t.note ? ` <small class="muted">${esc(t.note)}</small>` : ''}</span>`).join('');
};
const DEP_ICON = { next: 'nextdotjs', vue: 'vuedotjs', '@neondatabase/serverless': 'postgresql', pg: 'postgresql', postgres: 'postgresql', sqlx: 'postgresql', '@supabase/supabase-js': 'supabase', '@prisma/client': 'prisma', 'drizzle-orm': 'drizzle', '@tauri-apps/api': 'tauri', tauri: 'tauri', 'better-sqlite3': 'sqlite', rusqlite: 'sqlite', redis: 'redis', ioredis: 'redis', mongodb: 'mongodb', mongoose: 'mongodb', wrangler: 'cloudflare', '@anthropic-ai/sdk': 'anthropic', anthropic: 'anthropic' };
const depIcon = n => DEP_ICON[n] || (COLORS[n] ? n : COLORS[n.replace(/[^a-z0-9]/g, '')] ? n.replace(/[^a-z0-9]/g, '') : null);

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
    ${sys ? '' : `<div><h4>Responsabilidade</h4>${b.responsibility ? `<p class="resp">${esc(b.responsibility)}</p>` : '<button class="btn ghost press" id="describe" style="padding:4px 8px;font-size:12px">Descrever com o agente</button>'}</div>`}
    ${b.tech.length ? `<div><h4>Stack</h4><div class="logos">${b.tech.map(t => `<span><span class="ico" style="--m:url(icons/${t}.svg);background:${COLORS[t] || 'var(--fg-2)'}"></span>${esc(t)}</span>`).join('')}</div></div>` : ''}
    ${uses.filter(x => !isExt(x)).length ? `<div><h4>Usa</h4><div class="links">${btns(uses.filter(x => !isExt(x)))}</div></div>` : ''}
    ${uses.filter(isExt).length ? `<div><h4>Serviços externos</h4><div class="links">${btns(uses.filter(isExt))}</div></div>` : ''}
    ${usedBy.length ? `<div><h4>Usado por</h4><div class="links">${btns(usedBy)}</div></div>` : ''}
    ${b.files.length ? `<div><h4>Arquivos</h4><ul>${b.files.slice(0, 40).map(f => { const s = git[f]; return `<li><span>${esc(f)}</span>${s ? `<span class="stat"><span class="a">+${s.added}</span><span class="d">−${s.deleted}</span></span>` : ''}</li>`; }).join('')}${b.files.length > 40 ? `<li class="muted">+${b.files.length - 40} arquivos</li>` : ''}</ul></div>` : ''}
    ${b.decisions?.length ? `<div><h4>Decisões</h4><ul>${b.decisions.slice(-5).reverse().map(n => `<li><span>${esc(n.text)}</span><span class="muted">${ago(n.at)}</span></li>`).join('')}</ul></div>` : ''}
    ${b.history?.length ? `<div><h4>Histórico</h4><ul>${b.history.slice(-6).reverse().map(n => `<li><span>${esc(n.text)}</span><span class="muted">${ago(n.at)}</span></li>`).join('')}</ul></div>` : ''}
    ${b.status === 'proposed' ? '<div class="decide-bar"><button class="btn ghost press" data-review="ignore">Ignorar</button><button class="btn primary press" data-review="accept">Incorporar</button></div>' : ''}`;
  card.classList.remove('hidden');
  // Ao lado do elemento clicado (lista da direita ou bloco do mapa), dentro da janela.
  const r = el?.getBoundingClientRect();
  if (r) {
    let x = r.left - 342; if (x < 12) x = r.right + 12;
    card.style.left = Math.min(x, innerWidth - 342) + 'px';
    card.style.top = Math.max(8, Math.min(r.top, innerHeight - card.offsetHeight - 12)) + 'px';
  }
  card.querySelectorAll('[data-go]').forEach(x => x.onclick = () => {
    const row = document.querySelector(`.ab[data-id="${CSS.escape(x.dataset.go)}"]`);
    if (S.view === 'architecture' && Ga.nodes.has(x.dataset.go)) Ga.select(x.dataset.go); else showCard(x.dataset.go, row);
  });
  const d = card.querySelector('#describe');
  if (d) d.onclick = () => { hideCard(); send(`Leia os arquivos do bloco "${b.name}" (${b.files.slice(0, 12).join(', ')}) e escreva em .sapo/architecture.json, só no campo "responsibility" do bloco com id "${b.id}", uma frase curta sobre o papel dele no sistema. Não altere mais nada.`); };
  card.querySelectorAll('[data-review]').forEach(x => x.onclick = async () => { S.arch = await invoke('arch_patch', { patches: [{ id, review: x.dataset.review }] }); hideCard(); render('arch'); });
}

// ---------- Decision ----------
function onPermission(req) {
  if (req.tool_name === 'AskUserQuestion') {
    S.decisions.push({ req, picks: {}, other: {} });
    go('decision', false); // decisão é importante: sempre aparece
    toast('O agente precisa de uma decisão sua');
    return render('decision', 'panel');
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
    S.decisions.shift(); render('decision');
    if (!S.decisions.length) go('none', false);
  };
  $('#d-deny').onclick = () => {
    invoke('agent_decide', { decision: { request_id: d.req.request_id, allow: false, message: 'O usuário preferiu que você decida com base no seu melhor julgamento. Explique a escolha.' } });
    S.decisions.shift(); render('decision');
    if (!S.decisions.length) go('none', false);
  };
};

// ---------- permissões ----------
// Texto do "Sempre" a partir da sugestão do próprio claude (diz exatamente o que fica liberado).
function alwaysLabel(sug) {
  if (!Array.isArray(sug) || !sug.length) return null;
  const s = sug[0], where = s.destination === 'session' ? 'nesta sessão' : 'neste projeto';
  if (s.type === 'setMode') return { label: s.mode === 'acceptEdits' ? 'Aceitar edições nesta sessão' : `Modo ${s.mode} ${where}`, mode: s.mode };
  if (s.type === 'addRules') {
    const rules = [...new Set(sug.flatMap(x => (x.rules || []).map(r => r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)))];
    return { label: `Sempre ${where}`, title: rules.join('\n') };
  }
  return null;
}
function showPermission(req) {
  const p = $('#perm'), i = req.input || {};
  const what = i.command || i.file_path || i.url || i.pattern || JSON.stringify(i).slice(0, 120);
  const al = alwaysLabel(req.suggestions);
  p.innerHTML = `<div><strong>Permitir ${esc(req.tool_name)}?</strong><code>${esc(rel(what))}</code>${i.description ? `<span class="muted">${esc(i.description)}</span>` : ''}</div>
    <div class="decide-bar"><button class="btn ghost press" data-a="0">Negar</button>${al ? `<button class="btn ghost press" data-a="2" title="${esc(al.title || '')}">${esc(al.label)}</button>` : ''}<button class="btn primary press" data-a="1">Permitir</button></div>`;
  p.classList.remove('hidden');
  p.querySelectorAll('button').forEach(b => b.onclick = () => {
    const a = b.dataset.a;
    invoke('agent_decide', { decision: { request_id: req.request_id, allow: a !== '0', always: a === '2' } }).catch(e => toast(String(e)));
    if (a === '2' && al?.mode) { pmode.value = al.mode; store.set('perm-mode', al.mode); }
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
  S.dismissed = false;
  if (S.agent !== 'working') { S.turn = newTurn(); stepOfTool.clear(); S.todos = []; R.building.n = 0; S.turnStart = Date.now(); S.ttft = null; render('building'); }
  const sb = $('#send'); sb.classList.remove('go'); void sb.offsetWidth; sb.classList.add('go');
  showTyping();
  try { await invoke('agent_send', { text }); } catch (e) { hideTyping(); toast(String(e)); }
}
$('#composer').addEventListener('submit', e => {
  e.preventDefault();
  if (S.agent === 'working' && !$('#ask').value.trim()) return invoke('agent_control', { requestId: 'int-' + Date.now(), request: { subtype: 'interrupt' } });
  const v = ask.value; ask.value = ''; grow(); histI = -1;
  if (v.trim()) { hist.push(v.trim()); store.set('prompt-history', JSON.stringify(hist.slice(-50))); }
  send(v);
});
const ask = $('#ask');
const grow = () => { ask.style.height = 'auto'; ask.style.height = Math.min(ask.scrollHeight, innerHeight * .3) + 'px'; };
ask.addEventListener('input', e => { if (e.target.value === '/') { e.target.value = ''; openPalette(''); } grow(); });
const hist = JSON.parse(store.get('prompt-history') || '[]'); let histI = -1;
ask.addEventListener('keydown', e => {
  if (mention.open && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) return mentionKey(e);
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit(); return; }
  // ↑/↓ navegam pelos pedidos anteriores quando o cursor está na primeira/última linha
  if (e.key === 'ArrowUp' && hist.length && !ask.value.slice(0, ask.selectionStart).includes('\n') && (histI >= 0 || !ask.value)) {
    e.preventDefault(); histI = Math.min(histI + 1, hist.length - 1); ask.value = hist[hist.length - 1 - histI]; grow();
  }
  if (e.key === 'ArrowDown' && histI >= 0 && !ask.value.slice(ask.selectionEnd).includes('\n')) {
    e.preventDefault(); histI--; ask.value = histI >= 0 ? hist[hist.length - 1 - histI] : ''; grow();
  }
});
// @ menciona arquivos do projeto (autocomplete pela árvore, sem chamar o Rust)
const mention = { open: false, items: [], i: 0, start: 0 };
const mbox = h('div', 'mention glass hidden'); $('.dock').append(mbox);
ask.addEventListener('input', () => {
  const upto = ask.value.slice(0, ask.selectionStart), m = upto.match(/(?:^|\s)@([\w./-]*)$/);
  if (!m) { mention.open = false; return mbox.classList.add('hidden'); }
  const q = m[1].toLowerCase();
  mention.start = ask.selectionStart - m[1].length - 1;
  mention.items = S.tree.filter(e => !e.dir && e.path.toLowerCase().includes(q)).sort((a, b) => a.path.length - b.path.length).slice(0, 8);
  mention.i = 0; mention.open = mention.items.length > 0; drawMention();
});
function drawMention() {
  mbox.classList.toggle('hidden', !mention.open);
  mbox.innerHTML = mention.items.map((e, i) => `<button class="${i === mention.i ? 'on' : ''}" data-i="${i}">${esc(e.path)}</button>`).join('');
  mbox.querySelectorAll('button').forEach(b => b.onmousedown = ev => { ev.preventDefault(); mention.i = +b.dataset.i; pickMention(); });
}
function pickMention() {
  const p = mention.items[mention.i]; if (!p) return;
  ask.value = ask.value.slice(0, mention.start) + '@' + p.path + ' ' + ask.value.slice(ask.selectionStart);
  mention.open = false; mbox.classList.add('hidden'); ask.focus(); grow();
}
function mentionKey(e) {
  e.preventDefault();
  if (e.key === 'ArrowDown') mention.i = (mention.i + 1) % mention.items.length;
  else if (e.key === 'ArrowUp') mention.i = (mention.i - 1 + mention.items.length) % mention.items.length;
  else if (e.key === 'Escape') { mention.open = false; return mbox.classList.add('hidden'); }
  else return pickMention();
  drawMention();
}

R.model = () => {
  // Antes do primeiro turno o claude ainda não disse o modelo: mostra o padrão da conta.
  const m = S.models.find(m => m.resolvedModel === S.modelId || m.value === S.model) || (!S.modelId && S.models.find(m => m.value === 'default'));
  // "Default" não diz nada: mostra o modelo real (da descrição "currently X" ou do id em uso).
  const cur = m?.value === 'default' && (m.description || '').match(/(?:currently|atualmente)\s+([A-Za-z]+\s*[\d.]+)/i)?.[1];
  const pretty = id => id.replace(/^claude-/, '').replace(/-(\d+)-(\d+).*$/, ' $1.$2').replace(/^./, c => c.toUpperCase());
  $('#mname').textContent = cur || (m && m.value !== 'default' ? m.displayName.replace(/\s*\(.*\)/, '') : S.modelId ? pretty(S.modelId) : 'Padrão');
  if (S.effort) $('#mname').textContent += ` · ${EFFORT[S.effort] || S.effort}`;
};
// Seletor de modelo no estilo do Claude: principais primeiro, esforço, "mais modelos".
const FAMILIES = ['Opus', 'Fable', 'Sonnet', 'Haiku'];
const EFFORT = { low: 'Baixo', medium: 'Médio', high: 'Alto', xhigh: 'Muito alto', max: 'Máximo' };
S.effort = store.get('effort') || null;
let showAll = false;
$('#model').onclick = () => {
  const pop = $('#models');
  if (!pop.classList.contains('hidden')) return pop.classList.add('hidden');
  if (!S.models.length) return toast('Os modelos aparecem quando o agente acordar');
  showAll = false; drawModels(); pop.classList.remove('hidden'); const r = $('#model').getBoundingClientRect(); pop.style.left = r.left + 'px'; pop.style.bottom = (innerHeight - r.top + 6) + 'px';
};
function drawModels() {
  const pop = $('#models'), list = S.models.filter(m => m.value !== 'default');
  const def = S.models.find(m => m.value === 'default')?.resolvedModel;
  const fam = m => FAMILIES.find(f => m.displayName.startsWith(f));
  const primary = FAMILIES.map(f => list.find(m => fam(m) === f)).filter(Boolean);
  const rest = list.filter(m => !primary.includes(m));
  const cur = S.models.find(m => m.resolvedModel === S.modelId || m.value === S.model);
  const levels = (cur || primary[0])?.supportedEffortLevels || Object.keys(EFFORT);
  const row = m => `<button class="mrow" data-v="${esc(m.value)}"><span>${esc(m.displayName)}</span>${m.resolvedModel === def ? '<span class="badge-def">Padrão</span>' : ''}${m.resolvedModel === S.modelId ? '<span class="check">✓</span>' : ''}</button>`;
  pop.innerHTML = primary.map(row).join('') +
    `<hr><div class="mrow effort"><span>Esforço</span><select id="effort">${['', ...levels].map(l => `<option value="${l}"${(S.effort || '') === l ? ' selected' : ''}>${l ? EFFORT[l] || l : 'Padrão'}</option>`).join('')}</select></div>` +
    (rest.length ? `<hr><button class="mrow more" id="more-models"><span>Mais modelos</span><span>${showAll ? '⌄' : '›'}</span></button>` : '') +
    (showAll ? `<div class="mmore">${rest.map(row).join('')}</div>` : '');
  pop.querySelectorAll('.mrow[data-v]').forEach(b => b.onclick = () => {
    S.model = b.dataset.v; pop.classList.add('hidden');
    invoke('agent_control', { requestId: 'model-' + Date.now(), request: { subtype: 'set_model', model: b.dataset.v } }).catch(e => toast(String(e)));
  });
  const more = pop.querySelector('#more-models'); if (more) more.onclick = () => { showAll = !showAll; drawModels(); };
  pop.querySelector('#effort').onchange = e => {
    S.effort = e.target.value || null; store.set('effort', S.effort || '');
    invoke('agent_control', { requestId: 'effort-' + Date.now(), request: { subtype: 'sapo_set_effort', effort: S.effort } })
      .then(() => toast(S.agent === 'working' ? 'O esforço vale a partir do próximo pedido' : `Esforço: ${EFFORT[S.effort] || 'padrão'}`)).catch(e => toast(String(e)));
  };
}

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
function closeOverlays() { ['#palette', '#sheet', '#models'].forEach(s => $(s).classList.add('hidden')); hideCard(); }
// "Clicou fora" pela posição: no WebKit nativo o alvo do evento nem sempre é o campo clicado.
const inside = (sel, e) => [...document.querySelectorAll(sel)].some(el => { if (el.classList.contains('hidden')) return false; const r = el.getBoundingClientRect(); return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom; });
addEventListener('pointerdown', e => {
  if (!e.target.closest?.('#palette, #sheet, #models, #model, .shortcuts, #actions') && !inside('#palette, #sheet, #models', e)) closeOverlays();
  if (!e.target.closest('#ncard, .ab, #g-arch .b')) hideCard();
});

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
    if (/^\s*```/.test(l)) { const buf = []; i++; while (i < L.length && !/^\s*```/.test(L[i])) buf.push(L[i++]); i++; out.push(`<pre><button class="copy" title="Copiar"><svg viewBox="0 0 20 20"><rect x="7" y="7" width="9" height="9" rx="2"/><path d="M13 7V5.5A1.5 1.5 0 0 0 11.5 4h-6A1.5 1.5 0 0 0 4 5.5v6A1.5 1.5 0 0 0 5.5 13H7"/></svg></button><code>${esc(buf.join('\n'))}</code></pre>`); continue; }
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
async function copyText(t, btn) {
  try { await navigator.clipboard.writeText(t); } catch { const x = h('textarea'); x.value = t; document.body.append(x); x.select(); document.execCommand('copy'); x.remove(); }
  if (btn) { const o = btn.innerHTML; btn.innerHTML = '<svg viewBox="0 0 20 20"><path d="M5 10.5l3 3 7-7"/></svg>'; btn.classList.add('done'); setTimeout(() => { btn.innerHTML = o; btn.classList.remove('done'); }, 1200); }
}
document.addEventListener('click', e => {
  const c = e.target.closest('button.copy'); if (!c) return;
  const pre = c.closest('pre'), txt = c.closest('.m-text');
  copyText(pre ? pre.querySelector('code').textContent : (txt?.dataset.md || txt?.innerText || ''), c);
});
document.addEventListener('click', e => { const a = e.target.closest('a[data-ext]'); if (a) { e.preventDefault(); invoke('open_url', { url: a.getAttribute('href') }).catch(() => {}); } });

const convo = $('#convo'), clist = $('#convo-list');
R.convo = () => { $('#convo-empty').textContent = !S.root ? 'Abra um projeto para começar.' : 'Como posso ajudar no seu projeto?'; };
const nearBottom = () => clist.scrollHeight - clist.scrollTop - clist.clientHeight < 60;
function stick(force) { if (force || stick.auto) clist.scrollTop = clist.scrollHeight; }
const toBottom = h('button', 'to-bottom hidden', '↓'); toBottom.title = 'Ir para o fim'; convo.append(toBottom);
toBottom.onclick = () => { stick.auto = true; stick(true); toBottom.classList.add('hidden'); };
clist.addEventListener('scroll', () => { stick.auto = nearBottom(); toBottom.classList.toggle('hidden', stick.auto); }, { passive: true });
stick.auto = true;
// Cada resposta do agente vira um bloco com o avatar do sapo; texto e ferramentas entram nele.
let botBody = null;
function append(el) {
  clist.append(el); convo.classList.add('has');
  while (clist.childElementCount > 200) clist.firstElementChild.remove();
  stick(); return el;
}
// Bolha "digitando…" até chegar o primeiro texto/ferramenta do agente.
let typingEl = null;
const FROG_WORDS = ['Coaxando', 'Pulando entre arquivos', 'Pegando moscas', 'Mergulhando no código', 'Saltitando', 'Afiando a língua', 'Meditando na vitória-régia', 'Girinando ideias', 'Espiando o lago', 'Esquentando ao sol', 'Contando nenúfares', 'Ribbitando'];
function showTyping() {
  hideTyping();
  typingEl = h('div', 'typing', '<i></i><i></i><i></i><span class="tw"></span><span class="ts"></span>'); bot().append(typingEl); stick();
}
function hideTyping() { typingEl?.remove(); typingEl = null; }
// Linha de status do sapo (como o "Tinkering…" do Claude): palavra de sapo + o passo real + segundos.
// Atualiza 1x/s só enquanto o agente trabalha; nada roda parado.
let statusTimer = null;
function frogStatus() {
  clearTimeout(statusTimer);
  const el = $('#frogline'); if (S.agent !== 'working') { el.classList.add('hidden'); return; }
  const secs = Math.max(0, Math.round((Date.now() - (S.turnStart || Date.now())) / 1000));
  const word = FROG_WORDS[Math.floor(secs / 4) % FROG_WORDS.length];
  const step = $('#thinking-text').textContent;
  el.classList.remove('hidden');
  el.querySelector('.fw').textContent = word + '…';
  el.querySelector('.fs').textContent = step && step !== 'pensando…' ? step : '';
  el.querySelector('.ft').textContent = secs < 60 ? secs + ' s' : Math.floor(secs / 60) + ' min ' + (secs % 60) + ' s';
  if (secs % 4 === 0) { const w = el.querySelector('.fw'); w.classList.remove('in'); void w.offsetWidth; w.classList.add('in'); }
  statusTimer = setTimeout(frogStatus, 1000);
}
function addMsg(cls, html) {
  if (cls !== 'm-user') hideTyping();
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
// Como no app do Claude: ferramentas seguidas viram UM grupo recolhido com um resumo
// ("Leu 3 arquivos · Executou 2 comandos"); clicar expande os detalhes.
const VERB = {
  Read: ['Leu', 'arquivo', 'arquivos'], Write: ['Criou', 'arquivo', 'arquivos'], Edit: ['Editou', 'arquivo', 'arquivos'],
  MultiEdit: ['Editou', 'arquivo', 'arquivos'], NotebookEdit: ['Editou', 'notebook', 'notebooks'], Bash: ['Executou', 'comando', 'comandos'],
  Grep: ['Buscou', 'vez', 'vezes'], Glob: ['Buscou', 'vez', 'vezes'], LS: ['Listou', 'pasta', 'pastas'],
  WebSearch: ['Pesquisou', 'vez', 'vezes'], WebFetch: ['Leu', 'página', 'páginas'], Task: ['Delegou', 'tarefa', 'tarefas'], Agent: ['Delegou', 'tarefa', 'tarefas'],
  Skill: ['Usou', 'skill', 'skills'], AskUserQuestion: ['Perguntou', 'vez', 'vezes'], ToolSearch: ['Carregou', 'ferramenta', 'ferramentas'],
};
let tgroup = null;
function toolGroup() {
  if (tgroup && tgroup.el.isConnected && botBody && tgroup.el === botBody.lastElementChild) return tgroup;
  const el = addMsg('tgroup', `<button class="tg-head"><i class="st"></i><span class="tg-sum"></span><span class="tg-now"></span><svg class="tg-chev" viewBox="0 0 20 20"><path d="M8 6l4 4-4 4"/></svg></button><div class="tg-body"></div>`);
  const g = { el, body: el.querySelector('.tg-body'), counts: new Map(), running: 0, failed: 0 };
  el.querySelector('.tg-head').onclick = () => { el.classList.toggle('open'); stick(); };
  return (tgroup = g);
}
function addTool(name, path, input) {
  const target = path ? `<button class="tpath" data-open="${esc(path)}">${esc(path)}</button>` : `<code>${esc(clip(String(TOOL_TARGET(input)).split('\n')[0], 140))}</code>`;
  let extra = '';
  if (name === 'Edit' && input.old_string != null) extra = diffHtml(input.old_string, input.new_string);
  else if (name === 'MultiEdit' && input.edits) extra = input.edits.slice(0, 3).map(e => diffHtml(e.old_string, e.new_string)).join('');
  const meta = name === 'Write' && input.content != null ? `+${input.content.split('\n').length} linhas` : '';
  const g = toolGroup();
  const el = h('div', 'tool', `<span class="tag">${esc(name)}</span>${target}<span class="meta">${meta}</span><i class="st"></i>${extra}`);
  g.body.append(el); el.group = g;
  const [verb, one, many] = VERB[name] || ['Usou', name, name];
  const key = verb + one; const cur = g.counts.get(key);
  g.counts.set(key, [(cur?.[0] || 0) + 1, one, many]); // chave = verbo+objeto; o rótulo mostra só o verbo
  g.running++;
  g.el.querySelector('.tg-now').textContent = clip(path ? path.split('/').pop() : String(TOOL_TARGET(input)).split('\n')[0], 60);
  groupSummaryVerb(g);
  const b = el.querySelector('[data-open]'); if (b) b.onclick = () => openFile(b.dataset.open);
  stick(); return el;
}
function groupSummaryVerb(g) {
  const parts = [...g.counts].map(([k, [n, one, many]]) => `${k.slice(0, k.length - one.length)} ${n} ${n === 1 ? one : many}`);
  g.el.querySelector('.tg-sum').textContent = parts.join(' · ');
  g.el.querySelector('.st').className = 'st' + (g.running ? '' : g.failed ? ' fail' : ' ok');
  if (!g.running) g.el.querySelector('.tg-now').textContent = g.failed ? `${g.failed} com erro` : '';
}
// Resultado da ferramenta: status e um resumo curto do que voltou (sem despejar o conteúdo).
function toolDone(el, name, text, isError) {
  text = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''); // sem códigos de cor do terminal
  el.querySelector('.st').className = 'st ' + (isError ? 'fail' : 'ok');
  if (el.group && !el.done) { el.done = true; el.group.running = Math.max(0, el.group.running - 1); if (isError) el.group.failed++; groupSummaryVerb(el.group); }
  const meta = el.querySelector('.meta'), lines = text.split('\n').filter(l => l.trim());
  if (name === 'Read') meta.textContent = `${lines.length} linhas`;
  else if (name === 'Bash' || isError) { const last = lines.at(-1) || (isError ? 'erro' : 'ok'); meta.textContent = clip(last.trim(), 70); meta.title = clip(text, 2000); }
  else if (['Grep', 'Glob'].includes(name)) meta.textContent = `${lines.length} resultado${lines.length === 1 ? '' : 's'}`;
}
let live = null, liveRaf = 0;
// Enquanto o claude escreve, só a bolha "digitando"; a mensagem entra inteira quando pronta.
// (Também é mais leve: nada de re-renderizar texto a cada pedacinho.)
function liveText(t) {
  if (!live) live = { text: '' };
  live.text += t;
  if (!typingEl || typingEl !== botBody?.lastElementChild) showTyping();
}
const COPY_BTN = '<button class="copy copy-msg" title="Copiar resposta"><svg viewBox="0 0 20 20"><rect x="7" y="7" width="9" height="9" rx="2"/><path d="M13 7V5.5A1.5 1.5 0 0 0 11.5 4h-6A1.5 1.5 0 0 0 4 5.5v6A1.5 1.5 0 0 0 5.5 13H7"/></svg></button>';
function finalText(text) {
  live = null;
  const el = addMsg('m-text arrive', md(text) + COPY_BTN); el.dataset.md = text;
  el.addEventListener('animationend', () => el.classList.remove('arrive'), { once: true });
  stick();
}
function endLive() { if (live?.text) finalText(live.text); live = null; hideTyping(); }

// ---------- visualizador de arquivos ----------
const IMG = /\.(png|jpe?g|gif|webp|svg|ico|bmp)$/i, MD = /\.(md|markdown|mdx)$/i;
async function openFile(path, isNew = false, refresh = false) {
  if (S.view === 'file' && S.file !== path && window.sapoEditor?.path && !window.sapoEditor.release()) return;
  if (S.view !== 'file') { prevView = S.view; S.view = 'file'; document.body.dataset.view = 'file'; }
  S.file = path; S.preview = false;
  document.querySelector('.row.sel')?.classList.remove('sel'); rowEls.get(path)?.classList.add('sel');
  $('#panel-title').textContent = path; render('panel');
  const g = S.git?.files?.[path];
  $('#file-stat').innerHTML = g ? `${g.added ? `<span class="a">+${g.added}</span>` : ''}${g.deleted ? `<span class="d">−${g.deleted}</span>` : ''}` : '';
  $('#file-preview').classList.toggle('hidden', !MD.test(path)); $('#file-preview').textContent = 'Prévia';
  S.diff = false; $('#file-diff').textContent = 'Diff'; $('#file-diff').classList.toggle('hidden', !g || IMG.test(path));
  const body = $('#file-body');
  try {
    if (IMG.test(path)) {
      body.innerHTML = `<figure class="img-wrap"><img alt="${esc(path)}" src="${await invoke('read_image', { path })}"><figcaption></figcaption></figure>`;
      const img = body.querySelector('img'); img.onload = () => body.querySelector('figcaption').textContent = `${img.naturalWidth} × ${img.naturalHeight}px`;
    } else if (window.sapoEditor) {
      await window.sapoEditor.open(path, body, isNew); // edita direto, como no VS Code
      body.querySelector('.fo-body').hidden = false;
    } else {
      const text = await invoke('read_file', { path });
      body.innerHTML = `<pre class="src">${esc(text)}</pre>`;
    }
  } catch (e) { body.innerHTML = `<p class="empty">${esc(String(e))}</p>`; }
}
// Markdown: alterna entre editar e ver renderizado (o editor fica no lugar, só escondido).
$('#file-preview').onclick = () => {
  const body = $('#file-body'), ed = body.querySelector('.fo-body'); if (!ed) return;
  S.preview = !S.preview;
  $('#file-preview').textContent = S.preview ? 'Editar' : 'Prévia';
  body.querySelector('.md')?.remove();
  ed.hidden = S.preview;
  if (S.preview) body.insertAdjacentHTML('beforeend', `<article class="md">${md(ed.querySelector('textarea').value)}</article>`);
};
window.sapo = { openFile: (p, isNew) => openFile(p, isNew), closePanel };
$('#file-map').onclick = () => { const p = S.file; go('architecture'); setTimeout(() => focusFile(p), 300); };

// ---------- git, servidor local e deploy ----------
function sheet(html) { const s = $('#sheet'); if (!html.includes('id="log"')) s.classList.remove('wide'); s.innerHTML = html; s.classList.remove('hidden'); return s; }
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
  s.querySelector('#cmsg').onkeydown = e => { if (e.key === 'Enter') ok(); };
};
$('#a-push').onclick = async () => {
  $('#a-push').classList.add('busy');
  try { const out = await invoke('git_push'); toast(out.split('\n').pop() || 'Push feito'); } catch (e) { toast(String(e)); }
  $('#a-push').classList.remove('busy');
};
const logs = { dev: [], deploy: [] };
$('#a-dev').onclick = async () => {
  if (S.tasks.dev) return showLog('dev');
  try { const label = await invoke('task_start', { kind: 'dev' }); S.tasks.dev = { url: null }; logs.dev = []; $('#a-dev').classList.add('on'); toast(`Subindo: ${label} (clique de novo para ver o log)`); }
  catch (e) { toast(`Não consegui subir o servidor: ${e}`); }
};
$('#a-deploy').onclick = async () => {
  if (S.tasks.deploy) return showLog('deploy');
  const ok = T ? await T.dialog.ask(`Rodar o deploy?\n\n${S.deploy.label}`, { title: 'Deploy', kind: 'warning', okLabel: 'Fazer deploy', cancelLabel: 'Cancelar' }) : false;
  if (!ok) return;
  try { await invoke('task_start', { kind: 'deploy' }); S.tasks.deploy = {}; logs.deploy = []; $('#a-deploy').classList.add('busy'); showLog('deploy'); }
  catch (e) { toast(String(e)); }
};
function showLog(kind) {
  const url = S.tasks[kind]?.url, running = !!S.tasks[kind];
  $('#sheet').classList.add('wide');
  const s = sheet(`<h3>${kind === 'dev' ? 'Servidor local' : 'Deploy'}${running ? ' <span class="muted">rodando</span>' : ''}</h3><pre id="log"></pre>
    <div class="decide-bar">${url ? `<button class="btn ghost press" id="l-open" title="${esc(url)}">Abrir no navegador</button>` : ''}${running ? '<button class="btn ghost press" id="l-stop">Parar</button>' : ''}<button class="btn primary press" id="l-close">Fechar</button></div>`);
  s.querySelector('#l-close').onclick = closeOverlays;
  s.querySelector('#l-open')?.addEventListener('click', () => invoke('open_url', { url }));
  s.querySelector('#l-stop')?.addEventListener('click', () => { invoke('task_stop', { kind }).catch(e => toast(String(e))); closeOverlays(); });
  drawLog(kind);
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
    else if (exit && exit !== 0 && logs.dev.length) { toast(`O servidor parou com erro (código ${exit})`); showLog('dev'); }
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
render('panel', 'stack', 'building', 'decision', 'git', 'convo');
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

// ---------- desempenho do app em teste (o servidor local do ▷) ----------
// CPU/RAM do grupo de processos do servidor e tempo de resposta HTTP, a cada 3 s, só com a janela visível.
R.perf = () => {};
async function pollPerf() {
  if (!document.hidden && T && S.root) {
    try {
      const p = await invoke('perf_stats', { url: S.tasks.dev?.url || null });
      $('#pf-state').textContent = p.running ? 'rodando' : 'parado';
      $('#pf-hint').classList.toggle('hidden', p.running); $('#pf-grid').classList.toggle('hidden', !p.running);
      if (p.running) {
        $('#pf-http').textContent = p.http_ms != null ? `${p.http_ms} ms · ${p.status}` : (S.tasks.dev?.url ? 'sem resposta' : 'aguardando URL');
        $('#pf-http').className = p.status >= 500 || (p.http_ms == null && S.tasks.dev?.url) ? 'bad' : p.http_ms > 800 ? 'warn' : '';
        $('#pf-cpu').textContent = `${p.cpu.toFixed(1)}%`;
        $('#pf-ram').textContent = `${p.rss_mb.toFixed(0)} MB`;
        $('#pf-procs').textContent = p.procs;
        $('#pf-url').textContent = S.tasks.dev?.url || '—';
      }
    } catch {}
  }
  setTimeout(pollPerf, 3000);
}
pollPerf();

// ---------- modo de permissão ----------
const pmode = $('#pmode');
pmode.value = store.get('perm-mode') || 'acceptEdits';
pmode.onchange = () => {
  store.set('perm-mode', pmode.value);
  invoke('agent_control', { requestId: 'mode-' + Date.now(), request: { subtype: 'set_permission_mode', mode: pmode.value } }).catch(e => toast(String(e)));
};

// ---------- sidebars arrastáveis até sumir (como no Claude) ----------
// Abaixo de 120 px recolhe; a alça fica na borda da janela para reabrir. ⌘B (esquerda) e ⌘⌥B (direita).
(() => {
  const app = $('.app'), root = document.documentElement;
  const DEF = { l: 248, r: 300 }, MAX = { l: 420, r: 520 }, MIN = { l: 180, r: 220 }, COLLAPSE = 120;
  const key = s => s === 'l' ? 'w-left' : 'w-right';
  const w = { l: +(store.get('w-left') ?? DEF.l), r: +(store.get('w-right') ?? DEF.r) };
  const last = { l: w.l || DEF.l, r: w.r || DEF.r }; // largura para reabrir
  const apply = () => {
    root.style.setProperty('--w-left', w.l + 'px'); root.style.setProperty('--w-right', w.r + 'px');
    document.body.classList.toggle('collapsed-l', w.l === 0); document.body.classList.toggle('collapsed-r', w.r === 0);
  };
  const save = s => store.set(key(s), w[s]);
  const toggle = s => { if (w[s]) { last[s] = w[s]; w[s] = 0; } else w[s] = last[s] || DEF[s]; apply(); save(s); };
  apply();
  for (const side of ['l', 'r']) {
    const grip = h('div', `grip grip-${side}`); grip.title = 'Arraste para redimensionar ou esconder · duplo clique alterna'; app.append(grip);
    let start = null;
    grip.addEventListener('pointerdown', e => { start = { x: e.clientX, w: w[side] }; try { grip.setPointerCapture(e.pointerId); } catch {} document.body.classList.add('resizing-x'); });
    grip.addEventListener('pointermove', e => {
      if (!start) return;
      const want = start.w + (side === 'l' ? e.clientX - start.x : start.x - e.clientX);
      w[side] = want < COLLAPSE ? 0 : Math.round(Math.min(MAX[side], Math.max(MIN[side], want)));
      apply();
    });
    grip.addEventListener('pointerup', () => { if (!start) return; start = null; document.body.classList.remove('resizing-x'); if (w[side]) last[side] = w[side]; save(side); });
    grip.addEventListener('dblclick', () => toggle(side));
  }
  addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); toggle(e.altKey ? 'r' : 'l'); }
  });
})();

// ---------- conversas salvas (lidas do claude pelo Rust) ----------
function clearChat() {
  $('#convo-list').replaceChildren(); $('#convo').classList.remove('has'); live = null; botBody = null;
  S.turn = newTurn(); stepOfTool.clear(); S.todos = []; render('building', 'convo');
}
// Mostra a conversa salva e faz o próximo pedido continuar nela (--resume). Zero token.
async function restoreSession(id, quiet = false) {
  try {
    const msgs = await invoke('session_load', { id });
    if (!msgs.length) return;
    clearChat();
    for (const m of msgs) {
      if (m.role === 'user') addMsg('m-user', esc(m.text));
      else if (m.role === 'assistant') { const el = addMsg('m-text', md(m.text) + COPY_BTN); el.dataset.md = m.text; }
      else { const [name, target] = m.text.split('\t'); toolDone(addTool(name, '', { description: target }), name, '', false); }
    }
    addMsg('m-meta', 'conversa anterior · o próximo pedido continua daqui');
    await invoke('agent_resume', { id });
    store.set('last-session:' + S.root, id);
    stick(true);
  } catch (e) { if (!quiet) toast(String(e)); }
}
async function newChat() {
  if (S.agent === 'working') return toast('Espere o agente terminar (⌘. interrompe)');
  clearChat(); store.set('last-session:' + S.root, '');
  try { await invoke('agent_resume', { id: null }); } catch (e) { toast(String(e)); }
  ask.focus();
}
const agoS = t => { const d = Date.now() / 1000 - t; return d < 3600 ? `${Math.max(1, Math.round(d / 60))} min` : d < 86400 ? `${Math.round(d / 3600)} h` : `${Math.round(d / 86400)} d`; };
$('#open-chats').onclick = async () => {
  if (!S.root) return toast('Abra um projeto primeiro');
  let list = []; try { list = await invoke('sessions_list'); } catch (e) { return toast(String(e)); }
  const cur = store.get('last-session:' + S.root);
  const s = sheet(`<h3>Conversas deste projeto</h3>
    <div class="chat-list">${list.map(c => `<button class="press${c.id === cur ? ' on' : ''}" data-id="${esc(c.id)}"><span>${esc(c.title)}</span><small>${agoS(c.modified)}</small></button>`).join('') || '<p class="muted">Nenhuma conversa salva ainda.</p>'}</div>
    <div class="decide-bar"><button class="btn primary press" id="chat-new">Nova conversa</button></div>`);
  s.querySelectorAll('[data-id]').forEach(b => b.onclick = () => { closeOverlays(); restoreSession(b.dataset.id); });
  s.querySelector('#chat-new').onclick = () => { closeOverlays(); newChat(); };
};
addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'n') { e.preventDefault(); newChat(); }
  // ⌘. interrompe o agente
  if ((e.metaKey || e.ctrlKey) && e.key === '.' && S.agent === 'working') { e.preventDefault(); invoke('agent_control', { requestId: 'int-' + Date.now(), request: { subtype: 'interrupt' } }); toast('Interrompendo…'); }
});
listen('tray-new-chat', () => newChat());
// Instância única: abrir o app de novo com uma pasta abre aquele projeto aqui.
listen('open-project', path => openProject(path));

// ---------- projetos recentes ----------
function rememberProject(root) {
  const list = JSON.parse(store.get('recent-projects') || '[]').filter(p => p !== root);
  list.unshift(root); store.set('recent-projects', JSON.stringify(list.slice(0, 8)));
}
$('#open').onclick = () => {
  const list = JSON.parse(store.get('recent-projects') || '[]').filter(p => p !== S.root);
  const s = sheet(`<h3>Abrir projeto</h3><div class="chat-list">${list.length ? '' : '<p class="muted">Nenhum projeto recente.</p>'}${list.map(p => `<button class="press" data-p="${esc(p)}"><span>${esc(p.split('/').pop())}</span><small>${esc(p.replace(/^\/Users\/[^/]+/, '~'))}</small></button>`).join('')}</div>
    <div class="decide-bar"><button class="btn ghost press" id="new-project">Criar projeto…</button><button class="btn primary press" id="open-other">Abrir outra pasta…</button></div>`);
  s.querySelector('#new-project').onclick = e => { e.stopPropagation(); createProject(); };
  s.querySelectorAll('[data-p]').forEach(b => b.onclick = () => { closeOverlays(); openProject(b.dataset.p); });
  s.querySelector('#open-other').onclick = () => { closeOverlays(); openProject(); };
};

// ---------- diff do arquivo aberto (git, sem token) ----------
$('#file-diff').onclick = async () => {
  const body = $('#file-body'), ed = body.querySelector('.fo-body');
  S.diff = !S.diff; $('#file-diff').textContent = S.diff ? 'Editar' : 'Diff';
  body.querySelector('.diffview')?.remove();
  if (ed) ed.hidden = S.diff;
  if (!S.diff) return;
  try {
    const text = await invoke('git_diff', { path: S.file });
    const rows = text.split('\n').filter(l => !/^(diff --git|index |--- |\+\+\+ |new file mode)/.test(l))
      .map(l => `<div class="${l.startsWith('@@') ? 'hunk' : l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : ''}">${esc(l) || ' '}</div>`).join('');
    body.insertAdjacentHTML('beforeend', `<div class="diffview">${rows || '<p class="muted">Sem mudanças em relação ao último commit.</p>'}</div>`);
  } catch (e) { body.insertAdjacentHTML('beforeend', `<p class="empty diffview">${esc(String(e))}</p>`); }
};

// ---------- skills do sapo (cartões visuais; usar = /skill no composer) ----------
const SKILL_ICON = [[/aws|amazon|bedrock|sagemaker/, 'amazonwebservices'], [/cloudflare|workers|wrangler/, 'cloudflare'], [/neon|postgres/, 'postgresql'],
  [/postman/, 'postman'], [/figma/, 'figma'], [/github/, 'github'], [/stripe/, 'stripe'], [/react/, 'react'], [/rust/, 'rust'], [/python/, 'python'],
  [/docker/, 'docker'], [/vercel/, 'vercel'], [/supabase/, 'supabase'], [/claude|anthropic/, 'claude']];
const skillIcon = n => SKILL_ICON.find(([re]) => re.test(n.toLowerCase()))?.[1];
function skillBadge(name) {
  const slug = skillIcon(name);
  return slug && COLORS[slug] ? `<span class="ico" style="--m:url(icons/${slug}.svg);background:${readable(COLORS[slug])}"></span>` : `<span class="sk-letter">${esc(name.replace(/^[^a-z]*/i, '')[0] || '?').toUpperCase()}</span>`;
}
// Quando o agente usa uma skill, o sapo anuncia (animação curta, termina sozinha).
function skillPop(name) {
  const el = $('#skill-pop');
  el.innerHTML = `<img src="${$('#mascot-img').src}" alt="">${skillBadge(name)}<span>usando <b>${esc(name)}</b></span>`;
  el.classList.remove('hidden', 'go'); void el.offsetWidth; el.classList.add('go');
  clearTimeout(skillPop.t); skillPop.t = setTimeout(() => el.classList.add('hidden'), 4000);
}

// ---------- revisão visual de stack e arquitetura com você ----------
// Stack: confirme ou esconda (salvo em .sapo/stack.json). Arquitetura: incorpore ou ignore propostas.
let rvStep = 'stack';
S.hiddenStack = [];
async function loadStackPrefs() {
  try { S.hiddenStack = JSON.parse(await invoke('read_file', { path: '.sapo/stack.json' })).hidden || []; } catch { S.hiddenStack = []; }
  render('stack');
}
async function saveStackPrefs() {
  try { await invoke('arch_patch', { patches: [] }); } catch {} // garante a pasta .sapo
  try { await invoke('write_file', { path: '.sapo/stack.json', content: JSON.stringify({ hidden: S.hiddenStack }, null, 2) + '\n', expectedHash: null }); } catch (e) { toast(String(e)); }
}
function drawReview() {
  document.querySelectorAll('.rv-steps li').forEach(li => li.classList.toggle('on', li.dataset.step === rvStep));
  const body = $('#rv-body');
  if (rvStep === 'stack') {
    body.innerHTML = `<p class="muted">Detectado nos manifestos do projeto. Clique para esconder o que vocês não usam mais.</p><div class="rv-grid">${S.stack.map(t => `
      <button class="rv-card press${S.hiddenStack.includes(t.icon) ? ' off' : ''}" data-icon="${esc(t.icon)}">
        <span class="ico" style="--m:url(icons/${t.icon}.svg);background:${readable(COLORS[t.icon])}"></span><b>${esc(t.name)}</b><small>${esc(t.source)}</small><em>${S.hiddenStack.includes(t.icon) ? 'escondido' : t.kind === 'infra' ? 'infra' : 'stack'}</em></button>`).join('')}</div>`;
    body.querySelectorAll('.rv-card').forEach(c => c.onclick = () => {
      const i = c.dataset.icon; S.hiddenStack = S.hiddenStack.includes(i) ? S.hiddenStack.filter(x => x !== i) : [...S.hiddenStack, i];
      drawReview(); render('stack'); saveStackPrefs();
    });
    $('#rv-back').classList.add('hidden'); $('#rv-next').textContent = 'Próximo: arquitetura';
  } else {
    const bs = (S.arch?.blocks || []).filter(b => b.status !== 'ignored');
    const proposed = bs.filter(b => b.status === 'proposed');
    body.innerHTML = `<p class="muted">${proposed.length ? `${proposed.length} bloco${proposed.length > 1 ? 's' : ''} novo${proposed.length > 1 ? 's' : ''} para revisar.` : 'Nada pendente. Estes são os blocos da arquitetura.'}</p>
      <div class="rv-grid">${[...proposed, ...bs.filter(b => b.status !== 'proposed')].map(b => { const { main, pre } = prettyName(b); return `
      <div class="rv-card ${b.status}" data-id="${esc(b.id)}">${b.tech[0] ? `<span class="ico" style="--m:url(icons/${b.tech[0]}.svg);background:${readable(COLORS[b.tech[0]])}"></span>` : '<span class="ico-none"></span>'}
        <b>${pre ? `<small>${esc(pre)}</small>` : ''}${esc(main)}</b><small>${esc(KIND[b.kind] || b.kind)} · ${b.files.length} arq.</small>
        ${b.status === 'proposed' ? '<span class="rv-act"><button class="btn ghost press" data-r="ignore">Ignorar</button><button class="btn primary press" data-r="accept">Incorporar</button></span>' : '<span class="rv-act"><button class="btn ghost press" data-r="ignore">Esconder</button></span>'}</div>`; }).join('')}</div>`;
    body.querySelectorAll('[data-r]').forEach(btn => btn.onclick = async () => {
      const id = btn.closest('.rv-card').dataset.id;
      S.arch = await invoke('arch_patch', { patches: [{ id, review: btn.dataset.r }] }); render('arch'); drawReview();
    });
    $('#rv-back').classList.remove('hidden'); $('#rv-next').textContent = 'Concluir';
  }
}
$('#open-review').onclick = () => { if (!S.root) return toast('Abra um projeto primeiro'); rvStep = 'stack'; go('review'); drawReview(); };
$('#rv-next').onclick = () => { if (rvStep === 'stack') { rvStep = 'arch'; drawReview(); } else { go('none'); toast('Revisão salva'); } };
$('#rv-back').onclick = () => { rvStep = 'stack'; drawReview(); };

// ---------- criar projeto ----------
async function createProject() {
  const recent = JSON.parse(store.get('recent-projects') || '[]')[0];
  const base = recent ? recent.slice(0, recent.lastIndexOf('/')) : '';
  const s = sheet(`<h3>Criar projeto</h3>
    <input id="np-name" placeholder="nome-do-projeto" autocomplete="off" spellcheck="false">
    <div class="np-where"><span class="muted">em</span> <code id="np-parent">${esc(base || 'escolha uma pasta')}</code> <button class="btn ghost press" id="np-pick">Trocar…</button></div>
    <p class="muted">Cria a pasta com git e um README, e abre aqui.</p>
    <div class="decide-bar"><button class="btn primary press" id="np-ok">Criar</button></div>`);
  let parent = base;
  s.querySelector('#np-pick').onclick = async () => { const p = T && await T.dialog.open({ directory: true, title: 'Onde criar o projeto' }); if (p) { parent = p; s.querySelector('#np-parent').textContent = p; } };
  const ok = async () => {
    if (!parent) return toast('Escolha onde criar');
    try { const path = await invoke('create_project', { parent, name: s.querySelector('#np-name').value }); closeOverlays(); await openProject(path); toast('Projeto criado 🐸'); }
    catch (e) { toast(String(e)); }
  };
  s.querySelector('#np-ok').onclick = ok;
  s.querySelector('#np-name').onkeydown = e => { if (e.key === 'Enter') ok(); };
  const inp = s.querySelector('#np-name'); requestAnimationFrame(() => { inp.focus(); inp.select(); });
}

// ---------- skills de arquitetura (regras de system design em Rust, zero tokens) ----------
const RULE_ICON = { cycle: '↻', layer: '⇅', hub: '◎', large: '▦' };
R.insights = () => {
  const list = S.insights || [];
  $('#insights').innerHTML = list.length ? list.slice(0, 6).map(i => `<button class="ins ${i.level} press" data-b="${esc(i.blocks[0])}" title="${esc(i.detail)}"><i>${RULE_ICON[i.rule] || '•'}</i><span><b>${esc(i.title)}</b><small>${esc(i.detail)}</small></span></button>`).join('')
    : (S.arch ? '<p class="ins-ok">✓ Nenhum problema de arquitetura encontrado</p>' : '');
  $('#insights').querySelectorAll('.ins').forEach(b => b.onclick = () => { go('architecture'); flashIds = new Set([b.dataset.b]); render('archlist'); });
};
