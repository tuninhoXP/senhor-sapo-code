//! Grafo de arquitetura real, feito por análise estática dos imports.
//!
//! Para continuar legível, os arquivos são agrupados em módulos (pastas).
//! Os serviços externos (bancos, APIs, nuvem) entram como nós próprios quando
//! algum arquivo importa o SDK deles. Suporta JS/TS, Rust e Python. Zero token.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum NodeKind {
    Module,
    Database,
    Api,
    Cloud,
}

#[derive(Debug, Clone, Serialize)]
pub struct Node {
    pub id: String,
    pub label: String,
    pub kind: NodeKind,
    /// Arquivos do módulo (vazio em nós externos).
    pub files: Vec<String>,
    /// Slug do Simple Icons, para nós externos.
    pub icon: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Edge {
    pub from: String,
    pub to: String,
    /// Quantos imports sustentam esta ligação.
    pub weight: u32,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Graph {
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
}

/// Pacotes que revelam um serviço externo: (prefixo, rótulo, tipo, ícone).
const EXTERNAL: &[(&str, &str, NodeKind, &str)] = &[
    ("@neondatabase/serverless", "Neon Postgres", NodeKind::Database, "postgresql"),
    ("pg", "Postgres", NodeKind::Database, "postgresql"),
    ("postgres", "Postgres", NodeKind::Database, "postgresql"),
    ("sqlx", "SQL (sqlx)", NodeKind::Database, "postgresql"),
    ("diesel", "SQL (diesel)", NodeKind::Database, "postgresql"),
    ("psycopg", "Postgres", NodeKind::Database, "postgresql"),
    ("mysql2", "MySQL", NodeKind::Database, "mysql"),
    ("mongodb", "MongoDB", NodeKind::Database, "mongodb"),
    ("mongoose", "MongoDB", NodeKind::Database, "mongodb"),
    ("redis", "Redis", NodeKind::Database, "redis"),
    ("ioredis", "Redis", NodeKind::Database, "redis"),
    ("@upstash/redis", "Upstash Redis", NodeKind::Database, "upstash"),
    ("@prisma/client", "Prisma", NodeKind::Database, "prisma"),
    ("drizzle-orm", "Drizzle", NodeKind::Database, "drizzle"),
    ("@supabase/supabase-js", "Supabase", NodeKind::Database, "supabase"),
    ("firebase", "Firebase", NodeKind::Database, "firebase"),
    ("better-sqlite3", "SQLite", NodeKind::Database, "sqlite"),
    ("rusqlite", "SQLite", NodeKind::Database, "sqlite"),
    ("sqlite3", "SQLite", NodeKind::Database, "sqlite"),
    ("stripe", "Stripe", NodeKind::Api, "stripe"),
    ("@anthropic-ai/sdk", "Claude API", NodeKind::Api, "anthropic"),
    ("anthropic", "Claude API", NodeKind::Api, "anthropic"),
    ("openai", "OpenAI API", NodeKind::Api, "openai"),
    ("resend", "Resend", NodeKind::Api, "resend"),
    ("@sendgrid/mail", "SendGrid", NodeKind::Api, "sendgrid"),
    ("twilio", "Twilio", NodeKind::Api, "twilio"),
    ("@aws-sdk/", "AWS", NodeKind::Cloud, "amazonwebservices"),
    ("aws-sdk", "AWS", NodeKind::Cloud, "amazonwebservices"),
    ("aws_sdk_", "AWS", NodeKind::Cloud, "amazonwebservices"),
    ("boto3", "AWS", NodeKind::Cloud, "amazonwebservices"),
    ("@google-cloud/", "Google Cloud", NodeKind::Cloud, "googlecloud"),
    ("cloudflare:", "Cloudflare", NodeKind::Cloud, "cloudflare"),
    ("@cloudflare/", "Cloudflare", NodeKind::Cloud, "cloudflare"),
    ("@vercel/", "Vercel", NodeKind::Cloud, "vercel"),
];

static JS_IMPORT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?m)(?:^\s*import\s[^'"]*?from\s*|^\s*export\s[^'"]*?from\s*|^\s*import\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]"#).unwrap()
});
static RS_MOD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;").unwrap());
static RS_USE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^\s*(?:pub\s+)?use\s+([\w:]+)").unwrap());
static PY_IMPORT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^\s*(?:from\s+([\w\.]+)\s+import|import\s+([\w\.]+))").unwrap());

const JS_EXT: &[&str] = &["ts", "tsx", "js", "jsx", "mjs", "cjs", "vue", "svelte"];
const MODULE_ROOTS: &[&str] = &["src", "crates", "apps", "packages", "app", "lib", "libs", "services"];

/// Pasta que representa o módulo de um arquivo.
pub fn module_of(path: &str) -> String {
    let parts: Vec<&str> = path.split('/').collect();
    match parts.len() {
        0 | 1 => "(raiz)".into(),
        2 => parts[0].into(),
        _ if MODULE_ROOTS.contains(&parts[0]) => format!("{}/{}", parts[0], parts[1]),
        _ => parts[0].into(),
    }
}

fn normalize(base_dir: &str, rel: &str) -> String {
    let mut out: Vec<&str> = base_dir.split('/').filter(|s| !s.is_empty()).collect();
    for seg in rel.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            s => out.push(s),
        }
    }
    out.join("/")
}

