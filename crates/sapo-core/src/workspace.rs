//! Árvore de arquivos e status do git. Zero token.

use std::collections::HashMap;
use std::path::Path;
use std::process::Command;

use serde::Serialize;

/// Um item da árvore, com caminho relativo à raiz e `/` como separador.
#[derive(Debug, Clone, Serialize)]
pub struct Entry {
    pub path: String,
    pub dir: bool,
}

/// Pastas geradas que nunca valem a pena mostrar, mesmo sem `.gitignore`.
pub const SKIP: &[&str] = &[".git", "node_modules", "target", ".venv", "venv", "__pycache__", ".next", ".turbo", ".svelte-kit", ".parcel-cache", ".DS_Store"];

/// Lista a árvore respeitando `.gitignore` e [`SKIP`]. Para em `limit` itens.
pub fn tree(root: &Path, limit: usize) -> Vec<Entry> {
    let walker = ignore::WalkBuilder::new(root)
        .hidden(false)
        .require_git(false)
        .filter_entry(|e| !SKIP.iter().any(|s| e.file_name() == *s))
        .sort_by_file_name(|a, b| a.cmp(b))
        .build();
    walker
        .flatten()
        .filter(|e| e.depth() > 0)
        .take(limit)
        .filter_map(|e| {
            let rel = e.path().strip_prefix(root).ok()?;
            Some(Entry { path: rel.to_string_lossy().replace('\\', "/"), dir: e.file_type().is_some_and(|t| t.is_dir()) })
        })
        .collect()
}

/// Mudança de um arquivo em relação ao último commit.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct GitFile {
    pub added: u32,
    pub deleted: u32,
    /// `M`, `A`, `D`, `R` ou `?` (não rastreado).
    pub status: char,
}

/// Branch atual, quantos commits à frente do remoto e as mudanças por arquivo.
#[derive(Debug, Clone, Default, Serialize)]
pub struct GitState {
    pub branch: Option<String>,
    pub ahead: u32,
    pub has_remote: bool,
    pub files: HashMap<String, GitFile>,
}

fn git(root: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git").arg("-C").arg(root).args(args).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Status do git. `None` se a pasta não é um repositório.
pub fn git_state(root: &Path) -> Option<GitState> {
    let status = git(root, &["status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all"])?;
    let mut st = GitState::default();

    let mut parts = status.split('\0').filter(|s| !s.is_empty());
    while let Some(rec) = parts.next() {
        if let Some(head) = rec.strip_prefix("## ") {
            // "main...origin/main [ahead 2]" ou "No commits yet on main"
            let name = head.split("...").next().unwrap_or(head);
            st.branch = Some(name.trim_start_matches("No commits yet on ").to_owned());
            st.has_remote = head.contains("...");
            if let Some(i) = head.find("ahead ") {
                st.ahead = head[i + 6..].chars().take_while(char::is_ascii_digit).collect::<String>().parse().unwrap_or(0);
            }
            continue;
        }
        if rec.len() < 4 {
            continue;
        }
        let (xy, path) = rec.split_at(3);
        let xy = xy.trim();
        let status = if xy == "??" { '?' } else { xy.chars().find(|c| *c != ' ').unwrap_or('M') };
        if status == 'R' || status == 'C' {
            parts.next(); // caminho antigo
        }
        st.files.insert(path.to_owned(), GitFile { status, ..Default::default() });
    }

    // Linhas +/- dos rastreados (sem HEAD ainda, compara com o índice vazio).
    let numstat = git(root, &["diff", "--numstat", "-z", "HEAD"])
        .or_else(|| git(root, &["diff", "--numstat", "-z", "--cached"]))
        .unwrap_or_default();
    let mut recs = numstat.split('\0');
    while let Some(rec) = recs.next() {
        let mut f = rec.splitn(3, '\t');
        let (Some(a), Some(d), Some(mut path)) = (f.next(), f.next(), f.next()) else { continue };
        let owned;
        if path.is_empty() {
            recs.next(); // rename: antigo
            owned = recs.next().unwrap_or_default().to_owned();
            path = &owned;
        }
        if let Some(gf) = st.files.get_mut(path) {
            gf.added = a.parse().unwrap_or(0);
            gf.deleted = d.parse().unwrap_or(0);
        }
    }

    // Não rastreados: todas as linhas contam como adicionadas (arquivos até 1 MB).
    for (path, gf) in st.files.iter_mut().filter(|(_, f)| f.status == '?') {
        if let Ok(meta) = std::fs::metadata(root.join(path)) {
            if meta.len() <= 1 << 20 {
                if let Ok(text) = std::fs::read_to_string(root.join(path)) {
                    gf.added = text.lines().count() as u32;
                }
            }
        }
    }
    Some(st)
}

/// Um pacote de monorepo: pasta e nome publicado (`@org/db`, nome do crate...).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Package {
    pub dir: String,
    pub name: String,
}

/// Pastas onde monorepos costumam guardar pacotes.
pub const PACKAGE_ROOTS: &[&str] = &["apps", "packages", "crates", "services", "libs", "modules"];

/// Pacotes de um monorepo (um nível abaixo de [`PACKAGE_ROOTS`]), lidos de package.json e Cargo.toml.
pub fn packages(root: &Path) -> Vec<Package> {
    let mut out = Vec::new();
    for base in PACKAGE_ROOTS {
        let Ok(entries) = std::fs::read_dir(root.join(base)) else { continue };
        let mut dirs: Vec<_> = entries.flatten().filter(|e| e.path().is_dir()).collect();
        dirs.sort_by_key(|e| e.file_name());
        for e in dirs {
            let dir = format!("{base}/{}", e.file_name().to_string_lossy());
            let name = std::fs::read_to_string(e.path().join("package.json"))
                .ok()
                .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
                .and_then(|v| v.get("name").and_then(|n| n.as_str()).map(str::to_owned))
                .or_else(|| {
                    let t = std::fs::read_to_string(e.path().join("Cargo.toml")).ok()?;
                    t.lines()
                        .find_map(|l| l.trim().strip_prefix("name").map(|r| r.trim_start_matches([' ', '=']).trim().trim_matches('"').to_owned()))
                });
            if let Some(name) = name {
                out.push(Package { dir, name });
            }
        }
    }
    out
}
