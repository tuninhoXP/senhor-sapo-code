//! "Skills" de arquitetura embutidas: regras de system design calculadas em Rust
//! sobre o grafo da arquitetura. Zero tokens, rodam no fim de cada turno.
use crate::arch::Architecture;
use serde::Serialize;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Insight {
    /// "cycle" | "hub" | "layer" | "large" | "orphan"
    pub rule: &'static str,
    /// "alta" | "media" | "baixa"
    pub level: &'static str,
    pub title: String,
    pub detail: String,
    pub blocks: Vec<String>,
}

/// Camada de cada tipo de bloco: só se depende de camadas iguais ou mais baixas.
fn layer(kind: &str) -> Option<u8> {
    match kind {
        "frontend" => Some(3),
        "api" | "auth" | "backend" => Some(2),
        "module" | "queue" => Some(1),
        "database" | "storage" => Some(0),
        _ => None,
    }
}

pub fn analyze(a: &Architecture) -> Vec<Insight> {
    let mut out = Vec::new();
    let kind: HashMap<&str, &str> = a.blocks.iter().map(|b| (b.id.as_str(), b.kind.as_str())).collect();
    let name = |id: &str| a.blocks.iter().find(|b| b.id == id).map(|b| b.name.clone()).unwrap_or_else(|| id.to_string());
    let links: Vec<(&str, &str)> = a.links.iter().filter(|l| l.from != l.to).map(|l| (l.from.as_str(), l.to.as_str())).collect();
    let set: HashSet<(&str, &str)> = links.iter().copied().collect();

    // 1. Dependência circular direta (A usa B e B usa A).
    let mut seen = HashSet::new();
    for &(f, t) in &links {
        if set.contains(&(t, f)) && seen.insert(if f < t { (f, t) } else { (t, f) }) {
            out.push(Insight { rule: "cycle", level: "alta", title: format!("Ciclo entre {} e {}", name(f), name(t)),
                detail: "Um depende do outro: mudanças se propagam nos dois sentidos. Extraia a parte comum.".into(), blocks: vec![f.into(), t.into()] });
        }
    }
    // 2. Camadas: frontend falando direto com dados, ou camada baixa usando alta.
    for &(f, t) in &links {
        if t.starts_with("ext:") { continue; }
        if let (Some(lf), Some(lt)) = (kind.get(f).and_then(|k| layer(k)), kind.get(t).and_then(|k| layer(k))) {
            if lt > lf || (lf == 3 && lt == 0) {
                out.push(Insight { rule: "layer", level: "media", title: format!("{} → {} pula camadas", name(f), name(t)),
                    detail: if lt > lf { "Uma camada de baixo depende de uma de cima.".into() } else { "A interface acessa dados direto, sem passar pela API.".into() },
                    blocks: vec![f.into(), t.into()] });
            }
        }
    }
    // 3. Hub: muita gente depende dele (ponto único de falha / gargalo de mudança).
    let mut fan_in: HashMap<&str, usize> = HashMap::new();
    for &(_, t) in &links { if !t.starts_with("ext:") { *fan_in.entry(t).or_default() += 1; } }
    let limit = (a.blocks.len() / 3).max(5);
    for (id, n) in fan_in { if n >= limit {
        out.push(Insight { rule: "hub", level: "baixa", title: format!("{} é usado por {n} blocos", name(id)),
            detail: "Qualquer mudança aqui afeta muita coisa. Mantenha a interface estável e testada.".into(), blocks: vec![id.into()] });
    } }
    // 4. Bloco grande demais.
    for b in a.blocks.iter().filter(|b| !b.name.starts_with('.') && !b.id.split('/').any(|p| p.starts_with('.'))) { if b.files.len() > 40 {
        out.push(Insight { rule: "large", level: "baixa", title: format!("{} tem {} arquivos", b.name, b.files.len()),
            detail: "Bloco grande costuma misturar responsabilidades. Vale dividir.".into(), blocks: vec![b.id.clone()] });
    } }
    out.sort_by_key(|i| match i.level { "alta" => 0, "media" => 1, _ => 2 });
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::arch::{Block, Link};
    fn b(id: &str, kind: &str) -> Block { Block { id: id.into(), name: id.into(), kind: kind.into(), ..Default::default() } }
    fn l(f: &str, t: &str) -> Link { Link { from: f.into(), to: t.into(), weight: 1, ..Default::default() } }
    #[test]
    fn finds_cycles_and_layer_skips() {
        let a = Architecture { blocks: vec![b("web", "frontend"), b("api", "api"), b("db", "database")],
            links: vec![l("web", "db"), l("api", "db"), l("db", "api")], ..Default::default() };
        let r = analyze(&a);
        assert!(r.iter().any(|i| i.rule == "cycle"));
        assert!(r.iter().any(|i| i.rule == "layer" && i.blocks == ["web", "db"]));
        assert_eq!(r[0].level, "alta");
    }
}
