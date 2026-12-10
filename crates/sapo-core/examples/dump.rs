//! Ferramenta de desenvolvimento: imprime o que o app enxerga de um projeto, em JSON.
//!
//! ```bash
//! cargo run -p sapo-core --example dump -- <pasta> [sessao.jsonl]
//! ```
//! Com uma sessão gravada (stream-json do claude), imprime também os eventos já
//! convertidos, para reproduzir a UI sem chamar o modelo.

use sapo_core::{arch, graph, protocol, stack, workspace};

fn main() {
    let mut args = std::env::args().skip(1);
    let root = std::path::PathBuf::from(args.next().expect("pasta do projeto"));
    let mut a = arch::load(&root).unwrap_or_default();
    let report = arch::sync(&mut a, &graph::build(&root, 5_000), &stack::detect(&root));
    if std::env::var_os("SAPO_SAVE").is_some() {
        arch::save(&root, &a).expect("salvar arquitetura");
    }
    let events: Vec<_> = args
        .next()
        .map(|p| std::fs::read_to_string(p).expect("sessão").lines().flat_map(protocol::parse_line).filter(|e| !matches!(e, protocol::Event::Other(_))).collect())
        .unwrap_or_default();
    let out = serde_json::json!({
        "root": root.canonicalize().unwrap_or(root.clone()),
        "name": root.file_name().map(|n| n.to_string_lossy().into_owned()),
        "tree": workspace::tree(&root, 20_000),
        "git": workspace::git_state(&root),
        "stack": stack::detect(&root),
        "dev": sapo_core::tasks::dev(&root),
        "deploy": sapo_core::tasks::deploy(&root),
        "arch": a,
        "report": report,
        "events": events,
    });
    println!("{}", serde_json::to_string(&out).unwrap());
}
