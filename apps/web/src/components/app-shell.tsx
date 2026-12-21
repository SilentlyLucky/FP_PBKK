"use client";

import {
  Activity,
  BookOpenText,
  ChevronDown,
  Folder,
  FlaskConical,
  Menu as MenuIcon,
  MessageSquareText,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings2,
  X,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";

import { ResizeHandle } from "@/components/resize-handle";
import { Button } from "@/components/ui/button";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu";
import {
  ProjectScopeProvider,
  useProjectScope,
} from "@/components/project-scope";
import { SidebarContext } from "@/components/sidebar-slot";
import { SidebarHistory } from "@/components/sidebar-history";
import { ThemeToggle } from "@/components/theme/theme-toggle";
import { useResizableWidth } from "@/components/use-resizable-width";

const navigation = [
  { href: "/workspace", label: "Workspace", icon: MessageSquareText },
  { href: "/sources", label: "Sumber", icon: BookOpenText },
  { href: "/experiments", label: "Pengujian", icon: FlaskConical },
  { href: "/monitoring", label: "Monitoring", icon: Activity },
] as const;

const SIDEBAR_STORAGE_KEY = "promptlab.sidebar";
const SIDEBAR_WIDTH_STORAGE_KEY = "promptlab.sidebar-width";

export function PromptLabMark() {
  return (
    <svg
      className="brand-mark"
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
    >
      <path d="M12 5.5 6 17M12 5.5 18 17M7.5 18h9" />
      <circle cx="12" cy="5" r="2.6" fill="currentColor" stroke="none" />
      <circle cx="5.5" cy="18" r="2.6" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="18" r="2.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

function ProjectControls() {
  const {
    projects,
    activeProject,
    activeProjectId,
    selectProject,
    createProject,
    loading,
    error,
  } = useProjectScope();
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function submitProject(formData: FormData) {
    setBusy(true);
    setMessage(null);
    try {
      await createProject(
        String(formData.get("name") ?? ""),
        String(formData.get("objective") ?? ""),
      );
      setCreating(false);
    } catch (cause) {
      setMessage(
        cause instanceof Error ? cause.message : "Proyek tidak dapat dibuat.",
      );
    } finally {
      setBusy(false);
    }
  }

  const projectLabel =
    activeProject?.name ??
    (loading
      ? "Memuat proyek…"
      : error
        ? "Proyek tidak tersedia"
        : "Belum ada proyek");
  return (
    <div className="project-controls">
      <Menu>
        <MenuTrigger
          id="active-project"
          data-active-project-id={activeProjectId ?? ""}
          className="project-switcher"
          aria-label={`Proyek: ${projectLabel}`}
          title={`Proyek: ${projectLabel}`}
          disabled={loading || projects.length === 0}
        >
          <Folder size={18} aria-hidden="true" />
          <span className="project-meta">
            <span>{projectLabel}</span>
          </span>
          <ChevronDown
            className="project-chevron"
            aria-hidden="true"
            size={15}
          />
        </MenuTrigger>
        <MenuContent side="top" align="start" className="project-menu">
          <MenuRadioGroup
            value={activeProjectId ?? ""}
            onValueChange={selectProject}
          >
            {projects.map((project) => (
              <MenuRadioItem
                key={project.id}
                value={project.id}
                data-project-id={project.id}
              >
                {project.name}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
          <MenuSeparator />
          <MenuItem onSelect={() => setCreating(true)}>
            <Plus aria-hidden="true" size={16} />
            Buat proyek
          </MenuItem>
        </MenuContent>
      </Menu>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="project-create-button"
        aria-label="Buat proyek"
        title="Buat proyek"
        aria-expanded={creating}
        disabled={busy}
        onClick={() => setCreating((value) => !value)}
      >
        <Plus aria-hidden="true" size={16} />
      </Button>
      {creating ? (
        <form
          className="project-create-popover"
          action={(formData) => void submitProject(formData)}
        >
          <label className="field">
            <span>Nama proyek</span>
            <input
              className="input"
              name="name"
              maxLength={120}
              required
              autoFocus
            />
          </label>
          <label className="field">
            <span>
              Tujuan <span className="helper">(opsional)</span>
            </span>
            <input className="input" name="objective" maxLength={2000} />
          </label>
          {message ? (
            <p className="error-message" role="alert">
              {message}
            </p>
          ) : null}
          <div className="form-row">
            <Button type="submit" disabled={busy}>
              {busy ? "Membuat…" : "Buat proyek"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => setCreating(false)}
            >
              Batal
            </Button>
          </div>
        </form>
      ) : null}
      {activeProject ? (
        <span className="sr-only" aria-live="polite">
          Proyek aktif: {activeProject.name}
        </span>
      ) : null}
    </div>
  );
}

function ProjectLoadStatus() {
  const { error, loading, refresh } = useProjectScope();
  if (!error) return null;

  return (
    <div className="project-load-error" role="status" aria-live="polite">
      <p>Daftar proyek tidak tersedia. {error}</p>
      <Button
        type="button"
        size="sm"
        variant="secondary"
        disabled={loading}
        onClick={() => void refresh()}
      >
        {loading ? "Memuat…" : "Coba lagi"}
      </Button>
    </div>
  );
}

function ShellContent({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { activeProject } = useProjectScope();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [newSlot, setNewSlot] = useState<HTMLElement | null>(null);
  const mobileMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const isWorkspace = pathname === "/workspace";
  const sidebarResize = useResizableWidth({
    storageKey: SIDEBAR_WIDTH_STORAGE_KEY,
    defaultWidth: 268,
    min: 200,
    max: 420,
    edge: "right",
  });
  const settingsActive =
    pathname === "/settings" || pathname.startsWith("/settings/");
  const activeNavigation = navigation.find(
    ({ href }) => pathname === href || pathname.startsWith(`${href}/`),
  );
  const pageTitle =
    activeNavigation?.label ??
    (pathname.startsWith("/runs")
      ? "Monitoring"
      : settingsActive
        ? "Pengaturan"
        : "PromptLab");

  useEffect(() => {
    try {
      // Status ciut hanya diketahui di browser; dibaca setelah hidrasi.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setCollapsed(window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1");
    } catch {
      // Penyimpanan diblokir: sidebar tetap terbentang.
    }
  }, []);

  useEffect(() => {
    if (!mobileMenuOpen) return;

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      setMobileMenuOpen(false);
      mobileMenuTriggerRef.current?.focus();
    }

    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [mobileMenuOpen]);

  const toggleCollapsed = useCallback(() => {
    setCollapsed((value) => {
      const next = !value;
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // Penyimpanan diblokir: preferensi hanya berlaku untuk sesi ini.
      }
      return next;
    });
  }, []);

  const sidebarContext = useMemo(
    () => ({
      slot,
      newSlot,
      mobileOpen: mobileMenuOpen,
      setMobileOpen: setMobileMenuOpen,
    }),
    [slot, newSlot, mobileMenuOpen],
  );

  return (
    <SidebarContext.Provider value={sidebarContext}>
      <a className="skip-link" href="#main-content">
        Lewati ke konten
      </a>
      <div
        className={`shell${isWorkspace ? " workspace-shell" : ""}${collapsed ? " sidebar-collapsed" : ""}`}
        style={
          {
            "--sidebar-width": `${sidebarResize.width}px`,
          } as CSSProperties
        }
      >
        <div className="mobile-bar">
          <Link
            href="/workspace"
            className="brand"
            aria-label="PromptLab Workspace"
            onClick={() => setMobileMenuOpen(false)}
          >
            <PromptLabMark />
            <span className="brand-name">PromptLab</span>
          </Link>
          <Link
            href="/settings"
            className="mobile-settings"
            aria-label="Pengaturan"
            aria-current={settingsActive ? "page" : undefined}
            onClick={() => setMobileMenuOpen(false)}
          >
            <Settings2 aria-hidden="true" size={18} />
          </Link>
          <Button
            ref={mobileMenuTriggerRef}
            type="button"
            className="mobile-menu-toggle"
            variant="ghost"
            size="icon"
            aria-label={mobileMenuOpen ? "Tutup navigasi" : "Buka navigasi"}
            aria-controls="primary-navigation"
            aria-expanded={mobileMenuOpen}
            onClick={() => setMobileMenuOpen((open) => !open)}
          >
            {mobileMenuOpen ? (
              <X aria-hidden="true" size={18} />
            ) : (
              <MenuIcon aria-hidden="true" size={18} />
            )}
          </Button>
        </div>
        {mobileMenuOpen ? (
          <div
            className="sidebar-scrim"
            aria-hidden="true"
            onClick={() => setMobileMenuOpen(false)}
          />
        ) : null}
        <div
          id="app-sidebar"
          className={`sidebar${mobileMenuOpen ? " sidebar-open" : ""}${process.env.NODE_ENV === "development" ? " sidebar-dev" : ""}`}
        >
          <div className="sidebar-header">
            <Link
              href="/workspace"
              className="brand"
              aria-label="PromptLab Workspace"
              title="Eksperimen prompt berbasis bukti"
              onClick={() => setMobileMenuOpen(false)}
            >
              <PromptLabMark />
              <span className="brand-name">PromptLab</span>
            </Link>
            <Button
              type="button"
              className="sidebar-collapse"
              variant="ghost"
              size="icon"
              aria-label={collapsed ? "Bentangkan sidebar" : "Ciutkan sidebar"}
              aria-pressed={collapsed}
              onClick={toggleCollapsed}
            >
              {collapsed ? (
                <PanelLeftOpen aria-hidden="true" size={17} />
              ) : (
                <PanelLeftClose aria-hidden="true" size={17} />
              )}
            </Button>
          </div>
          <div ref={setNewSlot} className="sidebar-new-slot">
            {!isWorkspace ? (
              <Link
                className="sidebar-new"
                href="/workspace"
                onClick={() => setMobileMenuOpen(false)}
              >
                <Plus aria-hidden="true" size={17} />
                <span className="nav-label">Percakapan baru</span>
              </Link>
            ) : null}
          </div>
          <nav
            id="primary-navigation"
            className="nav-list"
            aria-label="Navigasi utama"
          >
            {navigation.map(({ href, label, icon: Icon }) => {
              const active =
                pathname === href ||
                pathname.startsWith(`${href}/`) ||
                (href === "/monitoring" && pathname.startsWith("/runs"));
              return (
                <Link
                  key={href}
                  className="nav-link"
                  href={href}
                  prefetch={href === "/experiments" ? false : null}
                  aria-label={label}
                  title={label}
                  aria-current={active ? "page" : undefined}
                  onClick={() => setMobileMenuOpen(false)}
                >
                  <Icon aria-hidden="true" size={17} strokeWidth={1.8} />
                  <span className="nav-label">{label}</span>
                </Link>
              );
            })}
          </nav>
          <div ref={setSlot} className="sidebar-slot">
            {!isWorkspace ? <SidebarHistory /> : null}
          </div>
          <div className="sidebar-footer">
            <ProjectControls />
            <ThemeToggle />
          </div>
          {!collapsed ? (
            <ResizeHandle
              label="Ubah lebar sidebar"
              controls="app-sidebar"
              className="sidebar-resize"
              {...sidebarResize.handleProps}
            />
          ) : null}
        </div>
        <div className="main-column">
          {!isWorkspace ? (
            <div className="topbar">
              <strong>{pageTitle}</strong>
              <span className="breadcrumb">
                {activeProject?.name ?? "PromptLab"}
              </span>
              <Link
                href="/settings"
                className="topbar-settings"
                aria-current={settingsActive ? "page" : undefined}
              >
                <Settings2 aria-hidden="true" size={18} />
                <span>Pengaturan</span>
              </Link>
            </div>
          ) : null}
          <main
            id="main-content"
            tabIndex={-1}
            className={`shell-main${isWorkspace ? " workspace-main" : ""}`}
          >
            <ProjectLoadStatus />
            {children}
          </main>
        </div>
      </div>
    </SidebarContext.Provider>
  );
}

export function AppShell({ children }: { children: React.ReactNode }) {
  return (
    <ProjectScopeProvider>
      <ShellContent>{children}</ShellContent>
    </ProjectScopeProvider>
  );
}