fn external(spec: &str) -> Option<&'static (&'static str, &'static str, NodeKind, &'static str)> {
    EXTERNAL.iter().find(|(p, ..)| {
        if p.ends_with('/') || p.ends_with(':') || p.ends_with('_') {
            spec.starts_with(p)
        } else {
            spec == *p || spec.starts_with(&format!("{p}/"))
        }
    })
}

/// Monta o grafo de `root`, lendo até `limit` arquivos de código.
pub fn build(root: &Path, limit: usize) -> Graph {
    let files: Vec<String> = crate::workspace::tree(root, 50_000)
        .into_iter()
        .filter(|e| !e.dir)
        .map(|e| e.path)
        .filter(|p| {
            let ext = p.rsplit('.').next().unwrap_or("");
            JS_EXT.contains(&ext) || ext == "rs" || ext == "py"
        })
        .take(limit)
        .collect();
    let known: BTreeSet<&str> = files.iter().map(String::as_str).collect();

    let mut modules: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut externals: BTreeMap<&str, &(&str, &str, NodeKind, &str)> = BTreeMap::new();
    let mut edges: HashMap<(String, String), u32> = HashMap::new();

    let resolve_js = |from: &str, spec: &str| -> Option<String> {
        let dir = from.rsplit_once('/').map_or("", |(d, _)| d);
        let base = normalize(dir, spec);
        std::iter::once(base.clone())
            .chain(JS_EXT.iter().map(|e| format!("{base}.{e}")))
            .chain(JS_EXT.iter().map(|e| format!("{base}/index.{e}")))
            .chain(["js", "jsx"].iter().map(|e| base.replace(&format!(".{e}"), ".ts")))
            .find(|c| known.contains(c.as_str()))
    };

    for file in &files {
        let module = module_of(file);
        modules.entry(module.clone()).or_default().push(file.clone());
        let Ok(meta) = std::fs::metadata(root.join(file)) else { continue };
        if meta.len() > 512 * 1024 {
            continue;
        }
        let Ok(src) = std::fs::read_to_string(root.join(file)) else { continue };
        let ext = file.rsplit('.').next().unwrap_or("");
        let dir = file.rsplit_once('/').map_or("", |(d, _)| d);

        let mut targets: Vec<String> = Vec::new();
        let mut specs: Vec<String> = Vec::new();
        if JS_EXT.contains(&ext) {
            for c in JS_IMPORT.captures_iter(&src) {
                let spec = &c[1];
                if spec.starts_with('.') {
                    targets.extend(resolve_js(file, spec));
                } else {
                    specs.push(spec.to_owned());
                }
            }
        } else if ext == "rs" {
            // `mod x;` aponta para x.rs ou x/mod.rs ao lado (ou dentro da pasta do arquivo pai).
            let here = if file.ends_with("mod.rs") || file.ends_with("lib.rs") || file.ends_with("main.rs") {
                dir.to_owned()
            } else {
                file.trim_end_matches(".rs").to_owned()
            };
            for c in RS_MOD.captures_iter(&src) {
                for cand in [format!("{here}/{}.rs", &c[1]), format!("{here}/{}/mod.rs", &c[1])] {
                    if known.contains(cand.as_str()) {
                        targets.push(cand);
                    }
                }
            }
            let crate_src = file.find("src/").map(|i| &file[..i + 3]).unwrap_or("src");
            for c in RS_USE.captures_iter(&src) {
                let path = &c[1];
                if let Some(rest) = path.strip_prefix("crate::") {
                    let first = rest.split("::").next().unwrap_or("");
                    for cand in [format!("{crate_src}/{first}.rs"), format!("{crate_src}/{first}/mod.rs")] {
                        if known.contains(cand.as_str()) {
                            targets.push(cand);
                        }
                    }
                } else {
                    specs.push(path.split("::").next().unwrap_or("").to_owned());
                }
            }
        } else if ext == "py" {
            for c in PY_IMPORT.captures_iter(&src) {
                let spec = c.get(1).or(c.get(2)).map_or("", |m| m.as_str());
                let rel = spec.trim_start_matches('.').replace('.', "/");
                let base = if spec.starts_with('.') { normalize(dir, &rel) } else { rel };
                let found = [format!("{base}.py"), format!("{base}/__init__.py")].into_iter().find(|c| known.contains(c.as_str()));
                match found {
                    Some(t) => targets.push(t),
                    None => specs.push(spec.split('.').next().unwrap_or("").to_owned()),
                }
            }
        }

        for t in targets {
            let tm = module_of(&t);
            if tm != module {
                *edges.entry((module.clone(), tm)).or_default() += 1;
            }
        }
        for spec in specs {
            if let Some(ext) = external(&spec) {
                externals.insert(ext.1, ext);
                *edges.entry((module.clone(), format!("ext:{}", ext.1))).or_default() += 1;
            }
        }
    }

    let mut nodes: Vec<Node> = modules
        .into_iter()
        .map(|(id, files)| Node { label: id.clone(), id, kind: NodeKind::Module, files, icon: None })
        .collect();
    nodes.extend(externals.values().map(|(_, label, kind, icon)| Node {
        id: format!("ext:{label}"),
        label: (*label).to_owned(),
        kind: kind.clone(),
        files: vec![],
        icon: Some(icon),
    }));
    let mut edges: Vec<Edge> = edges.into_iter().map(|((from, to), weight)| Edge { from, to, weight }).collect();
    edges.sort_by(|a, b| (&a.from, &a.to).cmp(&(&b.from, &b.to)));
    Graph { nodes, edges }
}
