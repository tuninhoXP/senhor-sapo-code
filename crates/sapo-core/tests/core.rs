use sapo_core::protocol::{parse_line, permission_response, Event, PermissionDecision, PermissionRequest};
use sapo_core::stack::{detect, Kind};
use sapo_core::SessionConfig;

#[test]
fn parses_recorded_session() {
    let events: Vec<Event> = include_str!("fixtures/write_denied.jsonl").lines().flat_map(parse_line).collect();

    assert!(matches!(events.first(), Some(Event::Init { .. })));
    assert!(events.iter().any(|e| matches!(e, Event::ToolUse { name, .. } if name == "Write")));
    assert!(events.iter().any(|e| matches!(e, Event::ToolResult { is_error: true, .. })));
    assert!(events.iter().any(|e| matches!(e, Event::Text { .. })));
    assert!(matches!(events.iter().rev().find(|e| matches!(e, Event::Result { .. })), Some(Event::Result { is_error: false, .. })));
}

#[test]
fn parses_permission_request_and_answers_it() {
    let line = r#"{"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"Write","input":{"file_path":"a.txt"}}}"#;
    let events = parse_line(line);
    let [Event::Permission(req)] = events.as_slice() else { panic!("esperava Permission") };
    assert_eq!(req.tool_name, "Write");

    let allow = permission_response(req,&PermissionDecision::Allow);
    assert_eq!(allow["response"]["request_id"], "r1");
    assert_eq!(allow["response"]["response"]["behavior"], "allow");
    assert_eq!(allow["response"]["response"]["updatedInput"]["file_path"], "a.txt");

    let req2 = PermissionRequest { request_id: "r2".into(), tool_name: "Bash".into(), input: serde_json::json!({}), suggestions: serde_json::Value::Null };
    let always = permission_response(&req2, &PermissionDecision::AllowAlways(serde_json::json!([{"type": "setMode", "mode": "acceptEdits", "destination": "session"}])));
    assert_eq!(always["response"]["response"]["updatedPermissions"][0]["mode"], "acceptEdits");
    let deny = permission_response(&req2, &PermissionDecision::Deny { message: "não".into() });
    assert_eq!(deny["response"]["response"]["behavior"], "deny");
}

