# Senhor Sapo Code — especificação viva

> Atualizado em 2026-12-10. Nome: **Senhor Sapo Code**.

## Objetivo
Um app desktop leve e bonito para usar o Claude Code com a **assinatura** do Ryan.
- Por baixo roda o `claude` oficial, e nunca se reaproveita o token OAuth fora dele.
- O ganho vem da arquitetura (sessões preguiçosas, MCP sob demanda) e do design. A linguagem não muda a latência, que é de rede + modelo.

## Decisões
| Tema | Decisão | Por quê |
|---|---|---|
| Motor | `claude` oficial em `stream-json` | É o único caminho legítimo com assinatura |
| UI | **Tauri 2** | Chega no visual rápido; ~50–100 MB a mais que GPUI, aceitável |
| Lógica | Crate Rust `core` separado da UI | Permite trocar a UI por GPUI no futuro sem reescrever |
| Sessões | Só a ativa fica viva; inativas morrem e voltam com `--resume` | Hoje o app desktop mantém 12 processos, ~2,2 GB |
| MCP / settings | Desligados por padrão, ligados por sessão | Medido: −4 s de CPU e −90 MB por processo |
| Permissões | `--permission-prompts host` → diálogo próprio | Fica no controle da UI |
| Histórico | Ler `~/.claude/projects/*.jsonl`, sem banco próprio na v1 | Zero duplicação |

## Medições de referência (claude 2.1.322, macOS)
| Config | Tempo | CPU | RAM |
|---|---|---|---|
| Padrão (plugins + MCP) | 6,95 s | 5,29 s | 365 MB |
| Sem MCP | 4,59 s | 1,21 s | 332 MB |
| Sem MCP + `--setting-sources ""` | 4,11 s | 0,90 s | 275 MB |
| `--bare` | ❌ não lê a assinatura (keychain) | — | — |
| App desktop atual (total) | — | 6–10% ocioso | ~4 GB |

**Meta:** UI < 100 MB + ~300 MB por sessão ativa, CPU ociosa ~0%.

## Design
**Referências:** o layout do VS Code e o acabamento da Apple (WWDC *Designing Fluid Interfaces*, materiais, Liquid Glass).

**Layout:**
```
┌──────────┬────────────────────────────────┬────┐
│ Explorer │  Transcript / chat             │ ⬡  │
│ pastas e │  (cards de tool, diff inline)  │ ⬡  │  ← stack + infra
│ arquivos │                                │ ⬡  │
│ (sempre) │                                │    │
│          ├────────────────────────────────┤    │
│          │  Composer (vidro flutuante)    │    │
└──────────┴────────────────────────────────┴────┘
```

**Princípios:**
- **Extremamente minimalista, mas simples, não vazio.** Cada elemento tem que se justificar. O caminho comum vem primeiro; o avançado fica um nível abaixo.
- **Claro e escuro automático** via `prefers-color-scheme`, com cores como tokens em `:root`. A troca entre temas é suave, sem salto de brilho.
- **Fonte do sistema** (`system-ui` / SF Pro, SF Mono no código). O tracking varia com o tamanho: −0,02em em títulos, 0 no corpo.
- **Materiais:**
  - Barra lateral = material mais pesado (vibrancy nativa via crate `window-vibrancy`, NSVisualEffectView).
  - Composer e toolbars = vidro leve, com `backdrop-filter: blur(20px) saturate(180%)` e uma borda superior clara.
  - Nunca empilhar vidro claro sobre vidro claro.
  - O conteúdo rola por baixo das barras, com fade nas bordas em vez de linhas de 1px.
  - Liquid Glass "real" (NSGlassEffectView, macOS 26) não é exposto pelo Tauri. Na v1 vai uma **aproximação**: CSS + vibrancy nativa. Avaliar um plugin nativo depois.
- **Movimento:**
  - Springs criticamente amortecidos (damping 1.0, response 0.3–0.4). Bounce só depois de um gesto com momentum.
  - Feedback no pointer-down.
  - Tudo interrompível.
  - Painéis entram e saem pelo mesmo caminho.
- **Acessibilidade:** respeitar `prefers-reduced-motion` (crossfade), `prefers-reduced-transparency` (sólido) e `prefers-contrast`.

## Ideia: barra de stack + infra (lado direito)
Uma coluna fina de ícones com as tecnologias detectadas no projeto aberto.
- **Detecção** (no `core`, em Rust, rápida):
  - Por manifestos: `package.json` (deps → React, Next, Vite...), `Cargo.toml`, `go.mod`, `pyproject.toml`/`requirements.txt`, `Gemfile`, `composer.json`.
  - Infra: `Dockerfile`/`compose.yaml`, `wrangler.toml` (Cloudflare), `vercel.json`, `netlify.toml`, `fly.toml`, `*.tf` (Terraform → provider AWS/GCP...), `cdk.json`, `serverless.yml`, `.github/workflows` (GitHub Actions), `k8s`/Helm, `prisma/schema.prisma`, `drizzle.config.*`, `.env.example` (sinais de Neon, Supabase, Stripe...).
  - Re-detectar quando os manifestos mudam (crate `notify`).
