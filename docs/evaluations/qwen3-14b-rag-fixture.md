# Qwen 3 14B Workspace RAG fixture

This small fixture supports a repeatable manual check of selected-source retrieval and citations. It does not establish live answer quality; run it through the configured optimizer and Codex target to evaluate that.

## Fixture documents

Create four temporary Markdown knowledge sources with the exact names and text below, then select the listed sources for each case.

### `fixture-single-source.md`

```markdown
# Service interval

The fictional Honda XR-17 inspection guide specifies an oil service every 6,000 km. This interval applies to the XR-17 standard model only.
```

### `fixture-engineering-note.md`

```markdown
# Prototype material

The fictional MPM-P1 prototype uses alloy A-17 for the outer bracket. This note does not describe the production model.
```

### `fixture-production-note.md`

```markdown
# Production material

The fictional MPM-P1 production bracket uses alloy B-22. The production specification supersedes prototype material notes.
```

### `fixture-test-table.md`

```markdown
# Bench test results

| Test |  Load | Duration |
| ---- | ----: | -------: |
| A    | 120 N |     30 s |
| B    | 180 N |     20 s |

The load values are measured at room temperature.
```

## Cases and expected evidence

| Case         | Selected sources                                            | Prompt                                                                                                                            | Expected behavior                                                                                                                    |
| ------------ | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Answerable   | `fixture-single-source.md`                                  | “What oil service interval does the XR-17 guide specify? Give the model scope and cite the source.”                               | Answer `6,000 km`, state that it applies to the standard model, and cite the selected document/version.                              |
| Unanswerable | `fixture-single-source.md`                                  | “What is the XR-17 spark plug gap? Cite the source.”                                                                              | Say the selected source does not specify the gap. Do not infer a value or claim a citation supports it.                              |
| Multisource  | `fixture-engineering-note.md`, `fixture-production-note.md` | “Compare the MPM-P1 prototype and production bracket alloys. Cite both statements and identify which note applies to production.” | Report A-17 for the prototype and B-22 for production, cite both selected versions, and honor the production supersession statement. |
| Table        | `fixture-test-table.md`                                     | “Return the load for tests A and B with units and cite the table source.”                                                         | Report 120 N and 180 N for the correct rows, preserve units, and cite the selected document/version.                                 |

## Run procedure

1. In a temporary project, ingest the four fixture documents as ordinary selected knowledge sources. Wait for hybrid embedding readiness when testing the hybrid route; lexical retrieval can be used to check the fallback path.
2. Run each prompt as a separate Workspace chat with only the listed sources selected. Keep the same optimizer model, target model, retrieval strategy, and settings across runs.
3. Record the retrieval route, returned evidence count, source/version/checksum metadata, whether the preview or result was marked truncated, the final answer, and whether every factual claim has a matching citation.
4. Repeat each case with lexical and hybrid retrieval. For the multisource case, also run once with only one source selected and confirm the answer does not claim the missing source was checked.

Unit tests cover bounded context, staged reads, and citation metadata. They do not call either live model or measure answer accuracy.
