//! Senhor Sapo Code: ponte entre o `sapo-core` e a UI (Tauri).
//!
//! Eventos para a UI:
//! - `agent`: eventos do claude (`{kind, data}`) e status (`{kind: "status", data}`).
//! - `fs`: arquivos mudaram (já com o git recalculado).
//! - `task`: saída do servidor local / deploy.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use notify_debouncer_mini::{new_debouncer, notify::RecursiveMode, Debouncer};
use sapo_core::protocol::{Event, PermissionDecision, PermissionRequest};
use sapo_core::{arch, graph, stack, tasks, workspace, Session, SessionConfig};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::mpsc;

/// Sessão parada por este tempo é encerrada; volta com `--resume` na próxima mensagem.
const IDLE: Duration = Duration::from_secs(10 * 60);
/// Pede ao agente para expor decisões de arquitetura como escolhas visuais.
const DECISION_PROMPT: &str = "Quando houver uma decisão de arquitetura relevante (banco, framework, estrutura, \
protocolo, hospedagem), não decida sozinho: use a ferramenta AskUserQuestion com 2 a 4 alternativas reais, \
trade-offs objetivos na description e, no preview, um diagrama curto em texto de como cada opção ficaria neste projeto. \
O projeto mantém a arquitetura em .sapo/architecture.json (blocos com id, name, kind, responsibility, status, x, y). \
Ao planejar módulos que ainda não existem, você pode adicionar blocos com status \"proposed\" e id igual à pasta futura; \
o usuário revisa antes de incorporar. Nunca altere x/y nem remova blocos existentes.";

#[derive(Default)]
struct AppState {
    root: Mutex<Option<PathBuf>>,
    agent: Mutex<Option<mpsc::Sender<Cmd>>>,
    watcher: Mutex<Option<Debouncer<notify_debouncer_mini::notify::RecommendedWatcher>>>,
    tasks: Mutex<HashMap<String, u32>>,
}

enum Cmd {
    Warm,
    /// Continua uma conversa salva (`Some(id)`) ou começa uma nova (`None`).
    Resume(Option<String>),
    Send(String),
    Decide(String, PermissionDecision),
    Control(String, Value),
}

type Res<T> = Result<T, String>;

fn root(state: &State<AppState>) -> Res<PathBuf> {
    state.root.lock().unwrap().clone().ok_or_else(|| "Nenhum projeto aberto".into())
}

// ---------- projeto ----------

#[derive(Serialize)]
struct Project {
    root: String,
    name: String,
    tree: Vec<workspace::Entry>,
    git: Option<workspace::GitState>,
    stack: Vec<stack::Tech>,
    dev: Option<tasks::ProjectCommand>,
    deploy: Option<tasks::ProjectCommand>,
}

