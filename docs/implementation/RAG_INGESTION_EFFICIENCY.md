# RAG ingestion and retrieval efficiency

## Ingestion

Automatic text splitting is structure-aware for Markdown headings, paragraphs,
fenced code, and pipe tables. Chunks are bounded to 3,600 UTF-8 bytes. This is
a byte ceiling, not a Qwen token count: the worker does not have a matching
Qwen tokenizer available for ingestion. The existing database token estimate
is still a heuristic and does not determine the chunk boundary.

The chunking policy is recorded on each document version in
sourceMetadata.promptlabChunking. It identifies the policy version, UTF-8
budget, maximum chunk size, lack of a generic overlap, table-header repetition,
and code-fence handling. Caller-supplied chunks are marked as caller-defined
instead of being described as automatically bounded.

Chunks carry a heading path and source line range in the existing heading
column; PDF chunks continue to carry their page number. When a table exceeds
the ceiling, later table groups repeat the header and separator. An oversized
table row is split on UTF-8-safe boundaries and its row/part number is recorded.
Oversized fenced code is divided into individually fenced parts with a part
number in the location field. Other oversized blocks use readable paragraph,
line, or whitespace boundaries where possible and record their part number.

Raw source content and its checksum remain unchanged. Replacing a source with a
different chunking policy changes the stored policy metadata, so the existing
version comparison creates a new document version, retires the prior version,
purges its embeddings, and queues embedding work for the new version. No
existing corpus is reindexed automatically. The existing project/version and
version/ordinal chunk indexes are sufficient; this change adds no schema
migration.

Chunking is local deterministic code. It does not call a remote LLM or send
source text to an embedding provider. Existing permission gates continue to
control embedding work; local_only is not admitted to campus retrieval or
campus embedding.

## Retrieval

Hybrid retrieval remains the existing lexical plus vector path using
reciprocal-rank fusion. The change does not add a second hybrid query or a
learned reranker.

Before packing lexical or hybrid candidates, retrieval removes duplicate spans
only when they share the same document version, page, and structural section.
Punctuation/case-normalized copies and exact contained spans of at least 24
terms are considered duplicates. The highest-ranked item remains. The rule
does not collapse different documents, versions, pages, or sections, and it
requires the overlapping text itself to match exactly after normalization, so
negation or conflicting values remain available. The number removed is
reported as clipping.duplicateChunksRemoved.

RetrievalEvidence.heading carries the stored location label alongside the
existing page number, chunk ID, document version, and source checksum. Packed
lexical and graph context also includes the heading/location label.

expandAdjacentKnowledgeEvidence is an additive, opt-in helper exported from
@promptlab/db. It returns neighboring chunks separately so the caller can
keep primary retrieval results ranked first. It rechecks explicitly selected
active source versions, campus permission, and an optional frozen source
manifest. Expansion stays inside each seed's current source version and
preserves page/heading/checksum provenance. Defaults are one neighbor per seed
and a 48,000-byte total chunk-content budget; hard caps are two neighbors per
seed, 20 combined evidence items, and 64,000 UTF-8 bytes. The byte budget sums
unique chunkContent; callers still include tool serialization and attribution
in their own output budget. The helper adds no chunks if the primary evidence
already exceeds either combined limit. Stale manifests and local_only
selection fail closed.

For a staged search that returns up to 10 primary results, a general caller can
request expansion with maxTotalEvidence: 20 and a byte budget that fits its
final tool response. Workspace uses a narrower opt-in `get_source` neighbor
request: at most one adjacent chunk, two combined evidence items, and 12 KiB of
chunk text. It returns the adjacent chunk's bounded preview and provenance to
the planner and retains its full content in the target evidence pack. Neighbor
expansion is limited to the first page and rechecks the current source manifest.
See [Workspace tool limits](./RAG_TOOL_LIMITS.md) and the implementation in
[`main.ts`](../../apps/worker/src/main.ts).

## Version and runtime boundary

The active chunk layout is recorded as structure-aware-utf8-v2 in source
version metadata. The embedding worker derives each profile's chunking version
from that metadata, and it fails closed if one source version contains mixed
chunking metadata. Query embedding is generated once; the worker checks which
currently supported chunking profiles are ready for the selected source
versions, then searches with those compatible profiles so legacy v1 and
structure-aware v2 sources can coexist. The database currently supports these
two semantic chunking versions. No embeddings are generated or real sources
changed by this implementation.

## Focused synthetic coverage

The tests cover Indonesian facts and negation, bounded UTF-8 sizes, table
headers and oversized rows, fenced code splits, retrieval ordering, duplicate
removal while retaining conflicts and distinct provenance, adjacent evidence
bounds, a changed frozen source version, and local_only rejection. They use
synthetic inputs and do not connect to or mutate a database.
