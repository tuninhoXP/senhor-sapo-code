<p align="center"><img src="assets/mascote-sapo.webp" width="160" alt="Senhor Sapo"></p>

# Senhor Sapo Code

Um app desktop leve e bonito para o Claude Code, feito com Rust e Tauri.

- **Motor:** o CLI oficial `claude` roda por baixo, então funciona com a sua assinatura do Claude.
- **Leve:** só a sessão ativa fica viva, e MCP/settings carregam sob demanda. A meta é ~10× menos RAM que um cliente Electron.
- **Visual:** layout do VS Code, acabamento Apple / Liquid Glass, tema claro e escuro automático.
- **Stack em órbita:** detecta a stack e a infra do projeto e mostra os ícones em volta do Senhor Sapo.
- **Diagrama vivo:** acende os arquivos que o Claude está tocando, sem gastar token, junto com um grafo de imports local.

> Status: especificação. Veja [docs/SPEC.md](docs/SPEC.md).

Projeto da comunidade, sem afiliação com a Anthropic. "Claude" é marca da Anthropic.

## Licença
MIT
