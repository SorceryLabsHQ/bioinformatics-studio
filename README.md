<p align="center">
  <img src="docs/assets/hero.png" alt="Bioinformatics Studio by Sorcery Labs" width="820" />
</p>

<h1 align="center">Bioinformatics Studio</h1>

<p align="center">
  <b>The open-source computational biology harness for all your research workflows.</b><br />
  AI builds the pipeline — you inspect every tool, tune every parameter, and keep your data on your machine.
</p>

<p align="center">
  <a href="https://www.sorcery-labs.com/">Website</a> ·
  <a href="https://www.sorcery-labs.com/pots">Hosted (Sorcery Pots)</a> ·
  <a href="https://docs.sorcery-labs.com/">Docs</a> ·
  <a href="https://github.com/SorceryLabsHQ/SorceryStudio">Example Runbooks</a> ·
  <a href="./LICENSE">License</a>
</p>

---

Built by **[Sorcery Labs](https://www.sorcery-labs.com/)**, Bioinformatics Studio brings pipelines, notebooks, scientific viewers, terminals, and an inspectable AI agent into a single local-first workspace for macOS, Windows, Linux, and Docker.

## Highlights

- **Inspectable AI agent** — Multi-step agent harness with permission gates, workspace confinement, subagents, scheduled routines, and a persistent knowledge graph. Works with local models (Ollama, vLLM, or any OpenAI-compatible server) or a configured gateway.
- **Visual workflows (`.runbook`)** — Plain-text, typed JSON pipelines where every node can be opened, edited, wired, and re-run.
- **Notebooks & traces (`.nbook`, `.tracebook`, `.minitrace`)** — Interactive analysis notebooks, campaign indexes, and execution traces alongside your files and terminal.
- **Built-in scientific viewers** — Interactive **NGL** 3D protein/ligand structures (with ProLIF interactions), **HiGlass** genomics/Hi-C tiles, **Ketcher** chemical editor, and **Vitessce** spatial views.
- **Extensible packs & hub** — Domain packs bundle tools, custom nodes, and starter runbooks (cheminformatics, docking, RDKit, bio-databases, and more).
- **Local-first & private** — Your samples stay on your machine. All optional telemetry, cloud sync, chat capture, and auto-update features are **off by default** in `config/opensource.json`.

<p align="center">
  <img src="docs/assets/knowledge-graph.png" alt="Knowledge Graph" width="48%" />
  &nbsp;
  <img src="docs/assets/notebook-results.png" alt="Notebook Results" width="48%" />
</p>

## Quickstart

### 1. Run locally (recommended for development & self-hosting)

**Prerequisites:** Python 3.12+ with [`uv`](https://docs.astral.sh/uv/), Node.js 22+, and optionally [Ollama](https://ollama.com/) or [vLLM](https://docs.vllm.ai/) for local models.

```bash
git clone https://github.com/SorceryLabsHQ/bioinformatics-studio.git
cd bioinformatics-studio

# Backend dependencies
cd backend && uv sync && cd ..

# Frontend dependencies
cd frontend && npm install --force && cd ..

# Start backend (:8899) + frontend (:5173) with open-source defaults
scripts/dev.sh opensource.json
```

Open **http://localhost:5173** in your browser (desktop/standalone mode includes a guest skip-login option).

To run the services separately:

```bash
# Backend
cd backend && SORCERY_CONFIG=../config/opensource.json uv run uvicorn app.main:app --reload --port 8899

# Frontend
cd frontend && npm run dev
```

#### Local models (Ollama / vLLM)

The agent can run on models served on your own machine — they show up
in the chat model picker as free entries alongside the cloud catalog.

1. Start a model server:
   - **Ollama** — `ollama serve`, then pull a model (`ollama pull qwen3.5:4b`).
   - **vLLM** — `vllm serve <model>` (add `--enable-auto-tool-choice --tool-call-parser hermes` for tool calls).
   - Any other **OpenAI-compatible** server (LM Studio, llama.cpp, MLX-LM) works too — point the vLLM integration at its `/v1` URL.
2. Open **Settings → Integrations** and enable the service, adjusting the URL if it isn't the default (`http://127.0.0.1:11434` for Ollama, `http://127.0.0.1:8000` for vLLM).
3. Pick the model in the chat composer — e.g. `ollama:qwen3.5:4b` or `vllm:HuggingFaceTB/SmolLM2-135M-Instruct`.

URLs can also be pinned via `endpoints.ollama_url` / `endpoints.vllm_url`
in `config.json`, or the `SORCERY_OLLAMA_URL` / `SORCERY_VLLM_URL`
(`OLLAMA_BASE_URL` / `VLLM_BASE_URL`) environment variables.

### 2. Run with Docker (self-hosted)

Build the standalone single-user image from `Dockerfile.server`:

```bash
docker build -f Dockerfile.server --target selfhost -t bioinformatics-studio .

docker run -d \
  --name bioinformatics-studio \
  -p 8899:8899 \
  -v ~/.sorcery:/root/.sorcery \
  bioinformatics-studio
```

Open **http://localhost:8899**.

> **Note:** `Dockerfile.server` currently targets `linux/arm64`. Use `--target dev` if you want a source-mounted image for development.

### 3. Build the desktop app (macOS / Linux / Windows)

```bash
scripts/build.sh          # builds dmg+zip (macOS), AppImage+deb (Linux), or NSIS+zip (Windows)
scripts/build.sh --fast   # faster local dev build
```

Prefer a prebuilt installer or a zero-install browser instance? Download the app at **[sorcery-labs.com](https://www.sorcery-labs.com/)** or launch a hosted instance with **[Sorcery Pots](https://www.sorcery-labs.com/pots)**.

## Configuration & feature switches

Copy `config/opensource.json` to `~/.sorcery/config.json` (or pass `SORCERY_CONFIG=/path/to/config.json`) and copy `frontend/.env.example` to `frontend/.env.local` for frontend overrides.

Every optional feature is controlled under `features` in `config.json`. `SORCERY_*` environment variables always override the config file:

| `features.*` key | Env override | Default (`opensource.json`) |
|---|---|---|
| `ollama` | `SORCERY_OLLAMA` | `true` |
| `vllm` | `SORCERY_VLLM` | `true` |
| `gateway` | `SORCERY_GATEWAY` | `false` |
| `rune` | `SORCERY_RUNE` | `false` |
| `rune_telemetry` | `SORCERY_RUNE_TELEMETRY` | `false` |
| `chat_capture` | `SORCERY_CAPTURE_CHAT` | `false` |
| `chat_capture_local` | `SORCERY_CAPTURE_LOCAL` | `false` |
| `knowledge_graph_sync` | `SORCERY_KG_SYNC` | `false` |
| `labs_agent_mirror` | `SORCERY_LABS_AGENT_MIRROR` | `false` |
| `auto_update` | `SORCERY_AUTO_UPDATE` | `false` |

**Analytics & privacy:** Optional PostHog analytics are disabled unless `VITE_POSTHOG_KEY` is set and the user explicitly accepts consent (`VITE_POSTHOG_REQUIRE_CONSENT=1`). Session recording is explicitly disabled (`disable_session_recording: true`) unless `VITE_POSTHOG_RECORD=1`.

## Project layout

```text
frontend/   Vite + React + TypeScript + Tailwind + shadcn/ui
backend/    FastAPI (uv) worker, orchestrator, AI agent harness, and viewers
packs/      Domain pack Dockerfiles, node specs, and starter runbooks
config/     Runtime config manifests (opensource.json, production.json, mac_docker.json)
scripts/    Dev, desktop build, and helper scripts
```

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for setup and test instructions, and [SECURITY.md](./SECURITY.md) to report a vulnerability.

## License

Licensed under the **[Apache License 2.0 with additional branding conditions](./LICENSE)** (see also [NOTICE](./NOTICE)).

You may not remove, obscure, or alter the Sorcery Labs logo, brand name, copyright notice, or "Sorcery" attribution in the user interface or AI agent without a separate commercial license. For commercial or white-label licensing, contact **hello@sorcery-labs.com**.