#[tauri::command]
async fn open_project(app: AppHandle, state: State<'_, AppState>, path: String) -> Res<Project> {
    let root = PathBuf::from(&path).canonicalize().map_err(|e| e.to_string())?;
    *state.root.lock().unwrap() = Some(root.clone());
    *state.agent.lock().unwrap() = None; // encerra a sessão do projeto anterior
    *state.watcher.lock().unwrap() = Some(watch(app.clone(), root.clone()).map_err(|e| e.to_string())?);
    ensure_agent(&app, &state, &root).send(Cmd::Warm).await.map_err(|e| e.to_string())?;

    let r = root.clone();
    tauri::async_runtime::spawn_blocking(move || Project {
        name: r.file_name().unwrap_or_default().to_string_lossy().into_owned(),
        tree: workspace::tree(&r, 20_000),
        git: workspace::git_state(&r),
        stack: stack::detect(&r),
        dev: tasks::dev(&r),
        deploy: tasks::deploy(&r),
        root: r.to_string_lossy().into_owned(),
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn refresh_tree(state: State<'_, AppState>) -> Res<Vec<workspace::Entry>> {
    let r = root(&state)?;
    tauri::async_runtime::spawn_blocking(move || workspace::tree(&r, 20_000)).await.map_err(|e| e.to_string())
}

#[derive(Serialize)]
struct ArchState {
    arch: arch::Architecture,
    report: arch::SyncReport,
}

/// Lê `.sapo/architecture.json`, junta com a análise estática atual e salva se algo mudou.
#[tauri::command]
async fn arch_sync(state: State<'_, AppState>) -> Res<ArchState> {
    let r = root(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut a = arch::load(&r).unwrap_or_default();
        let report = arch::sync(&mut a, &graph::build(&r, 5_000), &stack::detect(&r));
        if report.changed {
            arch::save(&r, &a).map_err(|e| e.to_string())?;
        }
        Ok(ArchState { arch: a, report })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Só lê o arquivo (quando o agente ou o usuário o editou).
#[tauri::command]
fn arch_load(state: State<'_, AppState>) -> Res<Option<arch::Architecture>> {
    Ok(arch::load(&root(&state)?))
}

/// Regras de system design sobre a arquitetura salva (ciclos, camadas, hubs, blocos grandes).
#[tauri::command]
fn arch_insights(state: State<'_, AppState>) -> Res<Vec<sapo_core::insights::Insight>> {
    Ok(arch::load(&root(&state)?).map(|a| sapo_core::insights::analyze(&a)).unwrap_or_default())
}

#[derive(Deserialize)]
struct Patch {
    id: String,
    x: Option<f64>,
    y: Option<f64>,
    responsibility: Option<String>,
    /// accept | ignore
    review: Option<String>,
    note: Option<String>,
    decision: Option<String>,
}

#[tauri::command]
fn arch_patch(state: State<'_, AppState>, patches: Vec<Patch>) -> Res<arch::Architecture> {
    let r = root(&state)?;
    let mut a = arch::load(&r).unwrap_or_default();
    for p in patches {
        let Some(b) = a.blocks.iter_mut().find(|b| b.id == p.id) else { continue };
        if let (Some(x), Some(y)) = (p.x, p.y) {
            b.x = x;
            b.y = y;
        }
        if let Some(t) = p.responsibility {
            b.responsibility = t;
        }
        if let Some(t) = p.note {
            b.history.push(arch::Note { at: arch::now(), text: t });
            if b.history.len() > 50 {
                b.history.remove(0);
            }
        }
        if let Some(t) = p.decision {
            b.decisions.push(arch::Note { at: arch::now(), text: t });
        }
        match p.review.as_deref() {
            Some("accept") => {
                b.status = if b.files.is_empty() && !b.id.contains(':') { "planned" } else { "implemented" }.into();
                b.history.push(arch::Note { at: arch::now(), text: "Incorporado à arquitetura".into() });
                for l in a.links.iter_mut().filter(|l| l.status == "proposed" && (l.from == p.id || l.to == p.id)) {
                    l.status = "implemented".into();
                }
            }
            Some("ignore") => b.status = "ignored".into(),
            _ => {}
        }
    }
    arch::save(&r, &a).map_err(|e| e.to_string())?;
    Ok(a)
}

/// Pasta passada na linha de comando (`senhor-sapo-code <pasta>` ou `open -a ... --args <pasta>`).
#[tauri::command]
fn initial_project() -> Option<String> {
    std::env::args().skip(1).find(|a| !a.starts_with('-') && Path::new(a).is_dir())
}

/// Imagem do projeto como data URL, para o visualizador (até 8 MB).
#[tauri::command]
async fn read_image(state: State<'_, AppState>, path: String) -> Res<String> {
    use base64::Engine;
    let r = root(&state)?;
    let full = r.join(&path).canonicalize().map_err(|e| e.to_string())?;
    if !full.starts_with(&r) {
        return Err("Fora do projeto".into());
    }
    let mime = match full.extension().and_then(|e| e.to_str()).map(str::to_lowercase).as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("ico") => "image/x-icon",
        Some("bmp") => "image/bmp",
        _ => return Err("Formato de imagem não suportado".into()),
    };
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        if std::fs::metadata(&full)?.len() > 8 * 1024 * 1024 {
            return Err(std::io::Error::other("Imagem grande demais para pré-visualizar (máx. 8 MB)"));
        }
        std::fs::read(&full)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    Ok(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

#[tauri::command]
async fn read_file(state: State<'_, AppState>, path: String) -> Res<String> {
    let r = root(&state)?;
    let full = r.join(&path).canonicalize().map_err(|e| e.to_string())?;
    if !full.starts_with(&r) {
        return Err("Fora do projeto".into());
    }
    let meta = std::fs::metadata(&full).map_err(|e| e.to_string())?;
    if meta.len() > 2 * 1024 * 1024 {
        return Err("Arquivo grande demais para pré-visualizar".into());
    }
    let bytes = std::fs::read(full).map_err(|e| e.to_string())?;
    if bytes.iter().take(8000).any(|b| *b == 0) {
        return Err("Arquivo binário: não dá para pré-visualizar como texto".into());
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

// ---------- watcher ----------

fn watch(app: AppHandle, root: PathBuf) -> notify_debouncer_mini::notify::Result<Debouncer<notify_debouncer_mini::notify::RecommendedWatcher>> {
    let ignore = {
        let mut b = ignore::gitignore::GitignoreBuilder::new(&root);
        b.add(root.join(".gitignore"));
        b.build().ok()
    };
    let r = root.clone();
    let mut deb = new_debouncer(Duration::from_millis(350), move |res: notify_debouncer_mini::DebounceEventResult| {
        // Rescan = o SO perdeu eventos: avisa a UI para recarregar tudo.
        let events = match res {
            Ok(notify_debouncer_mini::DebouncedEventBatch::Events(ev)) => ev,
            Ok(_) => {
                let _ = app.emit("fs", json!({"paths": [{"path": "", "exists": false}], "git": workspace::git_state(&r)}));
                return;
            }
            Err(_) => return,
        };
        let mut paths = Vec::new();
        let mut git_changed = false;
        for e in events {
            let Ok(rel) = e.path.strip_prefix(&r) else { continue };
            let rel_s = rel.to_string_lossy().replace('\\', "/");
            if rel_s.starts_with(".git/") || rel_s == ".git" {
                git_changed |= rel_s == ".git/index" || rel_s == ".git/HEAD" || rel_s.starts_with(".git/refs");
                continue;
            }
            if rel_s.split('/').any(|c| c == "node_modules" || c == "target") {
                continue;
            }
            if let Some(ig) = &ignore {
                if ig.matched_path_or_any_parents(rel, e.path.is_dir()).is_ignore() {
                    continue;
                }
            }
            paths.push(json!({"path": rel_s, "exists": e.path.exists()}));
        }
        if paths.is_empty() && !git_changed {
            return;
        }
        let _ = app.emit("fs", json!({"paths": paths, "git": workspace::git_state(&r)}));
    })?;
    deb.watcher().watch(&root, RecursiveMode::Recursive)?;
    Ok(deb)
}

// ---------- agente ----------

fn ensure_agent(app: &AppHandle, state: &State<AppState>, root: &Path) -> mpsc::Sender<Cmd> {
    let mut slot = state.agent.lock().unwrap();
    if let Some(tx) = slot.as_ref().filter(|tx| !tx.is_closed()) {
        return tx.clone();
    }
    let (tx, rx) = mpsc::channel(64);
    tauri::async_runtime::spawn(run_agent(app.clone(), root.to_path_buf(), rx));
    *slot = Some(tx.clone());
    tx
}

fn status(app: &AppHandle, s: &str) {
    if let Some(item) = app.try_state::<TrayStatus>() {
        let label = match s { "working" => "Trabalhando…", "starting" => "Acordando…", "ready" => "Pronto", _ => "Dormindo" };
        let _ = item.0.set_text(format!("Senhor Sapo · {label}"));
    }
    let _ = app.emit("agent", json!({"kind": "status", "data": s}));
}

/// Corta conteúdo grande antes de mandar para a UI (resultado de Read pode ter MBs).
fn trim(v: Value) -> Value {
    match v {
        Value::String(s) if s.len() > 4000 => {
            let mut end = 4000;
            while !s.is_char_boundary(end) {
                end -= 1;
            }
            Value::String(format!("{}…", &s[..end]))
        }
        Value::Array(a) => Value::Array(a.into_iter().map(trim).collect()),
        Value::Object(o) => Value::Object(o.into_iter().map(|(k, v)| (k, trim(v))).collect()),
        v => v,
    }
}

async fn run_agent(app: AppHandle, root: PathBuf, mut rx: mpsc::Receiver<Cmd>) {
    let mut session: Option<Session> = None;
    let mut session_id: Option<String> = None;
    let mut model: Option<String> = None;
    let mut effort: Option<String> = None;
    // Padrão: edições de arquivo não perguntam; comandos (Bash, rede) ainda perguntam.
    let mut mode: Option<String> = Some("acceptEdits".into());
    let mut pending: HashMap<String, PermissionRequest> = HashMap::new();
    let mut busy = false;

    loop {
        tokio::select! {
            cmd = rx.recv() => {
                let Some(cmd) = cmd else { break };
                if let Cmd::Resume(id) = &cmd {
                    session_id = id.clone();
                    if let Some(s) = session.take() { s.shutdown().await; }
                    busy = false; pending.clear(); status(&app, "sleeping");
                    continue;
                }
                // Esforço só entra na abertura do claude: guarda e reinicia a sessão (o --resume mantém a conversa).
                if let Cmd::Control(_, req) = &cmd {
                    if req.get("subtype").and_then(Value::as_str) == Some("sapo_set_effort") {
                        effort = req.get("effort").and_then(Value::as_str).map(str::to_owned);
                        if !busy {
                            if let Some(s) = session.take() { s.shutdown().await; }
                            status(&app, "sleeping");
                        }
                        let _ = app.emit("agent", json!({"kind": "effort", "data": effort}));
                        continue;
                    }
                }
                if session.is_none() {
                    let mut cfg = SessionConfig::new(&root);
                    cfg.resume = session_id.clone();
                    cfg.model = model.clone();
                    cfg.effort = effort.clone();
                    cfg.permission_mode = mode.clone();
                    cfg.append_system_prompt = Some(DECISION_PROMPT.into());
                    status(&app, "starting");
                    match Session::spawn(&cfg).await {
                        Ok(s) => { session = Some(s); status(&app, "ready"); }
                        Err(e) => { let _ = app.emit("agent", json!({"kind": "error", "data": e.to_string()})); continue; }
                    }
                }
                let s = session.as_mut().unwrap();
                let r = match cmd {
                    Cmd::Warm | Cmd::Resume(_) => Ok(()),
                    Cmd::Send(text) => { busy = true; status(&app, "working"); s.send(&text).await }
                    Cmd::Decide(id, d) => match pending.remove(&id) {
                        // "Sempre": aplica as sugestões que o próprio claude mandou no pedido.
                        Some(req) => {
                            let d = match d { PermissionDecision::AllowAlways(_) => PermissionDecision::AllowAlways(req.suggestions.clone()), d => d };
                            s.decide(&req, d).await
                        }
                        None => Ok(()),
                    },
                    Cmd::Control(id, req) => {
                        if req.get("subtype").and_then(Value::as_str) == Some("set_permission_mode") {
                            mode = req.get("mode").and_then(Value::as_str).map(str::to_owned);
                        }
                        if req.get("subtype").and_then(Value::as_str) == Some("set_model") {
                            model = req.get("model").and_then(Value::as_str).map(str::to_owned);
                        }
                        s.control(&id, req).await
                    }
                };
                if let Err(e) = r {
                    let _ = app.emit("agent", json!({"kind": "error", "data": e.to_string()}));
                    session = None;
                }
            }
            ev = async { session.as_mut().unwrap().next_event().await }, if session.is_some() => {
                match ev {
                    Some(Event::Other(_)) => {}
                    Some(ev) => {
                        match &ev {
                            Event::Init { session_id: id, .. } => session_id = Some(id.clone()),
                            Event::Permission(req) => { pending.insert(req.request_id.clone(), req.clone()); }
                            Event::Result { is_error, .. } => { busy = false; status(&app, "ready"); notify_done(&app, *is_error); }
                            _ => {}
                        }
                        let _ = app.emit("agent", trim(serde_json::to_value(&ev).unwrap_or_default()));
                    }
                    None => { session = None; busy = false; pending.clear(); status(&app, "sleeping"); }
                }
            }
            _ = tokio::time::sleep(IDLE), if session.is_some() && !busy => {
                if let Some(s) = session.take() { s.shutdown().await; }
                status(&app, "sleeping");
            }
        }
    }
    if let Some(s) = session {
        s.shutdown().await;
    }
}

#[tauri::command]
async fn agent_send(app: AppHandle, state: State<'_, AppState>, text: String) -> Res<()> {
    let r = root(&state)?;
    ensure_agent(&app, &state, &r).send(Cmd::Send(text)).await.map_err(|e| e.to_string())
}

#[derive(Deserialize)]
struct Decision {
    request_id: String,
    allow: bool,
    #[serde(default)]
    always: bool,
    updated_input: Option<Value>,
    message: Option<String>,
}

#[tauri::command]
async fn agent_decide(app: AppHandle, state: State<'_, AppState>, decision: Decision) -> Res<()> {
    let r = root(&state)?;
    let d = match (decision.allow, decision.updated_input) {
        (true, _) if decision.always => PermissionDecision::AllowAlways(Value::Null),
        (true, Some(input)) => PermissionDecision::AllowWith(input),
        (true, None) => PermissionDecision::Allow,
        (false, _) => PermissionDecision::Deny { message: decision.message.unwrap_or_else(|| "Negado pelo usuário".into()) },
    };
    ensure_agent(&app, &state, &r).send(Cmd::Decide(decision.request_id, d)).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn agent_control(app: AppHandle, state: State<'_, AppState>, request_id: String, request: Value) -> Res<()> {
    let r = root(&state)?;
    ensure_agent(&app, &state, &r).send(Cmd::Control(request_id, request)).await.map_err(|e| e.to_string())
}

// ---------- git ----------

fn run(root: &Path, program: &str, args: &[&str]) -> Res<String> {
    let out = std::process::Command::new(program).current_dir(root).args(args).output().map_err(|e| e.to_string())?;
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)).trim().to_owned();
    if out.status.success() { Ok(text) } else { Err(text) }
}

#[tauri::command]
async fn git_commit(state: State<'_, AppState>, message: String) -> Res<String> {
    let r = root(&state)?;
    if message.trim().is_empty() {
        return Err("Mensagem de commit vazia".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        run(&r, "git", &["add", "-A"])?;
        run(&r, "git", &["commit", "-m", message.trim()])
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_push(state: State<'_, AppState>) -> Res<String> {
    let r = root(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let has_upstream = run(&r, "git", &["rev-parse", "--abbrev-ref", "@{u}"]).is_ok();
        if has_upstream { run(&r, "git", &["push"]) } else { run(&r, "git", &["push", "-u", "origin", "HEAD"]) }
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------- servidor local e deploy ----------

#[tauri::command]
async fn task_start(app: AppHandle, state: State<'_, AppState>, kind: String) -> Res<String> {
    let r = root(&state)?;
    let cmd = match kind.as_str() {
        "dev" => tasks::dev(&r),
        "deploy" => tasks::deploy(&r),
        _ => None,
    }
    .ok_or("Nenhum comando detectado para este projeto")?;
    if state.tasks.lock().unwrap().contains_key(&kind) {
        return Err("Já está rodando".into());
    }

    let mut command = tokio::process::Command::new(&cmd.program);
    command.args(&cmd.args).current_dir(&r).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
    // Grupo de processos próprio: parar/medir pega pnpm -> next -> node juntos.
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    command.creation_flags(0x0000_0200 | 0x0800_0000); // CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW
    let mut child = command
        .spawn()
        .map_err(|e| format!("{}: {e}", cmd.program))?;
    let pid = child.id().unwrap_or_default();
    state.tasks.lock().unwrap().insert(kind.clone(), pid);

    for stream in [child.stdout.take().map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>), child.stderr.take().map(|s| Box::new(s) as _)].into_iter().flatten() {
        let (app, kind) = (app.clone(), kind.clone());
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stream).lines();
            while let Ok(Some(raw)) = lines.next_line().await {
                let line = strip_ansi(&raw); // sem códigos de cor: a URL sai limpa
                let url = local_url(&line);
                let _ = app.emit("task", json!({"kind": kind, "line": line, "url": url}));
            }
        });
    }
    tauri::async_runtime::spawn(async move {
        let code = child.wait().await.ok().and_then(|s| s.code());
        app.state::<AppState>().tasks.lock().unwrap().remove(&kind);
        let _ = app.emit("task", json!({"kind": kind, "exit": code}));
    });
    Ok(cmd.label)
}

#[tauri::command]
fn task_stop(state: State<'_, AppState>, kind: String) -> Res<()> {
    let pid = state.tasks.lock().unwrap().get(&kind).copied().ok_or("Não está rodando")?;
    #[cfg(unix)]
    std::process::Command::new("kill").args(["-TERM", &format!("-{pid}")]).status().map_err(|e| e.to_string())?;
    #[cfg(windows)]
    std::process::Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).status().map_err(|e| e.to_string())?;
    Ok(())
}

// ---------- criar projeto ----------

/// Nome de pasta seguro: sem barras, sem `.`/`..` no começo, sem caracteres de controle.
fn valid_project_name(name: &str) -> bool {
    let n = name.trim();
    !n.is_empty() && n.len() <= 80 && !n.starts_with('.') && !n.contains(['/', '\\', ':']) && !n.chars().any(char::is_control)
}

/// Cria `<pasta>/<nome>` com git e um README, e devolve o caminho para abrir.
#[tauri::command]
async fn create_project(parent: String, name: String) -> Res<String> {
    if !valid_project_name(&name) {
        return Err("Nome inválido: use letras, números, espaço, - ou _".into());
    }
    let parent = PathBuf::from(parent).canonicalize().map_err(|_| "Pasta de destino não existe".to_string())?;
    let dir = parent.join(name.trim());
    if dir.exists() {
        return Err(format!("{} já existe", dir.display()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir(&dir).map_err(|e| e.to_string())?;
        std::fs::write(dir.join("README.md"), format!("# {}\n", name.trim())).map_err(|e| e.to_string())?;
        let _ = std::process::Command::new("git").current_dir(&dir).args(["init", "-q", "-b", "main"]).status();
        Ok(dir.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------- conversas salvas (lidas do próprio claude) ----------

#[tauri::command]
async fn sessions_list(state: State<'_, AppState>) -> Res<Vec<sapo_core::history::SessionInfo>> {
    let r = root(&state)?;
    tauri::async_runtime::spawn_blocking(move || sapo_core::history::list(&r, 30)).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn session_load(state: State<'_, AppState>, id: String) -> Res<Vec<sapo_core::history::Msg>> {
    let r = root(&state)?;
    if !sapo_core::history::valid_id(&id) {
        return Err("Sessão inválida".into());
    }
    tauri::async_runtime::spawn_blocking(move || sapo_core::history::load(&r, &id, 200)).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn agent_resume(app: AppHandle, state: State<'_, AppState>, id: Option<String>) -> Res<()> {
    let r = root(&state)?;
    if id.as_deref().is_some_and(|i| !sapo_core::history::valid_id(i)) {
        return Err("Sessão inválida".into());
    }
    ensure_agent(&app, &state, &r).send(Cmd::Resume(id)).await.map_err(|e| e.to_string())
}

/// Diff do arquivo contra o último commit (arquivo novo: tudo como adicionado).
#[tauri::command]
async fn git_diff(state: State<'_, AppState>, path: String) -> Res<String> {
    let r = root(&state)?;
    inside(&r, &path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let out = std::process::Command::new("git").current_dir(&r).args(["diff", "--no-color", "HEAD", "--", &path]).output().map_err(|e| e.to_string())?;
        let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
        if text.trim().is_empty() {
            // não rastreado: compara com vazio (o git sai com código 1 quando há diferença)
            let out = std::process::Command::new("git").current_dir(&r).args(["diff", "--no-color", "--no-index", "/dev/null", &path]).output().map_err(|e| e.to_string())?;
            text = String::from_utf8_lossy(&out.stdout).into_owned();
        }
        text.truncate(text.floor_char_boundary(400_000));
        Ok(text)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------- barra de menus, aviso de fim ----------

struct TrayStatus(tauri::menu::MenuItem<tauri::Wry>);

/// Ícone "template" da barra de menus a partir do mascote: o corpo vira silhueta e o que é
/// escuro (óculos, olhos) vira recorte. O macOS pinta de branco/preto conforme o tema.
fn frog_template() -> Option<tauri::image::Image<'static>> {
    let src = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png")).ok()?;
    let (w, h, px) = (src.width() as usize, src.height() as usize, src.rgba());
    const S: usize = 44; // 22 pt @2x
    let mut out = vec![0u8; S * S * 4];
    for y in 0..S {
        for x in 0..S {
            let (x0, x1, y0, y1) = (x * w / S, (x + 1) * w / S, y * h / S, (y + 1) * h / S);
            let (mut a, mut n) = (0u32, 0u32);
            for sy in y0..y1.max(y0 + 1) {
                for sx in x0..x1.max(x0 + 1) {
                    let i = (sy * w + sx) * 4;
                    let lum = (px[i] as u32 * 3 + px[i + 1] as u32 * 6 + px[i + 2] as u32) / 10;
                    // verde do corpo opaco = pinta; escuro (óculos/olhos) ou transparente = vazio
                    if px[i + 3] > 128 && lum > 90 { a += 255 }
                    n += 1;
                }
            }
            out[(y * S + x) * 4 + 3] = (a / n.max(1)) as u8;
        }
    }
    Some(tauri::image::Image::new_owned(out, S as u32, S as u32))
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::TrayIconBuilder;
    let status_item = MenuItem::with_id(app, "status", "Senhor Sapo · Dormindo", false, None::<&str>)?;
    let show = MenuItem::with_id(app, "show", "Mostrar janela", true, None::<&str>)?;
    let new_chat = MenuItem::with_id(app, "new", "Nova conversa", true, Some("CmdOrCtrl+N"))?;
    let sep = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit = PredefinedMenuItem::quit(app, Some("Sair do Senhor Sapo"))?;
    let menu = Menu::with_items(app, &[&status_item, &sep, &show, &new_chat, &sep2, &quit])?;
    let mut tray = TrayIconBuilder::with_id("sapo").menu(&menu).show_menu_on_left_click(true).tooltip("Senhor Sapo Code");
    if let Some(icon) = frog_template() {
        tray = tray.icon_templated(icon);
    }
    tray.on_menu_event(|app, ev| match ev.id().as_ref() {
        "show" => show_main(app),
        "new" => { show_main(app); let _ = app.emit("tray-new-chat", ()); }
        _ => {}
    })
    .build(app)?;
    app.manage(TrayStatus(status_item));
    Ok(())
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Fim do turno com a janela em segundo plano: notificação do macOS e o ícone pula no Dock.
fn notify_done(app: &AppHandle, failed: bool) {
    let Some(w) = app.get_webview_window("main") else { return };
    if w.is_focused().unwrap_or(true) {
        return;
    }
    let _ = w.request_user_attention(Some(tauri::UserAttentionType::Informational));
    use tauri_plugin_notification::NotificationExt;
    let _ = app.notification().builder()
        .title("Senhor Sapo Code")
        .body(if failed { "O agente parou com erro." } else { "O agente terminou." })
        .show();
}

/// Remove sequências de cor/estilo do terminal (ESC [ ... letra).
fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for d in chars.by_ref() {
                    if d.is_ascii_alphabetic() { break; }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

/// Desempenho do app que está sendo testado: o servidor local subido pelo botão ▷.
#[derive(Serialize, Default)]
struct ServerStats { running: bool, cpu: f32, rss_mb: f32, procs: u32, http_ms: Option<u64>, status: Option<u16> }

#[tauri::command]
async fn perf_stats(state: State<'_, AppState>, url: Option<String>) -> Res<ServerStats> {
    let pid = state.tasks.lock().unwrap().get("dev").copied();
    let Some(pid) = pid else { return Ok(ServerStats::default()) };
    tauri::async_runtime::spawn_blocking(move || {
        let mut st = ServerStats { running: true, ..Default::default() };
        // O servidor roda num grupo de processos próprio (pnpm -> next -> node...): soma o grupo todo.
        // (No Windows não há `ps`: mostra só a latência HTTP.)
        #[cfg(unix)]
        let out = std::process::Command::new("ps").args(["-axo", "pgid=,pcpu=,rss="]).output().map_err(|e| e.to_string())?.stdout;
        #[cfg(not(unix))]
        let out: Vec<u8> = Vec::new();
        for l in String::from_utf8_lossy(&out).lines() {
            let f: Vec<&str> = l.split_whitespace().collect();
            if f.len() == 3 && f[0] == pid.to_string() {
                st.cpu += f[1].parse::<f32>().unwrap_or(0.0);
                st.rss_mb += f[2].parse::<f32>().unwrap_or(0.0) / 1024.0;
                st.procs += 1;
            }
        }
        if let Some((ms, status)) = url.as_deref().and_then(http_probe) {
            st.http_ms = Some(ms);
            st.status = Some(status);
        }
        Ok(st)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// GET simples na URL local: tempo até a primeira linha da resposta e o código HTTP.
/// Só o endereço local do servidor (nunca links de documentação que aparecem no log).
fn local_url(line: &str) -> Option<String> {
    ["http://localhost", "http://127.0.0.1", "http://0.0.0.0", "https://localhost", "https://127.0.0.1"].iter().find_map(|p| {
        let u = line[line.find(p)?..].split_whitespace().next()?.trim_end_matches(['/', ',', ')']);
        Some(u.replace("0.0.0.0", "localhost"))
    })
}

/// Só localhost/127.0.0.1 (nunca sai da máquina); limite de 2 s.
fn http_probe(url: &str) -> Option<(u64, u16)> {
    use std::io::{BufRead, BufReader, Write};
    let rest = url.strip_prefix("http://")?;
    let (hostport, path) = rest.split_once('/').map_or((rest, "/".to_owned()), |(h, p)| (h, format!("/{p}")));
    let host = hostport.split(':').next()?;
    if host != "localhost" && host != "127.0.0.1" {
        return None;
    }
    let port: u16 = hostport.split(':').nth(1).and_then(|p| p.parse().ok()).unwrap_or(80);
    let start = std::time::Instant::now();
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(2)).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    write!(stream, "GET {path} HTTP/1.1\r\nHost: {hostport}\r\nConnection: close\r\nUser-Agent: senhor-sapo\r\n\r\n").ok()?;
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).ok()?;
    let status = line.split_whitespace().nth(1)?.parse().ok()?;
    Some((start.elapsed().as_millis() as u64, status))
}

/// Abre um link http(s) no navegador padrão (ex.: o servidor local).
#[tauri::command]
fn open_url(url: String) -> Res<()> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("Só links http(s)".into());
    }
    open_with_system(&url, false)
}

/// Abre um link/arquivo com o programa do sistema; `reveal` mostra o arquivo na pasta.
fn open_with_system(target: &str, reveal: bool) -> Res<()> {
    #[cfg(target_os = "macos")]
    let mut c = { let mut c = std::process::Command::new("open"); if reveal { c.arg("-R"); } c.arg(target); c };
    #[cfg(windows)]
    let mut c = if reveal { let mut c = std::process::Command::new("explorer"); c.arg(format!("/select,{target}")); c }
        else { let mut c = std::process::Command::new("cmd"); c.args(["/C", "start", "", target]); c };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut c = { let t = if reveal { Path::new(target).parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default() } else { target.to_owned() };
        let mut c = std::process::Command::new("xdg-open"); c.arg(t); c };
    c.spawn().map_err(|e| e.to_string())?;
    Ok(())
}

// ---------- gestão de arquivos ----------

/// Caminho relativo seguro dentro do projeto. Recusa absolutos, `..` e o próprio `.git`.
fn inside(root: &Path, rel: &str) -> Res<PathBuf> {
    let p = Path::new(rel);
    if rel.is_empty() || p.is_absolute() || p.components().any(|c| !matches!(c, std::path::Component::Normal(_))) {
        return Err(format!("Caminho inválido: {rel}"));
    }
    if p.components().next().is_some_and(|c| c.as_os_str() == ".git") {
        return Err("Não mexo dentro de .git".into());
    }
    let full = root.join(p);
    // O pai precisa existir e continuar dentro do projeto (bloqueia symlinks para fora).
    let parent = full.parent().ok_or("Caminho inválido")?;
    let real_parent = parent.canonicalize().map_err(|_| format!("Pasta não existe: {}", parent.strip_prefix(root).unwrap_or(parent).display()))?;
    if !real_parent.starts_with(root) {
        return Err("Fora do projeto".into());
    }
    Ok(full)
}

/// FNV-1a 32 bits: o editor manda o hash do que leu; se o disco mudou desde então, recusa salvar.
fn fnv(bytes: &[u8]) -> u32 {
    bytes.iter().fold(0x811c9dc5u32, |h, b| (h ^ *b as u32).wrapping_mul(0x01000193))
}

#[tauri::command]
fn write_file(state: State<'_, AppState>, path: String, content: String, expected_hash: Option<u32>) -> Res<()> {
    let r = root(&state)?;
    let full = inside(&r, &path)?;
    if let (Some(h), Ok(cur)) = (expected_hash, std::fs::read(&full)) {
        if fnv(&cur) != h {
            return Err("O arquivo mudou no disco desde que você abriu (talvez o agente o editou). Feche e abra de novo.".into());
        }
    }
    let tmp = full.with_extension("sapo-tmp");
    std::fs::write(&tmp, content.as_bytes()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &full).map_err(|e| e.to_string())
}

#[tauri::command]
fn create_entry(state: State<'_, AppState>, path: String, dir: bool) -> Res<()> {
    let r = root(&state)?;
    let full = inside(&r, &path)?;
    if full.exists() {
        return Err(format!("{path} já existe"));
    }
    if dir {
        std::fs::create_dir(&full)
    } else {
        std::fs::OpenOptions::new().write(true).create_new(true).open(&full).map(|_| ())
    }
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn rename_entry(state: State<'_, AppState>, from: String, to: String) -> Res<()> {
    let r = root(&state)?;
    let (a, b) = (inside(&r, &from)?, inside(&r, &to)?);
    if !a.exists() {
        return Err(format!("{from} não existe"));
    }
    if b.exists() {
        return Err(format!("{to} já existe"));
    }
    std::fs::rename(a, b).map_err(|e| e.to_string())
}

/// Apagar = mover para a Lixeira do macOS (recuperável), nunca remoção definitiva.
#[tauri::command]
fn delete_entry(state: State<'_, AppState>, path: String) -> Res<()> {
    let r = root(&state)?;
    let full = inside(&r, &path)?;
    trash::delete(&full).map_err(|e| e.to_string())
}

#[tauri::command]
fn reveal_entry(state: State<'_, AppState>, path: String) -> Res<()> {
    let r = root(&state)?;
    let full = inside(&r, &path)?;
    open_with_system(&full.to_string_lossy(), true)
}

/// Apps abertos pelo Finder não herdam o PATH do shell (npx, cargo, claude somem).
/// O PATH vem do shell interativo (`-i` lê o .zshrc, onde costumam ficar node, pnpm, nvm...),
/// entre marcadores e com limite de 3 s para um .zshrc lento não travar a abertura.
#[cfg(not(unix))]
fn inherit_shell_path() {} // No Windows os apps já herdam o PATH do usuário.

#[cfg(unix)]
fn inherit_shell_path() {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let run = |args: &[&str]| -> Option<String> {
        let mut child = std::process::Command::new(&shell)
            .args(args)
            .env("TERM", "dumb")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .ok()?;
        let start = std::time::Instant::now();
        while start.elapsed() < Duration::from_secs(3) {
            if child.try_wait().ok()?.is_some() {
                let out = child.wait_with_output().ok()?;
                let text = String::from_utf8_lossy(&out.stdout).into_owned();
                return text.split("__SAPO__").nth(1).map(str::to_owned).filter(|p| !p.is_empty());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = child.kill();
        None
    };
    let cmd = "printf '__SAPO__%s__SAPO__' \"$PATH\"";
    if let Some(path) = run(&["-l", "-i", "-c", cmd]).or_else(|| run(&["-l", "-c", cmd])) {
        std::env::set_var("PATH", path);
    }
}

fn main() {
    inherit_shell_path();
    tauri::Builder::default()
        // Instância única: abrir de novo só traz a janela (e abre a pasta passada, se houver).
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            show_main(app);
            if let Some(dir) = args.iter().skip(1).find(|a| Path::new(a).is_dir()) {
                let _ = app.emit("open-project", dir.clone());
            }
        }))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            if let Some(w) = app.get_webview_window("main") {
                use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial};
                let _ = apply_vibrancy(&w, NSVisualEffectMaterial::Sidebar, None, None);
            }
            setup_tray(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_project, refresh_tree, arch_sync, arch_load, arch_patch, read_file, read_image, initial_project,
            agent_send, agent_decide, agent_control,
            git_commit, git_push, task_start, task_stop, open_url,
            write_file, create_entry, rename_entry, delete_entry, reveal_entry, perf_stats,
            sessions_list, session_load, agent_resume, git_diff, create_project, arch_insights
        ])
        .run(tauri::generate_context!())
        .expect("falha ao iniciar o Senhor Sapo Code");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inside_blocks_escapes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::create_dir(root.join("src")).unwrap();
        assert!(inside(&root, "src/a.ts").is_ok());
        assert!(inside(&root, "novo.txt").is_ok());
        for bad in ["", "/etc/passwd", "../fora.txt", "src/../../fora", "./a", ".git/config", "nao/existe/a.ts"] {
            assert!(inside(&root, bad).is_err(), "deveria recusar {bad:?}");
        }
        // symlink para fora do projeto não pode ser usado como pasta
        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            std::os::unix::fs::symlink(outside.path(), root.join("link")).unwrap();
            assert!(inside(&root, "link/x.txt").is_err());
        }
    }

    #[test]
    fn probe_only_local_and_reads_status() {
        assert!(http_probe("http://example.com/").is_none());
        assert!(http_probe("https://localhost:3000").is_none());
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut c, _) = l.accept().unwrap();
            let mut b = [0u8; 256];
            let _ = c.read(&mut b);
            c.write_all(b"HTTP/1.1 204 No Content\r\n\r\n").unwrap();
        });
        let (_, status) = http_probe(&format!("http://localhost:{port}/")).unwrap();
        assert_eq!(status, 204);
    }

    #[test]
    fn only_local_server_urls() {
        assert_eq!(local_url("  ➜  Local:   http://localhost:5173/").as_deref(), Some("http://localhost:5173"));
        assert_eq!(local_url("Consider: https://rolldown.rs/reference/OutputOptions.codeSplitting"), None);
    }

    #[test]
    fn project_names_are_safe() {
        assert!(valid_project_name("meu app") && valid_project_name("api_v2-final"));
        for bad in ["", "  ", "../x", "a/b", ".escondido", "a:b", "x\ny"] {
            assert!(!valid_project_name(bad), "deveria recusar {bad:?}");
        }
    }

    #[test]
    fn strips_terminal_colors_from_urls() {
        assert_eq!(strip_ansi("\u{1b}[32m- Local:\u{1b}[39m http://localhost:3000\u{1b}[0m"), "- Local: http://localhost:3000");
    }

    #[test]
    fn fnv_matches_js() {
        // valores calculados com a função fnv() do fileops.js
        assert_eq!(fnv(b""), 0x811c9dc5);
        assert_eq!(fnv("olá".as_bytes()), 834694986);
    }
}
