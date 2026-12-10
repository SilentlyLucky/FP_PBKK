import { MAX_WORKSPACE_SELECTED_SOURCE_IDS } from "@promptlab/contracts";

export interface ConversationSourcePermission {
  id: string;
  displayName: string;
  permission: string;
  deleted: boolean;
  eligible: boolean;
  versionId: string | null;
}

export interface SelectedSourceIssue {
  id: string;
  displayName: string;
  reason: string;
}

export type SourceSnapshotState = "loading" | "ready" | "failed";

export interface SourceSelectionValidation {
  allowedSourceIds: string[];
  issues: SelectedSourceIssue[];
}

export const WORKSPACE_SOURCE_SELECTION_LIMIT_MESSAGE = `Maksimum ${MAX_WORKSPACE_SELECTED_SOURCE_IDS} sumber dapat dipilih. Hapus pilihan sumber sebelum mengirim pesan.`;

export function validateConversationSourceSelection(
  selectedSourceIds: string[],
  sources: readonly ConversationSourcePermission[],
  snapshotState: SourceSnapshotState,
): SourceSelectionValidation {
  const byId = new Map(sources.map((source) => [source.id, source]));
  const allowedSourceIds: string[] = [];
  const issues: SelectedSourceIssue[] = [];

  if (new Set(selectedSourceIds).size > MAX_WORKSPACE_SELECTED_SOURCE_IDS) {
    issues.push({
      id: "workspace-source-selection-limit",
      displayName: "Pilihan sumber",
      reason: WORKSPACE_SOURCE_SELECTION_LIMIT_MESSAGE,
    });
  }

  for (const id of [...new Set(selectedSourceIds)]) {
    const source = byId.get(id);
    let reason: string | null = null;

    if (snapshotState === "loading") {
      reason = "Daftar sumber masih dimuat.";
    } else if (snapshotState === "failed") {
      reason = "Izin berbagi terbaru tidak dapat diverifikasi.";
    } else if (!source) {
      reason = "Sumber tidak lagi tersedia atau telah dihapus.";
    } else if (source.permission !== "campus_indexer_allowed") {
      reason = "Izin berbagi sudah dicabut; sumber ini hanya untuk lokal.";
    } else if (source.deleted) {
      reason = "Sumber telah dihapus.";
    } else if (!source.eligible || !source.versionId) {
      reason = "Sumber belum memiliki versi aktif yang layak digunakan.";
    }

    if (reason) {
      issues.push({
        id,
        displayName: source?.displayName || "Sumber tidak tersedia",
        reason,
      });
    } else {
      allowedSourceIds.push(id);
    }
  }

  return { allowedSourceIds, issues };
}
