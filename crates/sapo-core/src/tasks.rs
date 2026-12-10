//! Comandos do projeto: servidor local e deploy, detectados pelos manifestos.

use std::path::Path;

use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ProjectCommand {
    /// Texto mostrado no botão/tooltip, ex.: `npm run dev`.
    pub label: String,
    pub program: String,
    pub args: Vec<String>,
}

fn cmd(program: &str, args: &[&str]) -> ProjectCommand {
    let mut label = program.to_owned();
    for a in args {
        label.push(' ');
        label.push_str(a);
    }
    ProjectCommand { label, program: program.into(), args: args.iter().map(|s| (*s).to_owned()).collect() }
}

fn package_manager(root: &Path) -> &'static str {
    if root.join("bun.lockb").exists() || root.join("bun.lock").exists() {
        "bun"
    } else if root.join("pnpm-lock.yaml").exists() {
        "pnpm"
    } else if root.join("yarn.lock").exists() {
        "yarn"
    } else {
        "npm"
    }
}

fn npm_script(root: &Path, names: &[&str]) -> Option<ProjectCommand> {
    let text = std::fs::read_to_string(root.join("package.json")).ok()?;
    let pkg: serde_json::Value = serde_json::from_str(&text).ok()?;
    let scripts = pkg.get("scripts")?;
    let name = names.iter().find(|n| scripts.get(**n).is_some())?;
    Some(cmd(package_manager(root), &["run", name]))
}

/// Como subir o servidor local.
pub fn dev(root: &Path) -> Option<ProjectCommand> {
    npm_script(root, &["dev", "start", "serve"])
        .or_else(|| root.join("manage.py").exists().then(|| cmd("python3", &["manage.py", "runserver"])))
        .or_else(|| root.join("Cargo.toml").exists().then(|| cmd("cargo", &["run"])))
        .or_else(|| root.join("go.mod").exists().then(|| cmd("go", &["run", "."])))
        .or_else(|| root.join("index.html").exists().then(|| cmd("python3", &["-m", "http.server", "8000"])))
}

/// Como fazer deploy. Um script `deploy` explícito tem prioridade.
pub fn deploy(root: &Path) -> Option<ProjectCommand> {
    npm_script(root, &["deploy"])
        .or_else(|| (root.join("wrangler.toml").exists() || root.join("wrangler.jsonc").exists() || root.join("wrangler.json").exists()).then(|| cmd("npx", &["wrangler", "deploy"])))
        .or_else(|| root.join("vercel.json").exists().then(|| cmd("npx", &["vercel", "--prod"])))
        .or_else(|| root.join("netlify.toml").exists().then(|| cmd("npx", &["netlify", "deploy", "--prod"])))
        .or_else(|| root.join("fly.toml").exists().then(|| cmd("fly", &["deploy"])))
}
