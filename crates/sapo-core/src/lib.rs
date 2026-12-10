//! Núcleo do Senhor Sapo Code.
//!
//! - [`protocol`]: tipos do protocolo stream-json do CLI `claude`.
//! - [`session`]: processo `claude` vivo, envio de mensagens e permissões.
//! - [`stack`]: detecção da stack e da infra do projeto, sem gastar token.

pub mod protocol;
pub mod session;
pub mod stack;

pub use protocol::{Event, PermissionDecision, PermissionRequest};
pub use session::{Session, SessionConfig};
