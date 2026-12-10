//! Arquitetura persistente do projeto, em `.sapo/architecture.json`.
//!
//! - Cada bloco tem um id estável (a pasta do módulo, `ext:<serviço>` ou `infra:<ícone>`).
//! - As posições ficam salvas; blocos novos entram sem mexer nos existentes.
//! - O que aparece depois da primeira análise entra como `proposed`, até o usuário aceitar.
//! - Os fatos (arquivos, tecnologias, conexões) vêm da análise estática. Nenhuma chamada à LLM.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::graph::{Graph, NodeKind};
use crate::stack::{Kind as StackKind, Tech};

pub const FILE: &str = ".sapo/architecture.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Note {
    /// Segundos desde 1970.
    pub at: u64,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Block {
    pub id: String,
    pub name: String,
    /// frontend, backend, api, auth, database, queue, storage, module, external, infra
    pub kind: String,
    #[serde(default)]
    pub responsibility: String,
    /// Slugs de ícone (Simple Icons).
    #[serde(default)]
    pub tech: Vec<String>,
    #[serde(default)]
    pub files: Vec<String>,
    /// planned, proposed, implemented, missing
    pub status: String,
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub history: Vec<Note>,
    #[serde(default)]
    pub decisions: Vec<Note>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Link {
    pub from: String,
    pub to: String,
    pub weight: u32,
    /// `proposed` até ser aceita; depois `implemented`.
    #[serde(default = "implemented")]
    pub status: String,
}
fn implemented() -> String {
    "implemented".into()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Architecture {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub blocks: Vec<Block>,
    #[serde(default)]
    pub links: Vec<Link>,
}

/// O que mudou numa sincronização.
#[derive(Debug, Clone, Default, Serialize)]
pub struct SyncReport {
    pub added: Vec<String>,
    pub links_added: usize,
    pub changed: bool,
}

pub fn load(root: &Path) -> Option<Architecture> {
    serde_json::from_str(&std::fs::read_to_string(root.join(FILE)).ok()?).ok()
}

pub fn save(root: &Path, arch: &Architecture) -> std::io::Result<()> {
    std::fs::create_dir_all(root.join(".sapo"))?;
    let tmp = root.join(".sapo/architecture.json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(arch).expect("json válido"))?;
    std::fs::rename(tmp, root.join(FILE))
}

pub fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// Tipo do bloco a partir do nome da pasta.
pub fn kind_of(id: &str) -> &'static str {
    let last = id.rsplit('/').next().unwrap_or(id).to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| last == *w || last.starts_with(w) || last.ends_with(w));
    if has(&["auth", "login", "session", "identity", "oauth"]) {
        "auth"
    } else if has(&["api", "routes", "router", "handlers", "controllers", "endpoints", "graphql", "rpc"]) {
        "api"
    } else if has(&["db", "database", "models", "schema", "migrations", "prisma", "drizzle", "repo", "repositories", "store", "persistence"]) {
        "database"
    } else if has(&["queue", "jobs", "workers", "worker", "tasks", "events", "pubsub"]) {
        "queue"
    } else if has(&["storage", "uploads", "files", "assets", "blob", "media"]) {
        "storage"
    } else if has(&["components", "pages", "views", "ui", "web", "frontend", "client", "screens", "app", "styles", "hooks", "design"]) {
        "frontend"
    } else if has(&["server", "backend", "core", "services", "service", "domain", "desktop", "cli"]) {
        "backend"
    } else if has(&["infra", "terraform", "deploy", "docker", "k8s", "ops", ".github"]) {
        "infra"
    } else {
        "module"
    }
}

/// Coluna do layout inicial (esquerda → direita: quem usa → quem é usado).
/// Serviços externos e infra ficam sempre na última coluna.
fn column(id: &str, kind: &str) -> usize {
    if id.starts_with("ext:") || id.starts_with("infra:") {
        return 4;
    }
    match kind {
        "frontend" => 0,
        "api" | "auth" => 1,
        "module" | "backend" => 2,
        "queue" | "storage" | "database" => 3,
        _ => 4,
    }
}

/// Tecnologias de um bloco pelas extensões dos arquivos.
fn tech_of(files: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut add = |s: &str| {
        if !out.iter().any(|x| x == s) {
            out.push(s.to_owned());
        }
    };
    for f in files {
        match f.rsplit('.').next().unwrap_or("") {
            "rs" => add("rust"),
            "ts" => add("typescript"),
            "tsx" => {
                add("typescript");
                add("react");
            }
            "jsx" => {
                add("javascript");
                add("react");
            }
            "js" | "mjs" | "cjs" => add("javascript"),
            "py" => add("python"),
            "vue" => add("vuedotjs"),
            "svelte" => add("svelte"),
            _ => {}
        }
    }
    out
}

const W: f64 = 300.0;
const H: f64 = 96.0;

/// Próxima vaga livre na coluna do tipo, abaixo do que já existe.
fn free_slot(arch: &Architecture, id: &str, kind: &str) -> (f64, f64) {
    let x = column(id, kind) as f64 * W;
    let y = arch.blocks.iter().filter(|b| (b.x - x).abs() < W / 2.0).map(|b| b.y + H).fold(0.0, f64::max);
    (x, y)
}

/// Junta a análise estática com a arquitetura salva, sem mexer no que o usuário arrumou.
/// `first` = primeira análise do projeto: tudo entra como `implemented`.
pub fn sync(arch: &mut Architecture, graph: &Graph, stack: &[Tech]) -> SyncReport {
    let first = arch.blocks.is_empty();
    let mut report = SyncReport::default();
    arch.version = 1;
    let new_status = if first { "implemented" } else { "proposed" };

    let mut wanted: Vec<(String, String, &'static str, Vec<String>, Vec<String>)> = graph
        .nodes
        .iter()
        .map(|n| {
            let kind = match n.kind {
                NodeKind::Module => kind_of(&n.id),
                NodeKind::Database => "database",
                NodeKind::Api | NodeKind::Cloud => "external",
            };
            let tech = match n.icon {
                Some(i) => vec![i.to_owned()],
                None => tech_of(&n.files),
            };
            (n.id.clone(), n.label.clone(), kind, n.files.clone(), tech)
        })
        .collect();
    for t in stack.iter().filter(|t| t.kind == StackKind::Infra) {
        let id = format!("infra:{}", t.icon);
        if !wanted.iter().any(|w| w.4.first().is_some_and(|i| i == t.icon) && w.0.starts_with("ext:")) {
            wanted.push((id, t.name.to_owned(), "infra", vec![t.source.clone()], vec![t.icon.to_owned()]));
        }
    }

    let present: HashSet<String> = wanted.iter().map(|w| w.0.clone()).collect();
    for (id, name, kind, files, tech) in wanted {
        if let Some(b) = arch.blocks.iter_mut().find(|b| b.id == id) {
            if b.files != files || b.tech != tech {
                b.files = files;
                b.tech = tech;
                report.changed = true;
            }
            if b.status == "missing" || (b.status == "planned" && !b.files.is_empty()) {
                b.status = "implemented".into();
                b.history.push(Note { at: now(), text: "Implementado: arquivos apareceram no projeto".into() });
                report.changed = true;
            }
        } else {
            let (x, y) = free_slot(arch, &id, kind);
            arch.blocks.push(Block {
                id: id.clone(),
                name,
                kind: kind.into(),
                responsibility: String::new(),
                tech,
                files,
                status: new_status.into(),
                x,
                y,
                history: vec![Note { at: now(), text: if first { "Detectado na primeira análise".into() } else { "Apareceu no projeto".into() } }],
                decisions: vec![],
            });
            report.added.push(id);
            report.changed = true;
        }
    }
    for b in arch.blocks.iter_mut() {
        if !present.contains(&b.id) && b.status == "implemented" {
            b.status = "missing".into();
            b.history.push(Note { at: now(), text: "Arquivos não encontrados no projeto".into() });
            report.changed = true;
        }
    }

    // Conexões: só entram ou saem quando o import de fato mudou.
    let current: HashMap<(String, String), u32> = graph.edges.iter().map(|e| ((e.from.clone(), e.to.clone()), e.weight)).collect();
    let before = arch.links.len();
    arch.links.retain(|l| l.status == "planned" || current.contains_key(&(l.from.clone(), l.to.clone())));
    report.changed |= arch.links.len() != before;
    for ((from, to), weight) in current {
        match arch.links.iter_mut().find(|l| l.from == from && l.to == to) {
            Some(l) => l.weight = weight,
            None => {
                arch.links.push(Link { from, to, weight, status: new_status.into() });
                report.links_added += 1;
                report.changed = true;
            }
        }
    }
    report
}
