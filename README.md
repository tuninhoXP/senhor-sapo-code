<p align="center"><img src="assets/mascote-sapo.webp" width="160" alt="Senhor Sapo"></p>

# Senhor Sapo Code

Um app desktop leve e bonito para o Claude Code, feito com Rust e Tauri.

- **Motor:** o CLI oficial `claude` roda por baixo, então funciona com a sua assinatura do Claude.
- **Leve:** só a sessão ativa fica viva, e MCP/settings carregam sob demanda. A meta é ~10× menos RAM que um cliente Electron.
- **Visual:** layout do VS Code, acabamento Apple / Liquid Glass, tema claro e escuro automático.
- **Stack em órbita:** detecta a stack e a infra do projeto e mostra os ícones em volta do Senhor Sapo.
- **Diagrama vivo:** acende os arquivos que o Claude está tocando, sem gastar token, junto com um grafo de imports local.

> Status: protótipo inicial. Veja [docs/SPEC.md](docs/SPEC.md).

## O que já existe
O app desktop (`apps/desktop`) é feito em Tauri 2, com a UI em JS puro, sem framework. A área central tem 4 estados:

| Estado | O que mostra (sempre a partir de eventos reais) |
|---|---|
| **Idle** | O Senhor Sapo com a stack detectada nos manifestos orbitando em volta |
| **Building** | O recorte da tarefa atual: blocos surgindo e pulsando, conexões, dependências com logo, testes e a timeline das etapas |
| **Architecture** | A arquitetura persistente em `.sapo/architecture.json`: blocos estáveis que você pode arrastar, propostas para revisar e os níveis Módulos e Sistema |
| **Decision** | Quando o agente usa `AskUserQuestion`, as alternativas aparecem com trade-offs e diagramas, e você decide |

Também tem:
- Explorador de arquivos com o +/− do git.
- Botões de commit, push, servidor local e deploy, este último com confirmação.
- Paleta de slash commands (⌘K).
- Seletor de modelo (`/model`).
- Diálogo de permissões.

O núcleo `crates/sapo-core` cuida de:
- protocolo stream-json;
- grafo de imports (JS/TS, Rust, Python);
- arquitetura incremental;
- git, stack e detecção de dev e deploy.

Nada disso gasta token.

```bash
cargo test
cargo run -p senhor-sapo-code          # o app
cargo run -p sapo-core --example dump -- <pasta>   # o que o app enxerga de um projeto
```

**Medido (macOS, release, sem projeto aberto):**
- Binário de 7,3 MB.
- A UI ocupa cerca de 275 MB de RAM, somando o app e os processos do WebKit.

Com um projeto aberto, soma-se o processo `claude`, de cerca de 300 MB, que é encerrado depois de 10 minutos parado.

## Licença
MIT