#[test]
fn garbage_lines_do_not_panic() {
    assert!(parse_line("não é json").is_empty());
    assert!(matches!(parse_line(r#"{"type":"novo_evento"}"#).as_slice(), [Event::Other(_)]));
}

#[test]
fn default_args_disable_mcp_and_enable_stdio_permissions() {
    let args = SessionConfig::new(".").args();
    let joined = args.join(" ");
    assert!(joined.contains("--strict-mcp-config --mcp-config {\"mcpServers\":{}}"));
    assert!(joined.contains("--permission-prompt-tool stdio"));
    assert!(!joined.contains("--resume"));
}

#[test]
fn detects_stack_and_infra() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    std::fs::write(p.join("package.json"), r#"{"dependencies":{"react":"19","@neondatabase/serverless":"1"},"devDependencies":{"vite":"7"}}"#).unwrap();
    std::fs::write(p.join("tsconfig.json"), "{}").unwrap();
    std::fs::write(p.join("wrangler.toml"), "").unwrap();
    std::fs::write(p.join("main.tf"), r#"provider "aws" {}"#).unwrap();

    let found = detect(p);
    let icons: Vec<_> = found.iter().map(|t| t.icon).collect();
    for want in ["typescript", "nodedotjs", "react", "vite", "postgresql", "cloudflare", "terraform", "amazonwebservices"] {
        assert!(icons.contains(&want), "faltou {want}: {icons:?}");
    }
    assert_eq!(found.iter().find(|t| t.icon == "cloudflare").unwrap().kind, Kind::Infra);
}

#[test]
fn builds_import_graph_with_externals() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    for d in ["src/auth", "src/lib", "src/db"] {
        std::fs::create_dir_all(p.join(d)).unwrap();
    }
    std::fs::write(p.join("src/auth/login.ts"), "import { isEmail } from '../lib/validate'\nimport { q } from '../db'\n").unwrap();
    std::fs::write(p.join("src/lib/validate.ts"), "export const isEmail = (v: string) => v.includes('@')\n").unwrap();
    std::fs::write(p.join("src/db/index.ts"), "import { neon } from '@neondatabase/serverless'\nexport const q = neon('')\n").unwrap();

    let g = sapo_core::graph::build(p, 1000);
    let ids: Vec<_> = g.nodes.iter().map(|n| n.id.as_str()).collect();
    assert!(ids.contains(&"src/auth") && ids.contains(&"src/lib") && ids.contains(&"ext:Neon Postgres"), "{ids:?}");
    let has = |a: &str, b: &str| g.edges.iter().any(|e| e.from == a && e.to == b);
    assert!(has("src/auth", "src/lib"));
    assert!(has("src/auth", "src/db"));
    assert!(has("src/db", "ext:Neon Postgres"));
}

#[test]
fn rust_modules_resolve() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    std::fs::create_dir_all(p.join("crates/core/src")).unwrap();
    std::fs::create_dir_all(p.join("crates/app/src")).unwrap();
    std::fs::write(p.join("crates/core/src/lib.rs"), "pub mod graph;\n").unwrap();
    std::fs::write(p.join("crates/core/src/graph.rs"), "use sqlx::PgPool;\n").unwrap();
    std::fs::write(p.join("crates/app/src/main.rs"), "fn main(){}\n").unwrap();
    let g = sapo_core::graph::build(p, 1000);
    assert!(g.edges.iter().any(|e| e.from == "crates/core" && e.to == "ext:SQL (sqlx)"), "{:?}", g.edges);
}

#[test]
fn git_state_counts_lines() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    let git = |args: &[&str]| assert!(std::process::Command::new("git").arg("-C").arg(p).args(args).output().unwrap().status.success());
    git(&["init", "-q"]);
    git(&["config", "user.email", "t@t"]);
    git(&["config", "user.name", "t"]);
    std::fs::write(p.join("a.txt"), "1\n2\n3\n").unwrap();
    git(&["add", "."]);
    git(&["commit", "-qm", "x"]);
    std::fs::write(p.join("a.txt"), "1\nnovo\n3\n4\n").unwrap();
    std::fs::write(p.join("b.txt"), "x\ny\n").unwrap();

    let st = sapo_core::workspace::git_state(p).unwrap();
    let a = &st.files["a.txt"];
    assert_eq!((a.status, a.added, a.deleted), ('M', 2, 1));
    let b = &st.files["b.txt"];
    assert_eq!((b.status, b.added), ('?', 2));
    assert!(!st.has_remote);
}

#[test]
fn detects_dev_and_deploy_commands() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    std::fs::write(p.join("package.json"), r#"{"scripts":{"dev":"vite"}}"#).unwrap();
    std::fs::write(p.join("pnpm-lock.yaml"), "").unwrap();
    std::fs::write(p.join("wrangler.toml"), "").unwrap();
    assert_eq!(sapo_core::tasks::dev(p).unwrap().label, "pnpm run dev");
    assert_eq!(sapo_core::tasks::deploy(p).unwrap().label, "npx wrangler deploy");
}

#[test]
fn architecture_is_incremental_and_stable() {
    use sapo_core::arch;
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    std::fs::create_dir_all(p.join("src/auth")).unwrap();
    std::fs::create_dir_all(p.join("src/components")).unwrap();
    std::fs::write(p.join("src/auth/login.ts"), "import x from '../components/Form'\n").unwrap();
    std::fs::write(p.join("src/components/Form.tsx"), "export default 1\n").unwrap();

    let mut a = arch::Architecture::default();
    let r = arch::sync(&mut a, &sapo_core::graph::build(p, 100), &[]);
    assert_eq!(r.added.len(), 2);
    let auth = a.blocks.iter().find(|b| b.id == "src/auth").unwrap();
    assert_eq!((auth.kind.as_str(), auth.status.as_str()), ("auth", "implemented"));
    assert!(a.blocks.iter().find(|b| b.id == "src/components").unwrap().tech.contains(&"react".to_string()));

    // O usuário arrasta um bloco; uma nova sincronização não pode mexer nele.
    a.blocks[0].x = 999.0;
    arch::save(p, &a).unwrap();
    let mut a = arch::load(p).unwrap();
    std::fs::create_dir_all(p.join("src/db")).unwrap();
    std::fs::write(p.join("src/db/index.ts"), "import { neon } from '@neondatabase/serverless'\n").unwrap();
    let r = arch::sync(&mut a, &sapo_core::graph::build(p, 100), &[]);
    assert_eq!(a.blocks[0].x, 999.0);
    assert!(r.added.contains(&"src/db".to_string()));
    assert_eq!(a.blocks.iter().find(|b| b.id == "src/db").unwrap().status, "proposed");
    assert_eq!(a.blocks.iter().find(|b| b.id == "ext:Neon Postgres").unwrap().kind, "database");

    // Sem mudança real, nada muda.
    let r = arch::sync(&mut a, &sapo_core::graph::build(p, 100), &[]);
    assert!(!r.changed && r.added.is_empty());
}

#[test]
fn parses_streaming_text_and_ignores_other_deltas() {
    let t = r#"{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"dois"}}}"#;
    assert_eq!(parse_line(t), vec![Event::TextDelta { text: "dois".into() }]);
    let th = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":""}}}"#;
    assert!(parse_line(th).is_empty());
}

#[test]
fn effort_goes_to_the_cli() {
    let mut cfg = SessionConfig::new(".");
    assert!(!cfg.args().iter().any(|a| a.starts_with("--effort")));
    cfg.effort = Some("high".into());
    assert!(cfg.args().contains(&"--effort=high".to_string()));
}

#[test]
fn monorepo_packages_split_and_connect() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    let w = |f: &str, c: &str| { std::fs::create_dir_all(p.join(f).parent().unwrap()).unwrap(); std::fs::write(p.join(f), c).unwrap(); };
    w("packages/db/package.json", r#"{"name":"@acme/db","dependencies":{"drizzle-orm":"1"}}"#);
    w("packages/db/src/index.ts", "export const q = 1\n");
    w("apps/web/package.json", r#"{"name":"@acme/web","dependencies":{"react":"19","@acme/db":"*"}}"#);
    for i in 0..70 {
        let area = if i < 40 { "components" } else { "hooks" };
        w(&format!("apps/web/src/{area}/f{i}.tsx"), "import { q } from '@acme/db'\n");
    }
    w("apps/web/src/main.tsx", "import x from './components/f0'\n");

    let g = sapo_core::graph::build(p, 10_000);
    let ids: Vec<_> = g.nodes.iter().map(|n| n.id.as_str()).collect();
    assert!(ids.contains(&"apps/web/src/components") && ids.contains(&"apps/web/src/hooks"), "{ids:?}");
    assert!(ids.contains(&"apps/web"), "arquivos soltos ficam no bloco do pacote: {ids:?}");
    assert!(g.edges.iter().any(|e| e.from == "apps/web/src/components" && e.to == "packages/db"), "{:?}", g.edges);

    let stack: Vec<_> = sapo_core::stack::detect(p).iter().map(|t| t.icon).collect();
    assert!(stack.contains(&"react") && stack.contains(&"drizzle"), "{stack:?}");
}

#[test]
fn reads_saved_conversations() {
    use sapo_core::history::*;
    assert_eq!(
        project_dir(std::path::Path::new("/h"), std::path::Path::new("/Users/a/Projetos de Código/Koomp")),
        std::path::PathBuf::from("/h/.claude/projects/-Users-a-Projetos-de-C-digo-Koomp")
    );
    assert!(valid_id("7d2cdbe2-3b32-4528-8690-2e90b3bedc1c") && !valid_id("../x") && !valid_id(""));

    let dir = tempfile::tempdir().unwrap();
    let f = dir.path().join("abc-123.jsonl");
    std::fs::write(&f, [
        r#"{"type":"user","message":{"role":"user","content":"<system-reminder>ignorar</system-reminder>"}}"#,
        r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"cria a api"}]}}"#,
        r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Feito."},{"type":"tool_use","name":"Write","input":{"file_path":"src/a.ts"}}]}}"#,
        r#"{"type":"user","isSidechain":true,"message":{"role":"user","content":"subagente"}}"#,
        r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"ok"}]}}"#,
    ].join("\n")).unwrap();
    let msgs = load_file(&f, 50);
    assert_eq!(msgs.iter().map(|m| m.role).collect::<Vec<_>>(), ["user", "assistant", "tool"]);
    assert_eq!(msgs[2].text, "Write\tsrc/a.ts");
    let list = list_in(dir.path(), 10);
    assert_eq!((list[0].id.as_str(), list[0].title.as_str()), ("abc-123", "cria a api"));
}
