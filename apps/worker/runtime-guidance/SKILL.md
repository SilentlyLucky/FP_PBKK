# Qwen3 Workspace optimizer skill catalog

The server always loads `AGENTS.md` and this catalog. It loads only the skills whose conditions hold, from the fixed application resource directory:

- Load `skills/tools/SKILL.md` for the planner stage (tool use).
- Load `skills/rewrite/SKILL.md` for the rewrite and review stages.
- Load `skills/rag/SKILL.md` when selected sources are available for this run.
- Load `skills/compare/SKILL.md` when the user's request asks to compare items, versions, options, or evidence.

The loader accepts task conditions only. It never reads a path supplied by the user or loads these files into the target runtime.
