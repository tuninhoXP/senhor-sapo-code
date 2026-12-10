//! Detecção de stack e infra pelos manifestos do projeto. Zero token, só disco.

use std::fs;
use std::path::Path;

use serde::Serialize;

/// Categoria do item, para separar a órbita em Stack e Infra.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Stack,
    Infra,
}

/// Uma tecnologia detectada.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Tech {
    /// Slug do Simple Icons (ex.: `react`, `cloudflare`).
    pub icon: &'static str,
    pub name: &'static str,
    pub kind: Kind,
    /// Arquivo que revelou a tecnologia (relativo à raiz).
    pub source: String,
}

/// Arquivos cuja simples presença revela algo.
const FILES: &[(&str, &str, &str, Kind)] = &[
    ("Cargo.toml", "rust", "Rust", Kind::Stack),
    ("go.mod", "go", "Go", Kind::Stack),
    ("pyproject.toml", "python", "Python", Kind::Stack),
    ("requirements.txt", "python", "Python", Kind::Stack),
    ("Gemfile", "ruby", "Ruby", Kind::Stack),
    ("composer.json", "php", "PHP", Kind::Stack),
    ("tsconfig.json", "typescript", "TypeScript", Kind::Stack),
    ("deno.json", "deno", "Deno", Kind::Stack),
    ("bun.lockb", "bun", "Bun", Kind::Stack),
    ("src-tauri/tauri.conf.json", "tauri", "Tauri", Kind::Stack),
    ("prisma/schema.prisma", "prisma", "Prisma", Kind::Stack),
    ("Dockerfile", "docker", "Docker", Kind::Infra),
    ("compose.yaml", "docker", "Docker", Kind::Infra),
    ("docker-compose.yml", "docker", "Docker", Kind::Infra),
    ("wrangler.toml", "cloudflare", "Cloudflare", Kind::Infra),
    ("wrangler.jsonc", "cloudflare", "Cloudflare", Kind::Infra),
    ("vercel.json", "vercel", "Vercel", Kind::Infra),
    ("netlify.toml", "netlify", "Netlify", Kind::Infra),
    ("fly.toml", "flydotio", "Fly.io", Kind::Infra),
    ("cdk.json", "amazonwebservices", "AWS CDK", Kind::Infra),
    ("serverless.yml", "serverless", "Serverless", Kind::Infra),
    (".github/workflows", "githubactions", "GitHub Actions", Kind::Infra),
];

/// Dependências do package.json que valem ícone.
const NPM: &[(&str, &str, &str, Kind)] = &[
    ("react", "react", "React", Kind::Stack),
    ("next", "nextdotjs", "Next.js", Kind::Stack),
    ("vue", "vuedotjs", "Vue", Kind::Stack),
    ("svelte", "svelte", "Svelte", Kind::Stack),
    ("vite", "vite", "Vite", Kind::Stack),
    ("tailwindcss", "tailwindcss", "Tailwind CSS", Kind::Stack),
    ("express", "express", "Express", Kind::Stack),
    ("hono", "hono", "Hono", Kind::Stack),
    ("drizzle-orm", "drizzle", "Drizzle", Kind::Stack),
    ("@prisma/client", "prisma", "Prisma", Kind::Stack),
    ("@tauri-apps/api", "tauri", "Tauri", Kind::Stack),
    ("@neondatabase/serverless", "postgresql", "Neon Postgres", Kind::Infra),
    ("@supabase/supabase-js", "supabase", "Supabase", Kind::Infra),
    ("stripe", "stripe", "Stripe", Kind::Infra),
    ("firebase", "firebase", "Firebase", Kind::Infra),
];

/// Detecta a stack de `root`. Itens repetidos (mesmo ícone) aparecem uma vez só.
pub fn detect(root: &Path) -> Vec<Tech> {
    let mut out: Vec<Tech> = Vec::new();
    let mut add = |icon, name, kind, source: &str| {
        if !out.iter().any(|t: &Tech| t.icon == icon) {
            out.push(Tech { icon, name, kind, source: source.to_owned() });
        }
    };

    // Raiz e cada pacote de um monorepo (apps/*, packages/*, crates/*...).
    let mut dirs = vec![String::new()];
    dirs.extend(crate::workspace::packages(root).into_iter().map(|p| p.dir));
    for dir in &dirs {
        let rel = |f: &str| if dir.is_empty() { f.to_owned() } else { format!("{dir}/{f}") };
        for &(file, icon, name, kind) in FILES {
            if root.join(rel(file)).exists() {
                add(icon, name, kind, &rel(file));
            }
        }
        if let Ok(text) = fs::read_to_string(root.join(rel("package.json"))) {
            add("nodedotjs", "Node.js", Kind::Stack, &rel("package.json"));
            if let Ok(pkg) = serde_json::from_str::<serde_json::Value>(&text) {
                let has = |dep: &str| {
                    ["dependencies", "devDependencies"]
                        .iter()
                        .any(|k| pkg.get(k).and_then(|d| d.get(dep)).is_some())
                };
                for &(dep, icon, name, kind) in NPM {
                    if has(dep) {
                        add(icon, name, kind, &rel("package.json"));
                    }
                }
            }
        }
    }

    // Terraform: qualquer *.tf na raiz, com o provider principal.
    if let Ok(entries) = fs::read_dir(root) {
        for e in entries.flatten() {
            let p = e.path();
            if p.extension().is_some_and(|x| x == "tf") {
                let src = p.file_name().unwrap_or_default().to_string_lossy().into_owned();
                add("terraform", "Terraform", Kind::Infra, &src);
                let body = fs::read_to_string(&p).unwrap_or_default();
                for (needle, icon, name) in [
                    ("\"aws\"", "amazonwebservices", "AWS"),
                    ("\"google\"", "googlecloud", "Google Cloud"),
                    ("\"azurerm\"", "microsoftazure", "Azure"),
                    ("\"cloudflare\"", "cloudflare", "Cloudflare"),
                ] {
                    if body.contains(needle) {
                        add(icon, name, Kind::Infra, &src);
                    }
                }
            }
        }
    }

    out
}
