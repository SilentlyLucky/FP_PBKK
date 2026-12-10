# Qwen3 Workspace optimizer skill catalog

The server always loads `AGENTS.md` and this short catalog for the Qwen3 14B optimizer. It loads only the relevant skill from the fixed application resource directory:

- Load `skills/rag/SKILL.md` when selected sources are available for this run.
- Load `skills/compare/SKILL.md` when the user's request asks to compare items, versions, options, or evidence.

The loader accepts task conditions only. It never reads a path supplied by the user or loads these files into the Codex target runtime.
