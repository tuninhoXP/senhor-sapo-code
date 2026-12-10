// Gestão de arquivos: menu de contexto na árvore, criar/renomear/mover/apagar e editor.
// Conversa com o app.js por window.sapo (openFile, closePanel) e expõe window.sapoEditor;
// com o Rust pelos comandos write_file / create_entry / rename_entry / delete_entry / reveal_entry.
// A árvore se atualiza sozinha pelo watcher de arquivos do app.

const T = window.__TAURI__;
const invoke = (cmd, args) => (T ? T.core.invoke(cmd, args) : Promise.reject(new Error('Abra pelo app Senhor Sapo Code')));
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const say = msg => {
  const t = $('#toast'); if (!t) return;
  t.textContent = msg; t.classList.add('show');
  clearTimeout(say.t); say.t = setTimeout(() => t.classList.remove('show'), 4000);
};
const parentOf = p => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const baseOf = p => p.slice(p.lastIndexOf('/') + 1);
const join = (dir, name) => (dir ? `${dir}/${name}` : name);
const isDirRow = row => !!row?.querySelector('.caret');

// FNV-1a 32 bits sobre os bytes UTF-8: o Rust calcula o mesmo para detectar edição concorrente.
function fnv(text) {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(text)) { h ^= b; h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

// ---------- menu de contexto ----------
const menu = document.createElement('div');
menu.className = 'fo-menu hidden';
document.body.append(menu);
function closeMenu() { menu.classList.add('hidden'); }
addEventListener('pointerdown', e => { if (!e.target.closest('.fo-menu')) closeMenu(); }, true);
addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });

function openMenu(x, y, items) {
  menu.innerHTML = items.map((it, i) => it === '-' ? '<hr>' : `<button data-i="${i}" class="${it.danger ? 'danger' : ''}">${esc(it.label)}${it.key ? `<kbd>${it.key}</kbd>` : ''}</button>`).join('');
  menu.querySelectorAll('button').forEach(b => b.onclick = () => { closeMenu(); items[+b.dataset.i].run(); });
  menu.classList.remove('hidden');
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.min(x, innerWidth - r.width - 8) + 'px';
  menu.style.top = Math.min(y, innerHeight - r.height - 8) + 'px';
}

document.addEventListener('contextmenu', e => {
  const tree = e.target.closest('#tree'); if (!tree) return;
  e.preventDefault();
  const row = e.target.closest('.row');
  const path = row?.dataset.path || '';
  const dir = row ? (isDirRow(row) ? path : parentOf(path)) : '';
  const items = [
    { label: 'Novo arquivo', run: () => ask(dir, 'file') },
    { label: 'Nova pasta', run: () => ask(dir, 'dir') },
  ];
  if (row) {
    if (!isDirRow(row)) items.unshift({ label: 'Abrir', key: '↵', run: () => window.sapo?.openFile(path) }, '-');
    items.push('-',
      { label: 'Renomear', run: () => ask(parentOf(path), 'rename', path) },
      { label: 'Copiar caminho', run: () => navigator.clipboard?.writeText(path).then(() => say('Caminho copiado')) },
      { label: 'Mostrar no Finder', run: () => invoke('reveal_entry', { path }).catch(err => say(String(err))) },
      '-',
      { label: 'Mover para a Lixeira', danger: true, run: () => trash(path) });
  }
  openMenu(e.clientX, e.clientY, items);
});

// ---------- criar / renomear (campo inline, na posição do item) ----------
function ask(dir, mode, from) {
  const anchor = (from && document.querySelector(`.row[data-path="${CSS.escape(from)}"]`))
    || (dir && document.querySelector(`.row[data-path="${CSS.escape(dir)}"]`)) || $('#tree');
  const r = anchor.getBoundingClientRect();
  const box = document.createElement('form');
  box.className = 'fo-ask';
  box.innerHTML = `<input spellcheck="false" autocomplete="off" placeholder="${mode === 'dir' ? 'nome-da-pasta' : mode === 'file' ? 'nome.ext' : ''}"><small>${esc(dir ? dir + '/' : 'raiz do projeto')}</small>`;
  box.style.left = (r.left + 8) + 'px';
  box.style.top = (from || dir ? r.bottom + 2 : r.top + 4) + 'px';
  document.body.append(box);
  const input = box.querySelector('input');
  if (from) { input.value = baseOf(from); const dot = input.value.lastIndexOf('.'); input.setSelectionRange(0, dot > 0 ? dot : input.value.length); }
  input.focus();
  const done = () => box.remove();
  input.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); done(); } });
  input.addEventListener('blur', () => setTimeout(done, 120));
  box.onsubmit = async e => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name || name.includes('..') || name.startsWith('/')) return say('Nome inválido');
    try {
      if (mode === 'rename') {
        const to = join(dir, name);
        if (to !== from) { await invoke('rename_entry', { from, to }); say(`Renomeado para ${to}`); }
      } else {
        const path = join(dir, name);
        await invoke('create_entry', { path, dir: mode === 'dir' });
        if (mode === 'file') window.sapo?.openFile(path, true);
        else say(`Pasta ${path} criada`);
      }
      done();
    } catch (err) { say(String(err)); }
  };
}

