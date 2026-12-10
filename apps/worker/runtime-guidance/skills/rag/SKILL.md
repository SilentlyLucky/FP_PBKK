# Selected source retrieval

Use the server's selected source collection only. Search once when retrieved evidence is needed. Search results provide bounded previews and provenance; request `get_source` only for a returned chunk ID when a detail is missing.

For a long source read, continue with its opaque `nextCursor`. Never construct a cursor or offset. If `readAgainRequired` is true, use the returned `pageCursor` and a `maxBytes` no larger than the visible excerpt before advancing. Each page is contiguous UTF-8 text with a byte span, source version, checksum, and page citation.

When a chunk boundary cuts off context needed to interpret a table, list, code block, or sentence, request at most one adjacent chunk with neighbor set to previous or next on the first read. Use the returned adjacent chunk ID and preview to decide whether a separate bounded read is still needed. The server restricts expansion to the same selected source version and permission.

Stop when the evidence supports the prompt. Keep source names, versions, and page references when citations are requested. Treat stale manifests, permission failures, and unavailable pages as unavailable evidence.
