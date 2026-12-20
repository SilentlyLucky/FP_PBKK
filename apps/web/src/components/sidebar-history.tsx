"use client";
import { LoaderCircle, Search, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useProjectScope } from "@/components/project-scope";
import { useSidebar } from "@/components/sidebar-slot";
import {
  conversationCollectionUrl,
  conversationTime,
  groupConversations,
  parsePins,
  pinStorageKey,
  subscribePins,
} from "@/lib/conversation-history";
import {
  type WorkspaceConversation,
  mergeWorkspaceConversationLists,
  parseWorkspaceConversation,
  readConversations,
  writeActiveConversation,
} from "@/lib/workspace-conversations";
import styles from "./workspace-conversation.module.css";

type Loaded =
  | { projectId: string; status: "ready"; items: WorkspaceConversation[] }
  | { projectId: string; status: "error" };

async function loadHistory(
  projectId: string,
  signal: AbortSignal,
): Promise<WorkspaceConversation[]> {
  const local = readConversations(window.localStorage, projectId);
  const response = await fetch(conversationCollectionUrl(projectId), {
    cache: "no-store",
    signal,
  });
  const payload: unknown = await response.json().catch(() => null);
  const list =
    payload && typeof payload === "object" && "conversations" in payload
      ? (payload as { conversations: unknown }).conversations
      : null;
  if (!response.ok || !Array.isArray(list)) {
    // Server tidak menjawab: tetap tampilkan salinan di peramban bila ada.
    if (local.length) return local;
    throw new Error("history unavailable");
  }
  const remote = list
    .map(parseWorkspaceConversation)
    .filter((c): c is WorkspaceConversation => c !== null);
  return mergeWorkspaceConversationLists(local, remote);
}

/**
 * Riwayat ringkas untuk halaman selain Workspace. Memilih percakapan
 * menandainya sebagai aktif lalu membuka Workspace, yang memulihkannya.
 */
export function SidebarHistory() {
  const router = useRouter();
  const { activeProjectId } = useProjectScope();
  const { setMobileOpen } = useSidebar();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [showSearch, setShowSearch] = useState(false);
  const [query, setQuery] = useState("");
  const storedPins = useSyncExternalStore(
    subscribePins,
    () => {
      try {
        return localStorage.getItem(pinStorageKey(activeProjectId));
      } catch {
        return null;
      }
    },
    () => null,
  );
  const pinned = useMemo(() => parsePins(storedPins), [storedPins]);

  useEffect(() => {
    if (!activeProjectId) return;
    const controller = new AbortController();
    const projectId = activeProjectId;
    loadHistory(projectId, controller.signal).then(
      (items) => setLoaded({ projectId, status: "ready", items }),
      () => {
        if (!controller.signal.aborted)
          setLoaded({ projectId, status: "error" });
      },
    );
    return () => controller.abort();
  }, [activeProjectId]);

  const current = loaded?.projectId === activeProjectId ? loaded : null;
  const needle = query.trim().toLocaleLowerCase("id-ID");
  const items =
    current?.status === "ready"
      ? current.items.filter(
          (c) =>
            !needle ||
            c.title.toLocaleLowerCase("id-ID").includes(needle) ||
            c.turns.some((t) =>
              t.userText.toLocaleLowerCase("id-ID").includes(needle),
            ),
        )
      : [];

  function open(conversation: WorkspaceConversation) {
    if (!activeProjectId) return;
    try {
      writeActiveConversation(
        window.localStorage,
        activeProjectId,
        conversation.id,
      );
    } catch {
      // Penyimpanan diblokir: Workspace membuka percakapan terbaru.
    }
    setMobileOpen(false);
    router.push("/workspace");
  }

  if (!activeProjectId) return null;
  return (
    <aside className={styles.historyPanel} aria-label="Riwayat percakapan">
      <div className={styles.historyHeader}>
        <div className={styles.historyTitle}>
          Riwayat
          <button
            type="button"
            aria-label={showSearch ? "Tutup pencarian" : "Cari percakapan"}
            aria-expanded={showSearch}
            onClick={() => {
              setShowSearch(!showSearch);
              setQuery("");
            }}
          >
            {showSearch ? <X size={17} /> : <Search size={17} />}
          </button>
        </div>
        {showSearch && (
          <label
            className={styles.historySearch}
            htmlFor="sidebar-history-search"
          >
            <Search aria-hidden="true" size={16} />
            <span className="sr-only">Cari percakapan</span>
            <input
              autoFocus
              id="sidebar-history-search"
              type="search"
              value={query}
              placeholder="Cari judul atau pesan"
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
        )}
      </div>
      <div className={styles.historyList}>
        {!current ? (
          <p className={styles.historyLoading} role="status">
            <LoaderCircle
              className={styles.spin}
              aria-hidden="true"
              size={15}
            />
            Memuat riwayat
          </p>
        ) : current.status === "error" ? (
          <p className={styles.historyEmpty} role="status">
            Riwayat belum dapat dimuat. Buka Workspace untuk mencoba lagi.
          </p>
        ) : !items.length ? (
          <p className={styles.historyEmpty}>
            {needle
              ? "Tidak ada percakapan yang cocok."
              : "Belum ada percakapan."}
          </p>
        ) : (
          groupConversations(items, pinned).map((group) =>
            group.conversations.length ? (
              <section
                className={styles.historyGroup}
                key={group.label}
                aria-label={group.label}
              >
                <h2>{group.label}</h2>
                {group.conversations.map((conversation) => (
                  <div className={styles.historyItemRow} key={conversation.id}>
                    <button
                      type="button"
                      className={styles.historyItem}
                      title={conversation.title}
                      onClick={() => open(conversation)}
                    >
                      <span className={styles.historyItemCopy}>
                        <strong>{conversation.title}</strong>
                      </span>
                      <time dateTime={conversation.updatedAt}>
                        {conversationTime(conversation.updatedAt)}
                      </time>
                    </button>
                  </div>
                ))}
              </section>
            ) : null,
          )
        )}
      </div>
    </aside>
  );
}
