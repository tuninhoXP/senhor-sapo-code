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
- `crates/sapo-core`: núcleo em Rust.
  - Abre o `claude` em modo stream-json, com MCP desligado por padrão.
  - Envia mensagens e recebe os eventos tipados.
  - Responde pedidos de permissão.
  - Detecta a stack e a infra do projeto.
- `design/`: mockup clicável da UI, com a tela inicial e a vista de conversa, nos temas claro e escuro.

```bash
cargo test
cargo run -p sapo-core --example chat -- "diga oi"
python3 -m http.server 4173   # depois abra http://localhost:4173/design/
```

Projeto da comunidade, sem afiliação com a Anthropic. "Claude" é marca da Anthropic.

## Licença
MIT
