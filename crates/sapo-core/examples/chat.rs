//! Chat mínimo no terminal para testar o core com o claude de verdade.
//!
//! ```bash
//! cargo run -p sapo-core --example chat -- "crie a.txt com oi"
//! ```
//! Pedidos de permissão aparecem no terminal: responda s/n.

use std::io::Write;

use sapo_core::{Event, PermissionDecision, Session, SessionConfig};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let prompt = std::env::args().skip(1).collect::<Vec<_>>().join(" ");
    let prompt = if prompt.is_empty() { "diga oi em uma frase".to_owned() } else { prompt };

    let cwd = std::env::current_dir()?;
    println!("🐸 stack: {:?}", sapo_core::stack::detect(&cwd).iter().map(|t| t.name).collect::<Vec<_>>());

    let mut s = Session::spawn(&SessionConfig::new(cwd)).await?;
    s.send(&prompt).await?;

    while let Some(ev) = s.next_event().await {
        match ev {
            Event::Init { session_id, model } => println!("· sessão {session_id} ({})", model.unwrap_or_default()),
            Event::Text { text } => println!("\n{text}"),
            Event::ToolUse { name, input, .. } => println!("🔧 {name} {input}"),
            Event::Permission(req) => {
                print!("🔐 permitir {} {}? [s/n] ", req.tool_name, req.input);
                std::io::stdout().flush()?;
                let mut ans = String::new();
                std::io::stdin().read_line(&mut ans)?;
                let d = if ans.trim().eq_ignore_ascii_case("s") {
                    PermissionDecision::Allow
                } else {
                    PermissionDecision::Deny { message: "Negado pelo usuário".into() }
                };
                s.decide(&req, d).await?;
            }
            Event::Result { cost_usd, is_error, .. } => {
                println!("\n✓ fim do turno (erro: {is_error}, custo equivalente: {:?} USD)", cost_usd);
                break;
            }
            _ => {}
        }
    }
    s.shutdown().await;
    Ok(())
}
