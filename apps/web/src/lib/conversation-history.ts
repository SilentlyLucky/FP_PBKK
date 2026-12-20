// Logika daftar riwayat percakapan yang dipakai bersama oleh Workspace dan
// riwayat ringkas di sidebar halaman lain.

export const HISTORY_GROUPS = [
  "Disematkan",
  "Hari ini",
  "Kemarin",
  "7 hari terakhir",
  "Sebelumnya",
] as const;

export type HistoryGroup = (typeof HISTORY_GROUPS)[number];

export function conversationCollectionUrl(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/workspace/conversations`;
}

export function conversationDateGroup(
  value: string,
  now = new Date(),
): Exclude<HistoryGroup, "Disematkan"> {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Sebelumnya";

  const dayStart = (candidate: Date) =>
    new Date(
      candidate.getFullYear(),
      candidate.getMonth(),
      candidate.getDate(),
    ).getTime();
  const elapsedDays = Math.floor((dayStart(now) - dayStart(date)) / 86_400_000);
  if (elapsedDays <= 0) return "Hari ini";
  if (elapsedDays === 1) return "Kemarin";
  if (elapsedDays < 7) return "7 hari terakhir";
  return "Sebelumnya";
}

export function conversationTime(value: string, now = new Date()): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  return new Intl.DateTimeFormat(
    "id-ID",
    sameDay
      ? { hour: "2-digit", minute: "2-digit" }
      : { day: "numeric", month: "short" },
  ).format(date);
}

/** Kelompokkan percakapan; yang disematkan selalu di grup pertama. */
export function groupConversations<T extends { id: string; updatedAt: string }>(
  conversations: readonly T[],
  pinned: ReadonlySet<string>,
  now = new Date(),
): { label: HistoryGroup; conversations: T[] }[] {
  return HISTORY_GROUPS.map((label) => ({
    label,
    conversations: conversations.filter(
      (conversation) =>
        (pinned.has(conversation.id)
          ? "Disematkan"
          : conversationDateGroup(conversation.updatedAt, now)) === label,
    ),
  }));
}

export const PINS_EVENT = "promptlab:pins";

export function pinStorageKey(projectId: string | null): string {
  return "promptlab.pinned." + projectId;
}

export function parsePins(stored: string | null): Set<string> {
  try {
    const ids: unknown = JSON.parse(stored ?? "[]");
    return new Set(
      Array.isArray(ids)
        ? ids.filter((id): id is string => typeof id === "string")
        : [],
    );
  } catch {
    return new Set<string>();
  }
}

export function subscribePins(refresh: () => void) {
  window.addEventListener("storage", refresh);
  window.addEventListener(PINS_EVENT, refresh);
  return () => {
    window.removeEventListener("storage", refresh);
    window.removeEventListener(PINS_EVENT, refresh);
  };
}
