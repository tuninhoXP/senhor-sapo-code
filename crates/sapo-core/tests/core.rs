use sapo_core::protocol::{parse_line, permission_response, Event, PermissionDecision, PermissionRequest};
use sapo_core::stack::{detect, Kind};
use sapo_core::SessionConfig;

#[test]
fn parses_recorded_session() {
    let events: Vec<Event> = include_str!("fixtures/write_denied.jsonl").lines().flat_map(parse_line).collect();

    assert!(matches!(events.first(), Some(Event::Init { .. })));
    assert!(events.iter().any(|e| matches!(e, Event::ToolUse { name, .. } if name == "Write")));
    assert!(events.iter().any(|e| matches!(e, Event::ToolResult { is_error: true, .. })));
    assert!(events.iter().any(|e| matches!(e, Event::Text(_))));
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

    let req2 = PermissionRequest { request_id: "r2".into(), tool_name: "Bash".into(), input: serde_json::json!({}) };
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
