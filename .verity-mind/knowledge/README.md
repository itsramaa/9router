# Knowledge Base

Structured, persistent project understanding. YAML holds facts, config, and relationships. Markdown holds explanations, architecture, conventions, and ADRs.

## Structure

| Path | Content |
|---|---|
| `config/` | project.yml, environment.yml, domains.yml, confidence.yml |
| `contracts/` | api.yml, database.yml, integrations.yml |
| `architecture/` | overview.md, layers.md, dependencies.md |
| `testing/` | environments.yml, strategy.md |
| `decisions/` | ADR-000-template.md |
| `domains/` | index.yml |
| `state/` | init.yml, update.yml |
| `knowledge/` | Free-form notes, lessons learned |

## Confidence levels

- `CONFIRMED` — user confirmed
- `DISCOVERED` — read directly from source
- `INFERRED` — concluded from evidence
- `UNKNOWN` — not yet known
- `STALE` — was valid, needs re-verification
