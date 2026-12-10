//! Protocolo stream-json do CLI `claude` (JSON por linha em stdin/stdout).
//!
//! O protocolo não tem documentação formal e muda entre versões, por isso o
//! parser é tolerante: o que não for reconhecido vira [`Event::Other`] com o
//! JSON cru, em vez de derrubar a sessão. Verificado com claude 2.1.322.

use serde::Serialize;
use serde_json::{json, Value};

/// Evento vindo do `claude`, já classificado para a UI.
/// Serializa como `{"kind": "...", "data": ...}`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", content = "data", rename_all = "snake_case")]
pub enum Event {
    /// Início da sessão: id e modelo.
    Init { session_id: String, model: Option<String> },
    /// Texto do assistente (bloco completo).
    Text { text: String },
    /// Pedaço de texto chegando em tempo real (`--include-partial-messages`).
    TextDelta { text: String },
    /// O assistente chamou uma ferramenta (Read, Edit, Bash...).
    ToolUse { id: String, name: String, input: Value },
    /// Resultado de uma ferramenta.
    ToolResult { tool_use_id: String, content: Value, is_error: bool },
    /// O `claude` pede permissão para usar uma ferramenta.
    Permission(PermissionRequest),
    /// Fim do turno.
    /// `duration_ms` = turno inteiro; `api_ms` = tempo esperando a API (latência real do modelo).
    Result { session_id: String, is_error: bool, cost_usd: Option<f64>, duration_ms: Option<u64>, api_ms: Option<u64> },
    /// Resposta a um `control_request` nosso. A do `initialize` traz os slash
    /// commands, os modelos disponíveis e a conta.
    ControlResponse { request_id: String, response: Value },
    /// Qualquer outro evento, preservado para depuração.
    Other(Value),
}

/// Pedido de permissão (`control_request` / `can_use_tool`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PermissionRequest {
    pub request_id: String,
    pub tool_name: String,
    pub input: Value,
    /// Sugestões do próprio claude para não perguntar de novo (modo da sessão ou regras do projeto).
    pub suggestions: Value,
}

/// Decisão do usuário para um [`PermissionRequest`].
#[derive(Debug, Clone, PartialEq)]
pub enum PermissionDecision {
    Allow,
    /// Permite com a entrada alterada. Usado para responder o `AskUserQuestion`
    /// (a entrada original + `answers`).
    AllowWith(Value),
    /// Permite e aplica as sugestões (ex.: aceitar edições na sessão, `npm install *` no projeto).
    AllowAlways(Value),
    Deny { message: String },
}

/// Converte uma linha de stdout em zero ou mais eventos.
/// Uma mensagem do assistente pode ter vários blocos (texto + tool_use).
pub fn parse_line(line: &str) -> Vec<Event> {
    let Ok(v) = serde_json::from_str::<Value>(line) else {
        return vec![];
    };
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or_default().to_owned();

    match v.get("type").and_then(Value::as_str) {
        Some("system") if v.get("subtype").and_then(Value::as_str) == Some("init") => vec![Event::Init {
            session_id: s(&v, "session_id"),
            model: v.get("model").and_then(Value::as_str).map(str::to_owned),
        }],
        Some(role @ ("assistant" | "user")) => {
            // Texto com papel "user" vindo do claude é contexto injetado (conteúdo de skills,
            // lembretes): nunca é fala do usuário, que o app já mostra sozinho.
            let is_user = role == "user";
            let blocks = v.pointer("/message/content").cloned().unwrap_or(Value::Null);
            let Some(blocks) = blocks.as_array() else {
                return vec![Event::Other(v)];
            };
            blocks
                .iter()
                .filter_map(|b| match b.get("type").and_then(Value::as_str) {
                    Some("text") if is_user => None,
                    Some("text") => Some(Event::Text { text: s(b, "text") }),
                    Some("tool_use") => Some(Event::ToolUse {
                        id: s(b, "id"),
                        name: s(b, "name"),
                        input: b.get("input").cloned().unwrap_or(Value::Null),
                    }),
                    Some("tool_result") => Some(Event::ToolResult {
                        tool_use_id: s(b, "tool_use_id"),
                        content: b.get("content").cloned().unwrap_or(Value::Null),
                        is_error: b.get("is_error").and_then(Value::as_bool).unwrap_or(false),
                    }),
                    _ => None,
                })
                .collect()
        }
        Some("stream_event") => match (v.pointer("/event/type").and_then(Value::as_str), v.pointer("/event/delta/type").and_then(Value::as_str)) {
            (Some("content_block_delta"), Some("text_delta")) => vec![Event::TextDelta { text: v.pointer("/event/delta/text").and_then(Value::as_str).unwrap_or_default().to_owned() }],
            _ => vec![],
        },
        Some("control_request") if v.pointer("/request/subtype").and_then(Value::as_str) == Some("can_use_tool") => {
            vec![Event::Permission(PermissionRequest {
                request_id: s(&v, "request_id"),
                tool_name: v.pointer("/request/tool_name").and_then(Value::as_str).unwrap_or_default().to_owned(),
                input: v.pointer("/request/input").cloned().unwrap_or(Value::Null),
                suggestions: v.pointer("/request/permission_suggestions").cloned().unwrap_or(Value::Null),
            })]
        }
        Some("control_response") => vec![Event::ControlResponse {
            request_id: v.pointer("/response/request_id").and_then(Value::as_str).unwrap_or_default().to_owned(),
            response: v.pointer("/response/response").cloned().unwrap_or(Value::Null),
        }],
        Some("result") => vec![Event::Result {
            session_id: s(&v, "session_id"),
            is_error: v.get("is_error").and_then(Value::as_bool).unwrap_or(false),
            cost_usd: v.get("total_cost_usd").and_then(Value::as_f64),
            duration_ms: v.get("duration_ms").and_then(Value::as_u64),
            api_ms: v.get("duration_api_ms").and_then(Value::as_u64),
        }],
        _ => vec![Event::Other(v)],
    }
}

/// Mensagem do usuário.
pub fn user_message(text: &str) -> Value {
    json!({"type": "user", "message": {"role": "user", "content": text}})
}

/// Handshake inicial; a resposta traz, entre outras coisas, os slash commands.
pub fn initialize_request(request_id: &str) -> Value {
    json!({"type": "control_request", "request_id": request_id, "request": {"subtype": "initialize"}})
}

/// Pedido de controle genérico, ex.: `{"subtype": "set_model", "model": "opus"}`.
pub fn control_request(request_id: &str, request: Value) -> Value {
    json!({"type": "control_request", "request_id": request_id, "request": request})
}

/// Resposta a um pedido de permissão.
pub fn permission_response(req: &PermissionRequest, decision: &PermissionDecision) -> Value {
    let inner = match decision {
        PermissionDecision::Allow => json!({"behavior": "allow", "updatedInput": req.input}),
        PermissionDecision::AllowWith(input) => json!({"behavior": "allow", "updatedInput": input}),
        PermissionDecision::AllowAlways(perms) => json!({"behavior": "allow", "updatedInput": req.input, "updatedPermissions": perms}),
        PermissionDecision::Deny { message } => json!({"behavior": "deny", "message": message}),
    };
    json!({"type": "control_response", "response": {"subtype": "success", "request_id": req.request_id, "response": inner}})
}