- **Ícones:** [Simple Icons](https://simpleicons.org) (licença CC0), monocromáticos por padrão. A cor da marca aparece no hover. Os logos são marcas registradas: tudo bem para identificar a tecnologia, mas não para usar como marca do app.
- **Interação:**
  - Hover: nome + versão + arquivo de origem.
  - Clique: abre o manifesto.
  - Divisor entre **Stack** (linguagens/frameworks) e **Infra**.
- **Extra futuro:** marcar a tecnologia que o Claude está tocando no turno atual (por exemplo, acender o ícone do Cloudflare quando ele edita `wrangler.toml`).

## Tela inicial (referência: `../assets/ref-tela-inicial.webp`)
- **Fundo:** off-white quente, com um brilho suave atrás do mascote. No modo escuro, a mesma ideia em grafite.
- **Esquerda:**
  - Seletor do projeto e a árvore de arquivos.
  - Embaixo, os atalhos: Memória, Configurações, Personalizar e Agendados.
- **Centro:**
  - O **mascote** (`../assets/mascote-sapo.webp`), um sapo verde de óculos, também usado como ícone do app. Ele fica animado no centro.
  - Os **ícones da stack flutuam ao redor dele**, numa órbita lenta, substituindo a coluna da direita na tela inicial.
  - O composer fica abaixo, com o placeholder "Como posso ajudar no seu projeto?".
- **Animação do mascote:**
  - Respira em repouso, pisca, segue o cursor com os olhos.
  - Fica "pensando" enquanto o Claude trabalha e comemora quando termina.
  - Formato: Rive ou Lottie (vetorial, leve), ou sprites a partir do render 3D.
  - Com `prefers-reduced-motion`, fica parado.
- **Durante a conversa:** o mascote encolhe para um avatar pequeno, e os ícones da stack voltam para uma barra discreta.

## Atalhos = slash commands do claude
Cada botão é só uma interface visual para um `/comando` do motor:
- **Agendados** → roda o comando de tarefas agendadas e lista as tarefas em cards.
- **Memória** → `/memory`.
- **Configurações** → `/config`, mais os settings do app.
- **Personalizar** → tema do app, skills e o que carregar por sessão.

**Risco:** alguns slash commands só funcionam na TUI interativa e não no modo `stream-json`. Testar no protótipo quais respondem em modo headless. Os que não responderem viram implementação nativa (ler e escrever os arquivos de config direto).

## Skills visuais
O Ryan é extremamente visual: tudo que puder virar imagem, diagrama ou animação, vira.
- **Skills com renderizador próprio no app:** a skill devolve JSON ou Mermaid num formato combinado, e o app desenha bonito em vez de mostrar texto.
- **Skill "mapa do projeto":** roda no início ou quando a stack é fechada, e de novo sob demanda.
  - Gera um diagrama de arquitetura (Mermaid/JSON) e salva em `.harness/diagram.json`.
  - Custa poucos milhares de tokens, uma única vez.
  - É exibida junto com os ícones da stack.
- **Diagrama vivo, sem gastar token:** enquanto o Claude coda, o app acende no diagrama os arquivos e módulos que ele está lendo ou editando, a partir dos eventos de tool do stream-json.
  - Dá para assistir o trabalho em vez de ficar entediado.
- **Grafo de imports local, também sem token:** análise estática em Rust (tree-sitter) mostra as dependências reais entre os arquivos. Complementa o diagrama semântico feito pela skill.

## Escopo da v1
1. Explorer de pastas e arquivos (esquerda, sempre visível)
2. Transcript com streaming, markdown e código colorido (`shiki`)
3. Cards de ferramenta + diff inline
4. Diálogo de permissão
5. Lista de tarefas a partir do `TodoWrite`
6. Sessões preguiçosas (`--resume`)
7. Barra de stack + infra

**Fora da v1:** navegador embutido, artifacts, connectors, sessões na nuvem.

## Riscos
- **O protocolo stream-json muda entre versões.** Fixar a versão do `claude` e manter testes com fixtures gravadas.
- **Liquid Glass real** depende de API nativa.
- **Referências a estudar:**
  - [claude-code-rust](https://docs.rs/crate/claude-code-rust/3.0.0/source/Cargo.toml) — AGPL: só estudar, não copiar.
  - [claude-wrapper](https://docs.rs/claude-wrapper) e [ccwire](https://docs.rs/ccwire) — bibliotecas do protocolo.
  - [Opcode](https://github.com/winfunc/opcode) — Tauri, MIT.

## Pendências
- [x] Nome: Senhor Sapo Code
- [x] Repo criado
- [ ] Protótipo do `core`: spawn + stream-json + permissão
