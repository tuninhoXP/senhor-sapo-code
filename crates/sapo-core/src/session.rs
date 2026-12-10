//! Uma sessão = um processo `claude` vivo, falando stream-json.
//!
//! Decisões de recurso (medidas, ver docs/SPEC.md):
//! - MCP desligado por padrão (`--strict-mcp-config`): −4 s de CPU por início.
//! - `setting_sources` configurável: vazio economiza ~60 MB, mas ignora hooks e CLAUDE.md.
//! - Sessão parada pode ser encerrada e retomada com `resume`.

use std::path::PathBuf;
use std::process::Stdio;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::mpsc;

use crate::protocol::{self, Event, PermissionDecision, PermissionRequest};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("falha ao iniciar o claude: {0}")]
    Spawn(std::io::Error),
    #[error("falha de E/S com o claude: {0}")]
    Io(#[from] std::io::Error),
}

/// Como iniciar o processo `claude`.
#[derive(Debug, Clone)]
pub struct SessionConfig {
    /// Binário do claude (padrão: `claude` no PATH).
    pub binary: PathBuf,
    /// Pasta do projeto.
    pub cwd: PathBuf,
    /// Retomar uma sessão existente pelo id.
    pub resume: Option<String>,
    /// Modelo (`sonnet`, `opus`, `haiku`...). `None` = padrão do claude.
    pub model: Option<String>,
    /// Config MCP em JSON. `None` = nenhum servidor MCP.
    pub mcp_config: Option<String>,
    /// Fontes de settings (`user,project,local`). `None` = padrão do claude.
    pub setting_sources: Option<String>,
    /// Texto extra no system prompt (ex.: pedir decisões via AskUserQuestion).
    pub append_system_prompt: Option<String>,
    /// Nível de esforço (`low`, `medium`, `high`, `xhigh`, `max`). `None` = padrão do claude.
    pub effort: Option<String>,
    /// Modo de permissão (`default`, `acceptEdits`, `auto`, `plan`...). `None` = padrão do claude.
    pub permission_mode: Option<String>,
}

impl SessionConfig {
    pub fn new(cwd: impl Into<PathBuf>) -> Self {
        Self {
            binary: "claude".into(),
            cwd: cwd.into(),
            resume: None,
            model: None,
            mcp_config: None,
            setting_sources: None,
            append_system_prompt: None,
            effort: None,
            permission_mode: None,
        }
    }

    /// Argumentos de linha de comando, separados para poderem ser testados.
    pub fn args(&self) -> Vec<String> {
        let mut a: Vec<String> = [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--permission-prompt-tool",
            "stdio",
            "--strict-mcp-config",
            "--mcp-config",
        ]
        .map(String::from)
        .into();
        a.push(self.mcp_config.clone().unwrap_or_else(|| r#"{"mcpServers":{}}"#.into()));
        if let Some(s) = &self.setting_sources {
            a.extend(["--setting-sources".into(), s.clone()]);
        }
        if let Some(m) = &self.permission_mode {
            a.extend(["--permission-mode".into(), m.clone()]);
        }
        if let Some(e) = &self.effort {
            a.push(format!("--effort={e}"));
        }
        if let Some(m) = &self.model {
            a.extend(["--model".into(), m.clone()]);
        }
        if let Some(p) = &self.append_system_prompt {
            a.extend(["--append-system-prompt".into(), p.clone()]);
        }
        if let Some(r) = &self.resume {
            a.extend(["--resume".into(), r.clone()]);
        }
        a
    }
}

/// Processo `claude` ativo.
pub struct Session {
    child: Child,
    stdin: ChildStdin,
    events: mpsc::Receiver<Event>,
}

impl Session {
    /// Inicia o `claude` e faz o handshake `initialize`.
    pub async fn spawn(config: &SessionConfig) -> Result<Self, Error> {
        let mut child = Command::new(&config.binary)
            .args(config.args())
            .current_dir(&config.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(Error::Spawn)?;

        let stdin = child.stdin.take().expect("stdin piped");
        let stdout = child.stdout.take().expect("stdout piped");
        let (tx, events) = mpsc::channel(256);

        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                for ev in protocol::parse_line(&line) {
                    if tx.send(ev).await.is_err() {
                        return;
                    }
                }
            }
        });

        let mut s = Self { child, stdin, events };
        s.write(&protocol::initialize_request("sapo-init")).await?;
        Ok(s)
    }

    async fn write(&mut self, v: &Value) -> Result<(), Error> {
        let mut line = serde_json::to_vec(v).expect("json válido");
        line.push(b'\n');
        self.stdin.write_all(&line).await?;
        self.stdin.flush().await?;
        Ok(())
    }

    /// Envia uma mensagem do usuário.
    pub async fn send(&mut self, text: &str) -> Result<(), Error> {
        self.write(&protocol::user_message(text)).await
    }

    /// Envia um pedido de controle (`set_model`, `interrupt`...). A resposta chega
    /// como [`Event::ControlResponse`] com o mesmo `request_id`.
    pub async fn control(&mut self, request_id: &str, request: Value) -> Result<(), Error> {
        self.write(&protocol::control_request(request_id, request)).await
    }

    /// Responde a um pedido de permissão.
    pub async fn decide(&mut self, req: &PermissionRequest, decision: PermissionDecision) -> Result<(), Error> {
        self.write(&protocol::permission_response(req, &decision)).await
    }

    /// Próximo evento; `None` quando o processo termina.
    pub async fn next_event(&mut self) -> Option<Event> {
        self.events.recv().await
    }

    /// Pid do processo `claude` (para estatísticas de CPU e RAM).
    pub fn pid(&self) -> Option<u32> {
        self.child.id()
    }

    /// Encerra o processo (a sessão pode ser retomada depois com `resume`).
    pub async fn shutdown(mut self) {
        drop(self.stdin);
        let _ = self.child.wait().await;
    }
}