async function trash(path) {
  const ok = T?.dialog ? await T.dialog.ask(`Mover "${path}" para a Lixeira?\n\nDá para recuperar pela Lixeira do macOS.`, { title: 'Apagar', kind: 'warning', okLabel: 'Mover para a Lixeira', cancelLabel: 'Cancelar' }) : confirm(`Mover ${path} para a Lixeira?`);
  if (!ok) return;
  try { await invoke('delete_entry', { path }); say(`${path} foi para a Lixeira`); if (editor.path === path) { setDirty(false); window.sapo?.closePanel(); } }
  catch (err) { say(String(err)); }
}

// ---------- arrastar para mover ----------
// As linhas são recriadas pelo app.js; marca como arrastáveis sempre que a árvore muda.
const tree = $('#tree');
new MutationObserver(() => tree.querySelectorAll('.row:not([draggable])').forEach(r => r.setAttribute('draggable', 'true')))
  .observe(tree, { childList: true, subtree: true });
tree.querySelectorAll('.row').forEach(r => r.setAttribute('draggable', 'true'));
let dragging = null;
tree.addEventListener('dragstart', e => {
  const row = e.target.closest('.row'); if (!row) return;
  dragging = row.dataset.path; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', dragging);
});
const dropTarget = e => { const row = e.target.closest('.row'); return row ? (isDirRow(row) ? row.dataset.path : parentOf(row.dataset.path)) : ''; };
tree.addEventListener('dragover', e => {
  if (!dragging) return;
  e.preventDefault();
  tree.querySelectorAll('.fo-drop').forEach(x => x.classList.remove('fo-drop'));
  const dir = dropTarget(e);
  (dir ? tree.querySelector(`.row[data-path="${CSS.escape(dir)}"]`) : tree)?.classList.add('fo-drop');
});
tree.addEventListener('dragleave', e => { if (!tree.contains(e.relatedTarget)) tree.querySelectorAll('.fo-drop').forEach(x => x.classList.remove('fo-drop')); });
tree.addEventListener('drop', async e => {
  e.preventDefault();
  tree.querySelectorAll('.fo-drop').forEach(x => x.classList.remove('fo-drop'));
  const from = dragging; dragging = null; if (!from) return;
  const dir = dropTarget(e), to = join(dir, baseOf(from));
  if (to === from || (dir + '/').startsWith(from + '/')) return;
  try { await invoke('rename_entry', { from, to }); say(`Movido para ${dir || 'a raiz'}`); } catch (err) { say(String(err)); }
});
tree.addEventListener('dragend', () => { dragging = null; });

// ---------- editor ----------
// Abre direto no clique (como no VS Code), dentro do modal central do app.js.
const editor = { path: null, hash: 0, dirty: false };
const ed = document.createElement('div');
ed.className = 'fo-body';
ed.innerHTML = `<pre class="fo-gutter"></pre><textarea spellcheck="false" autocapitalize="off" autocomplete="off" wrap="off"></textarea>`;
const ta = ed.querySelector('textarea'), gutter = ed.querySelector('.fo-gutter');
let lines = 0;
function syncGutter() {
  const n = ta.value.split('\n').length;
  if (n !== lines) { lines = n; let g = ''; for (let i = 1; i <= n; i++) g += i + '\n'; gutter.textContent = g; }
  gutter.scrollTop = ta.scrollTop;
}
function setDirty(d) { editor.dirty = d; const st = $('#file-state'); if (st) st.textContent = d ? '● não salvo' : ''; }
ta.addEventListener('input', () => { syncGutter(); setDirty(true); });
ta.addEventListener('scroll', () => { gutter.scrollTop = ta.scrollTop; }, { passive: true });
ta.addEventListener('keydown', e => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const { selectionStart: a, selectionEnd: b } = ta;
    ta.setRangeText('  ', a, b, 'end'); ta.dispatchEvent(new Event('input'));
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
});

async function open(path, mount, isNew = false) {
  const text = isNew ? '' : await invoke('read_file', { path });
  editor.path = path; editor.hash = fnv(text);
  ta.value = text; lines = 0; setDirty(false);
  mount.replaceChildren(ed); syncGutter();
  ta.focus(); ta.setSelectionRange(0, 0); ta.scrollTop = 0;
}
async function save() {
  if (!editor.path) return;
  try {
    await invoke('write_file', { path: editor.path, content: ta.value, expectedHash: editor.hash });
    editor.hash = fnv(ta.value); setDirty(false); say(`${editor.path} salvo`);
  } catch (err) { say(String(err)); }
}
// O agente editou o arquivo aberto: recarrega se não houver mudança sua por salvar.
async function reload(path) {
  if (editor.path !== path || editor.dirty) return;
  const text = await invoke('read_file', { path }).catch(() => null);
  if (text == null || fnv(text) === editor.hash) return;
  const pos = ta.selectionStart, top = ta.scrollTop;
  ta.value = text; editor.hash = fnv(text); lines = 0; syncGutter();
  ta.setSelectionRange(Math.min(pos, text.length), Math.min(pos, text.length)); ta.scrollTop = top;
}
window.sapoEditor = {
  open, save, reload,
  get dirty() { return editor.dirty; },
  get path() { return editor.path; },
  // Fecha (descarta) só depois de confirmar quando há mudança por salvar.
  release(force = false) { if (!force && editor.dirty && !confirm(`Fechar ${editor.path} sem salvar?`)) return false; editor.path = null; setDirty(false); return true; },
};
