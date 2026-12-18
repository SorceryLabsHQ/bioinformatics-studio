# Contributing to Sorcery Studio

Thanks for contributing!

## Local setup

1. Copy `config/opensource.json` to `~/.sorcery/config.json` (or pass `SORCERY_CONFIG=config/opensource.json`).
2. Copy `frontend/.env.example` to `frontend/.env.local` if you need custom Firebase or analytics settings.
3. Run tests before opening a pull request:
   - Backend: `cd backend && uv run pytest`
   - Frontend: `cd frontend && npm test`

## License

By contributing, you agree that your contributions will be licensed under the Apache License 2.0.
