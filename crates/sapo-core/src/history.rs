//! Conversas salvas pelo próprio claude em `~/.claude/projects/<pasta codificada>/<sessão>.jsonl`.
//!
//! Só leitura: o app mostra a conversa de novo e continua com `--resume <sessão>`. Zero token.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

/// Pasta onde o claude guarda as sessões de um projeto: todo caractere que não é
/// letra ou número ASCII vira `-` (ex.: `/Users/a/Projetos de Código` -> `-Users-a-Projetos-de-C-digo`).
pub fn project_dir(home: &Path, root: &Path) -> PathBuf {
    let encoded: String = root.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    home.join(".claude/projects").join(encoded)
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

/// Id de sessão seguro (uuid): impede caminhos como `../`.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SessionInfo {
    pub id: String,
    /// Segundos desde 1970 (última modificação).
    pub modified: u64,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Msg {
    /// `user`, `assistant` ou `tool`.
    pub role: &'static str,
    pub text: String,
}

/// Texto que o usuário digitou de fato (sem lembretes de sistema, comandos internos nem resultados de ferramenta).
fn user_text(msg: &Value) -> Option<String> {
    let text = match msg.get("content")? {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    let t = text.trim();
    (!t.is_empty() && !t.starts_with('<')).then(|| t.to_owned())
}

/// Conversas do projeto, mais recentes primeiro. Lê só o começo de cada arquivo para achar o título.
pub fn list(root: &Path, limit: usize) -> Vec<SessionInfo> {
    let Some(home) = home() else { return vec![] };
    list_in(&project_dir(&home, root), limit)
}

pub fn list_in(dir: &Path, limit: usize) -> Vec<SessionInfo> {
    let Ok(entries) = std::fs::read_dir(dir) else { return vec![] };
    let mut files: Vec<(u64, PathBuf)> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
        .filter_map(|p| {
            let m = std::fs::metadata(&p).ok()?.modified().ok()?;
            Some((m.duration_since(std::time::UNIX_EPOCH).ok()?.as_secs(), p))
        })
        .collect();
    files.sort_by(|a, b| b.0.cmp(&a.0));
    files
        .into_iter()
        .take(limit)
        .filter_map(|(modified, p)| {
            let id = p.file_stem()?.to_string_lossy().into_owned();
            let f = std::fs::File::open(&p).ok()?;
            let mut title = None;
            for line in BufReader::new(f).lines().take(400).map_while(Result::ok) {
                let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                match v.get("type").and_then(Value::as_str) {
                    Some("custom-title") => {
                        if let Some(t) = v.get("customTitle").or(v.get("title")).and_then(Value::as_str) {
                            title = Some(t.to_owned());
                            break;
                        }
                    }
                    Some("user") if title.is_none() && v.get("isMeta") != Some(&Value::Bool(true)) => {
                        title = v.get("message").and_then(user_text);
                    }
                    _ => {}
                }
            }
            let title = title?; // sem mensagem de usuário: sessão vazia, não lista
            Some(SessionInfo { id, modified, title: title.chars().take(80).collect() })
        })
        .collect()
}

/// Últimas `max` mensagens de uma conversa: textos de usuário e assistente, e ferramentas usadas.
pub fn load(root: &Path, id: &str, max: usize) -> Vec<Msg> {
    let Some(home) = home() else { return vec![] };
    if !valid_id(id) {
        return vec![];
    }
    load_file(&project_dir(&home, root).join(format!("{id}.jsonl")), max)
}

pub fn load_file(path: &Path, max: usize) -> Vec<Msg> {
    let Ok(f) = std::fs::File::open(path) else { return vec![] };
    let mut out = Vec::new();
    for line in BufReader::new(f).lines().map_while(Result::ok) {
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        if v.get("isSidechain") == Some(&Value::Bool(true)) || v.get("isMeta") == Some(&Value::Bool(true)) {
            continue;
        }
        let Some(msg) = v.get("message") else { continue };
        match v.get("type").and_then(Value::as_str) {
            Some("user") => {
                if let Some(t) = user_text(msg) {
                    out.push(Msg { role: "user", text: t });
                }
            }
            Some("assistant") => {
                for b in msg.get("content").and_then(Value::as_array).into_iter().flatten() {
                    match b.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            let t = b.get("text").and_then(Value::as_str).unwrap_or("").trim();
                            if !t.is_empty() {
                                out.push(Msg { role: "assistant", text: t.to_owned() });
                            }
                        }
                        Some("tool_use") => {
                            let name = b.get("name").and_then(Value::as_str).unwrap_or("?");
                            let i = b.get("input");
                            let target = ["file_path", "command", "pattern", "url", "description"]
                                .iter()
                                .find_map(|k| i.and_then(|i| i.get(*k)).and_then(Value::as_str))
                                .unwrap_or("");
                            out.push(Msg { role: "tool", text: format!("{name}\t{}", target.lines().next().unwrap_or("")) });
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    let skip = out.len().saturating_sub(max);
    out.into_iter().skip(skip).collect()
}
