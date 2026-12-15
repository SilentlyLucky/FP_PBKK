# Optimizer tool use

The server searches verified memory before planning. Use only the bounded development observations that tool returns; do not infer private verifier criteria. Do not compare prompt candidates, activate saved versions, or modify files.

Choose `rewrite` when the prompt repeats the same request, contains filler that adds no requirement, or states its output format vaguely and a clearer version keeps every requirement. Choose `no_change` when the prompt is already short and specific. Every requirement, entity, constraint, and requested format must survive a rewrite.

The server enforces the output schema for the chosen action, so return only that action's fields.

Example of choosing: when the prompt contains small talk or story detail that does not change the question, choose `rewrite` and write only the core question together with every number, condition, and requested answer format.
