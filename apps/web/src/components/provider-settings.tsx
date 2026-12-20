"use client";

import { CheckCircle2, CircleHelp, Shield } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { AnswerMode } from "./answer-mode";
import Link from "next/link";
import { ThemeToggle } from "./theme/theme-toggle";
import { useProjectScope } from "@/components/project-scope";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { notifyProviderStatusRefresh } from "@/lib/provider-status-refresh";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  canVerifyCodex,
  codexLoginPollFailure,
  isSelectedCodexModelVerified,
  type ProjectPrerequisite,
} from "@/lib/provider-settings-guards";
import type { ProviderConnectionState } from "@promptlab/contracts";
import {
  findMainTarget,
  mainTargetLabel,
  mainTargetProviderOf,
  saveMainTarget,
  targetVerificationRequest,
  type MainTargetProvider,
} from "@/lib/main-target";
import pick from "./optimizer-model-picker.module.css";

const labels: Record<string, string> = {
  streamText: "Teks bertahap",
  reportedUsage: "Pemakaian model",
  cacheReadReporting: "Baca tembolok",
  cacheWriteReporting: "Tulis tembolok",
  cancellation: "Pembatalan lokal",
  remoteCancellation: "Pembatalan jarak jauh",
  structuredOutput: "Jawaban terstruktur",
  toolCalls: "Pemanggilan alat",
  quotaReporting: "Laporan kuota",
};

const CODEX_LOGIN_POLL_INTERVAL_MS = 2_000;
const CODEX_LOGIN_MAX_POLL_FAILURES = 3;
const PROVIDER_STATUS_TIMEOUT_MS = 10_000;

function capabilityLabel(status: string): string {
  if (status === "supported") return "Teramati";
  if (status === "unsupported") return "Tidak didukung";
  if (status === "policy_restricted") return "Dibatasi kebijakan";
  if (status === "not_observed") return "Tidak teramati";
  if (status === "not_exposed") return "Tidak diekspos";
  if (status === "failed") return "Pemeriksaan gagal";
  if (status === "blocked") return "Terblokir";
  return "Belum diketahui";
}

function statusLabel(status: ProviderConnectionState["status"]): string {
  switch (status) {
    case "verified":
      return "Terverifikasi";
    case "configured_unverified":
      return "Belum terverifikasi";
    case "unavailable":
      return "Tidak tersedia";
    case "blocked":
      return "Diblokir";
    default:
      return "Belum diketahui";
  }
}

function roleLabel(role: ProviderConnectionState["role"]): string {
  switch (role) {
    case "optimizer":
      return "Optimasi";
    case "target":
      return "Model target";
    case "evaluator":
      return "Evaluator";
    case "auxiliary":
      return "Layanan pendukung";
  }
}

interface ProviderApiResult {
  providers?: ProviderConnectionState[];
  codexModels?: Array<{ id: string; displayName: string }>;
  vllmModels?: Array<{ id: string; displayName: string }>;
  claudeModels?: Array<{ id: string; displayName: string }>;
  mainTargetProvider?: string;
  projectPrerequisite?: ProjectPrerequisite;
  message?: string;
  outcome?: string;
  login?: {
    loginId: string;
    verificationUrl: string;
    userCode: string;
    status: "pending" | "succeeded" | "failed" | "expired";
  };
  claudeAccount?: ClaudeAccount;
  claudeLogin?: { loginId: string; authorizeUrl: string; expiresAt: string };
}

interface ClaudeAccount {
  loginAvailable: boolean;
  source: "login" | "token" | null;
  email: string | null;
  subscriptionType: string | null;
}

function claudePlanLabel(subscriptionType: string | null): string | null {
  if (!subscriptionType) return null;
  const known: Record<string, string> = {
    pro: "Pro",
    max: "Max",
    team: "Team",
    enterprise: "Enterprise",
  };
  return known[subscriptionType] ?? subscriptionType;
}

function CapabilitySummary({
  capabilities,
}: {
  capabilities: Record<
    string,
    { status: string; reason?: string | null | undefined }
  >;
}) {
  const entries = Object.entries(capabilities);
  const observed = entries.filter(
    ([, evidence]) => evidence.status !== "unknown",
  );
  return (
    <details className="capability-details">
      <summary>
        {observed.length}/{entries.length} kemampuan tercatat
      </summary>
      <ul className="capability-chips">
        {entries.map(([name, evidence]) => (
          <li
            key={name}
            className="capability-chip"
            data-status={evidence.status}
            title={evidence.reason ?? undefined}
          >
            {evidence.status === "policy_restricted" ||
            evidence.status === "not_exposed" ? (
              <Shield size={14} aria-hidden="true" />
            ) : evidence.status === "supported" ? (
              <CheckCircle2 size={14} aria-hidden="true" />
            ) : (
              <CircleHelp size={14} aria-hidden="true" />
            )}
            <span>{labels[name] ?? name}</span>
            {evidence.status !== "unknown" ? (
              <Badge
                variant={
                  evidence.status === "supported"
                    ? "success"
                    : evidence.status === "policy_restricted" ||
                        evidence.status === "not_exposed"
                      ? "warning"
                      : evidence.status === "unsupported" ||
                          evidence.status === "failed"
                        ? "danger"
                        : "muted"
                }
              >
                {capabilityLabel(
                  evidence.status as Parameters<typeof capabilityLabel>[0],
                )}
              </Badge>
            ) : null}
            {evidence.status !== "unknown" && evidence.reason ? (
              <span className="capability-reason">{evidence.reason}</span>
            ) : null}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function ProviderSettings() {
  const { activeProjectId } = useProjectScope();
  const [providers, setProviders] = useState<ProviderConnectionState[]>([]);
  const [mainTarget, setMainTarget] =
    useState<MainTargetProvider>("codex_app_server");
  const [savingMain, setSavingMain] = useState(false);
  const [vllmModels, setVllmModels] = useState<
    Array<{ id: string; displayName: string }>
  >([]);
  const [claudeModels, setClaudeModels] = useState<
    Array<{ id: string; displayName: string }>
  >([]);
  const [projectPrerequisite, setProjectPrerequisite] =
    useState<NonNullable<ProviderApiResult["projectPrerequisite"]>>("unknown");
  const [error, setError] = useState<string | null>(null);
  const [retryingProviders, setRetryingProviders] = useState(false);
  const [codexModels, setCodexModels] = useState<
    Array<{ id: string; displayName: string }>
  >([]);
  const [selectedCodexModel, setSelectedCodexModel] = useState("");
  const [codexLogin, setCodexLogin] =
    useState<ProviderApiResult["login"]>(undefined);
  const [codexAction, setCodexAction] = useState<"login" | "verify" | null>(
    null,
  );
  const [codexMessage, setCodexMessage] = useState<string | null>(null);
  const [codexMessageFailed, setCodexMessageFailed] = useState(false);
  const [claudeAccount, setClaudeAccount] = useState<ClaudeAccount | null>(
    null,
  );
  const [claudeLogin, setClaudeLogin] =
    useState<ProviderApiResult["claudeLogin"]>(undefined);
  const [claudeCode, setClaudeCode] = useState("");
  const [claudeAction, setClaudeAction] = useState<
    "login" | "submit" | "logout" | null
  >(null);
  const [claudeMessage, setClaudeMessage] = useState<string | null>(null);
  const [claudeMessageFailed, setClaudeMessageFailed] = useState(false);

  const applyProviderResult = useCallback((result: ProviderApiResult) => {
    if (result.providers) setProviders(result.providers);
    if (result.claudeAccount) setClaudeAccount(result.claudeAccount);
    if (result.projectPrerequisite)
      setProjectPrerequisite(result.projectPrerequisite);
    if (result.mainTargetProvider) setMainTarget(mainTargetProviderOf(result));
    if (result.vllmModels) setVllmModels(result.vllmModels);
    if (result.codexModels) setCodexModels(result.codexModels);
    if (result.claudeModels) setClaudeModels(result.claudeModels);
  }, []);

  const latestLoad = useRef(0);
  const loadProviders = useCallback(async () => {
    const requestId = ++latestLoad.current;
    const url = activeProjectId
      ? `/api/providers?projectId=${encodeURIComponent(activeProjectId)}`
      : "/api/providers";
    const response = await fetch(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(PROVIDER_STATUS_TIMEOUT_MS),
    });
    const result = (await response.json()) as ProviderApiResult;
    if (!response.ok) throw new Error("Status provider tidak tersedia.");
    // A slower answer for an older project must not overwrite a newer one.
    if (requestId !== latestLoad.current) return;
    applyProviderResult(result);
  }, [applyProviderResult, activeProjectId]);

  async function retryProviderLoad() {
    setRetryingProviders(true);
    setError(null);
    try {
      await loadProviders();
    } catch {
      setError("Status provider tidak tersedia.");
    } finally {
      setRetryingProviders(false);
    }
  }

  const mainName = mainTargetLabel(mainTarget);
  const mainTargetState = findMainTarget(providers, mainTarget);
  const mainModels =
    mainTarget === "vllm_local"
      ? vllmModels
      : mainTarget === "claude_cli"
        ? claudeModels
        : codexModels;
  const selectedMainModel = mainModels.some(
    (model) => model.id === selectedCodexModel,
  )
    ? selectedCodexModel
    : mainModels.some((model) => model.id === mainTargetState?.requestedModel)
      ? (mainTargetState?.requestedModel ?? "")
      : (mainModels[0]?.id ?? "");
  const selectedCodexModelVerified = isSelectedCodexModelVerified(
    mainTargetState,
    selectedMainModel,
    mainTarget,
  );
  const codexVerificationAvailable =
    !selectedCodexModelVerified &&
    canVerifyCodex({
      projectPrerequisite,
      loginPending:
        mainTarget === "codex_app_server" && codexLogin?.status === "pending",
      selectedModelId: selectedMainModel,
      availableModelIds: mainModels.map((model) => model.id),
      providerAvailable: Boolean(
        mainTargetState && mainTargetState.status !== "unavailable",
      ),
    });
  const otherProviders = providers.filter(
    (provider) =>
      provider.role !== "target" && provider.provider !== "claude_cli",
  );
  const codexAccountReady = codexModels.length > 0;
  const claudeAccountReady = Boolean(claudeAccount?.source);

  async function selectMainTarget(next: MainTargetProvider) {
    if (!activeProjectId || next === mainTarget) return;
    const previous = mainTarget;
    setMainTarget(next);
    setSelectedCodexModel("");
    setCodexMessage(null);
    setSavingMain(true);
    try {
      await saveMainTarget(activeProjectId, next);
      setCodexMessage(
        `${mainTargetLabel(next)} dipilih sebagai model utama proyek ini.`,
      );
      setCodexMessageFailed(false);
    } catch (cause) {
      setMainTarget(previous);
      setCodexMessage(
        cause instanceof Error
          ? cause.message
          : "Pilihan model utama gagal disimpan.",
      );
      setCodexMessageFailed(true);
    } finally {
      setSavingMain(false);
      notifyProviderStatusRefresh();
    }
  }

  useEffect(() => {
    let active = true;
    loadProviders().catch(() => {
      if (active) setError("Status provider tidak tersedia.");
    });
    return () => {
      active = false;
    };
  }, [loadProviders]);

  const pendingLoginId =
    codexLogin?.status === "pending" ? codexLogin.loginId : null;
  useEffect(() => {
    if (!pendingLoginId) return;
    let active = true;
    let timer: number | undefined;
    let consecutiveFailures = 0;

    const finish = (
      status: "succeeded" | "failed" | "expired",
      message: string,
    ) => {
      if (!active) return;
      active = false;
      setCodexLogin((current) =>
        current?.loginId === pendingLoginId ? { ...current, status } : current,
      );
      setCodexMessage(message);
      setCodexMessageFailed(status !== "succeeded");
      if (status === "succeeded") {
        void loadProviders().catch(() =>
          setError("Status provider tidak tersedia."),
        );
      } else {
        // A failed or lost login must not leave models from an older session
        // enabling verification.
        setCodexModels([]);
        setSelectedCodexModel("");
      }
      notifyProviderStatusRefresh();
    };

    const retryOrFinish = () => {
      if (!active) return;
      consecutiveFailures += 1;
      if (consecutiveFailures >= CODEX_LOGIN_MAX_POLL_FAILURES) {
        finish(
          "failed",
          "Status login Codex tidak dapat diperiksa. Mulai login kembali untuk mencoba lagi.",
        );
        return;
      }
      timer = window.setTimeout(
        () => void poll(),
        CODEX_LOGIN_POLL_INTERVAL_MS,
      );
    };

    async function poll() {
      try {
        const response = await fetch("/api/providers", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "codex-login-status",
            loginId: pendingLoginId,
          }),
        });
        if (!active) return;
        const httpFailure = codexLoginPollFailure(response.status);
        if (httpFailure === "expired") {
          finish(
            "expired",
            "Sesi login Codex berakhir. Mulai login kembali untuk mencoba lagi.",
          );
          return;
        }
        if (httpFailure === "retry") {
          retryOrFinish();
          return;
        }
        if (httpFailure === "failed") {
          finish(
            "failed",
            "Status login Codex tidak dapat diperbarui. Mulai login kembali untuk mencoba lagi.",
          );
          return;
        }

        const result = (await response.json()) as ProviderApiResult;
        if (!active) return;
        const resultFailure = codexLoginPollFailure(
          response.status,
          result.outcome,
        );
        if (resultFailure === "expired") {
          finish(
            "expired",
            "Sesi login Codex berakhir. Mulai login kembali untuk mencoba lagi.",
          );
          return;
        }
        if (resultFailure === "retry") {
          retryOrFinish();
          return;
        }
        if (resultFailure === "failed") {
          finish(
            "failed",
            "Status login Codex tidak dapat diperbarui. Mulai login kembali untuk mencoba lagi.",
          );
          return;
        }
        if (!result.login || result.login.loginId !== pendingLoginId) {
          retryOrFinish();
          return;
        }

        switch (result.login.status) {
          case "pending":
            consecutiveFailures = 0;
            setCodexLogin(result.login);
            timer = window.setTimeout(
              () => void poll(),
              CODEX_LOGIN_POLL_INTERVAL_MS,
            );
            return;
          case "succeeded":
            finish(
              "succeeded",
              "Login Codex berhasil. Pilih model lalu verifikasi target.",
            );
            return;
          case "expired":
            finish(
              "expired",
              "Login Codex kedaluwarsa. Mulai login kembali untuk mencoba lagi.",
            );
            return;
          case "failed":
          default:
            finish(
              "failed",
              "Login Codex gagal. Mulai login kembali untuk mencoba lagi.",
            );
        }
      } catch {
        retryOrFinish();
      }
    }

    void poll();
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [pendingLoginId, loadProviders]);

  async function beginCodexLogin() {
    setCodexAction("login");
    setCodexMessage(null);
    setCodexMessageFailed(false);
    try {
      const response = await fetch("/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "codex-login-start" }),
      });
      const result = (await response.json()) as ProviderApiResult;
      if (!response.ok || !result.login)
        throw new Error(result.message ?? "Login Codex tidak dapat dimulai.");
      setCodexLogin(result.login);
      setCodexMessage(result.message ?? "Ikuti login resmi Codex.");
    } catch (cause) {
      setCodexMessage(
        cause instanceof Error
          ? cause.message
          : "Login Codex tidak dapat dimulai.",
      );
      setCodexMessageFailed(true);
    } finally {
      setCodexAction(null);
    }
  }

  async function claudeRequest(
    body: Record<string, string>,
  ): Promise<ProviderApiResult> {
    const response = await fetch("/api/providers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const result = (await response.json()) as ProviderApiResult;
    if (!response.ok) {
      throw Object.assign(
        new Error(result.message ?? "Permintaan login Claude Code gagal."),
        { outcome: result.outcome },
      );
    }
    return result;
  }

  async function beginClaudeLogin() {
    setClaudeAction("login");
    setClaudeMessage(null);
    setClaudeMessageFailed(false);
    setClaudeCode("");
    try {
      const result = await claudeRequest({ action: "claude-login-start" });
      if (!result.claudeLogin)
        throw new Error("Login Claude Code gagal dimulai.");
      setClaudeLogin(result.claudeLogin);
    } catch (cause) {
      setClaudeLogin(undefined);
      setClaudeMessage(
        cause instanceof Error
          ? cause.message
          : "Login Claude Code gagal dimulai.",
      );
      setClaudeMessageFailed(true);
    } finally {
      setClaudeAction(null);
    }
  }

  async function submitClaudeCode() {
    if (!claudeLogin || !claudeCode.trim()) return;
    setClaudeAction("submit");
    setClaudeMessage(null);
    setClaudeMessageFailed(false);
    try {
      const result = await claudeRequest({
        action: "claude-login-submit",
        loginId: claudeLogin.loginId,
        code: claudeCode.trim(),
      });
      if (result.claudeAccount) setClaudeAccount(result.claudeAccount);
      setClaudeLogin(undefined);
      setClaudeCode("");
      setClaudeMessage(result.message ?? "Login Claude Code berhasil.");
      setClaudeMessageFailed(result.outcome !== "login_succeeded");
      await loadProviders();
    } catch (cause) {
      // The server closes the login unless only the code format was wrong.
      if ((cause as { outcome?: string }).outcome !== "login_code_invalid") {
        setClaudeLogin(undefined);
        setClaudeCode("");
      }
      setClaudeMessage(
        cause instanceof Error ? cause.message : "Login Claude Code gagal.",
      );
      setClaudeMessageFailed(true);
    } finally {
      setClaudeAction(null);
      notifyProviderStatusRefresh();
    }
  }

  async function logoutClaude() {
    setClaudeAction("logout");
    setClaudeMessage(null);
    setClaudeMessageFailed(false);
    try {
      const result = await claudeRequest({ action: "claude-logout" });
      if (result.claudeAccount) setClaudeAccount(result.claudeAccount);
      setClaudeMessage(result.message ?? null);
      await loadProviders();
    } catch (cause) {
      setClaudeMessage(
        cause instanceof Error ? cause.message : "Logout Claude Code gagal.",
      );
      setClaudeMessageFailed(true);
    } finally {
      setClaudeAction(null);
      notifyProviderStatusRefresh();
    }
  }

  async function verifyCodexTarget() {
    if (selectedCodexModelVerified) {
      setCodexMessage(
        "Model ini sudah terverifikasi untuk konfigurasi aktif. Tidak perlu mengirim panggilan verifikasi baru.",
      );
      setCodexMessageFailed(false);
      return;
    }
    if (!codexVerificationAvailable) return;
    setCodexAction("verify");
    setCodexMessage(null);
    setCodexMessageFailed(false);
    try {
      const response = await fetch("/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          targetVerificationRequest(
            mainTarget,
            selectedMainModel,
            activeProjectId,
          ),
        ),
      });
      const result = (await response.json()) as ProviderApiResult;
      if (result.providers || result.codexModels) applyProviderResult(result);
      if (result.outcome === "no_active_projects")
        setProjectPrerequisite("missing");
      setCodexMessage(
        result.message ??
          (response.ok
            ? `Verifikasi ${mainName} selesai.`
            : `Verifikasi ${mainName} tidak berhasil.`),
      );
      setCodexMessageFailed(!response.ok || result.outcome !== "verified");
      if (!result.providers) await loadProviders();
    } catch (cause) {
      setCodexMessage(
        cause instanceof Error
          ? cause.message
          : `Verifikasi ${mainName} tidak dapat dihubungi.`,
      );
      setCodexMessageFailed(true);
    } finally {
      setCodexAction(null);
      notifyProviderStatusRefresh();
    }
  }

  if (error)
    return (
      <div className="stack">
        <p className="error-message provider-error-callout" role="alert">
          {error}
        </p>
        <Button
          type="button"
          variant="secondary"
          disabled={retryingProviders}
          onClick={() => void retryProviderLoad()}
        >
          {retryingProviders ? "Memuat status…" : "Coba lagi"}
        </Button>
      </div>
    );

  const mainStatus = !activeProjectId
    ? null
    : selectedCodexModelVerified
      ? "verified"
      : (mainTargetState?.status ?? "unknown");

  return (
    <section aria-label="Model utama dan akun" className="provider-settings">
      <Card className={pick.settingsCard}>
        <CardHeader className={pick.settingsHeader}>
          <div>
            <CardTitle>Model utama</CardTitle>
            <CardDescription>
              Model yang menjawab prompt di Workspace, optimasi, eksperimen, dan
              draf file.
            </CardDescription>
          </div>
          {mainStatus ? (
            <Badge
              variant={
                mainStatus === "verified"
                  ? "success"
                  : mainStatus === "configured_unverified"
                    ? "warning"
                    : "muted"
              }
            >
              {statusLabel(mainStatus as ProviderConnectionState["status"])}
            </Badge>
          ) : null}
        </CardHeader>
        <CardContent className={pick.settingsBody}>
          {!activeProjectId ? (
            <p className={pick.inlineNote} role="status">
              Pilih atau buat proyek untuk mengatur model utama.
            </p>
          ) : (
            <>
              <fieldset
                className="target-list"
                disabled={savingMain || codexAction !== null}
              >
                <legend className="sr-only">Model utama proyek</legend>
                {(
                  ["vllm_local", "codex_app_server", "claude_cli"] as const
                ).map((provider) => (
                  <label key={provider}>
                    <input
                      name="main-target-provider"
                      type="radio"
                      value={provider}
                      checked={mainTarget === provider}
                      onChange={() => void selectMainTarget(provider)}
                    />
                    {mainTargetLabel(provider)}
                  </label>
                ))}
              </fieldset>
              <div
                hidden={mainTarget === "vllm_local" && mainModels.length === 1}
              >
                <div className="field">
                  <label htmlFor="main-target-model">Model</label>
                  <select
                    id="main-target-model"
                    className="input"
                    value={selectedMainModel}
                    onChange={(event) => {
                      setSelectedCodexModel(event.target.value);
                      setCodexMessage(null);
                    }}
                    disabled={
                      savingMain || codexAction !== null || !mainModels.length
                    }
                  >
                    {mainModels.length ? (
                      mainModels.map((model) => (
                        <option key={model.id} value={model.id}>
                          {mainTarget === "vllm_local"
                            ? model.displayName
                            : model.displayName === model.id
                              ? model.id
                              : `${model.displayName} (${model.id})`}
                        </option>
                      ))
                    ) : (
                      <option value="">
                        {mainTarget === "vllm_local"
                          ? "Senopati belum tersedia"
                          : "Hubungkan akun " + mainName}
                      </option>
                    )}
                  </select>
                </div>
              </div>
              {selectedCodexModelVerified ? null : (
                <>
                  <div className={pick.settingsActions}>
                    <div className={pick.actionCopy}>
                      <span>
                        {mainTargetState
                          ? mainTargetState.reason
                          : "Status model utama belum dimuat."}
                      </span>
                    </div>
                    <div className={pick.actionButtons}>
                      <Button
                        type="button"
                        onClick={verifyCodexTarget}
                        disabled={
                          codexAction !== null ||
                          savingMain ||
                          !codexVerificationAvailable
                        }
                      >
                        {codexAction === "verify"
                          ? "Memverifikasi"
                          : `Verifikasi ${mainName}`}
                      </Button>
                    </div>
                  </div>
                  <p className={pick.usageNote}>
                    Verifikasi mengirim satu permintaan singkat ke {mainName}.
                  </p>
                </>
              )}
              {codexMessage ? (
                <p
                  className={
                    codexMessageFailed ? pick.inlineError : pick.inlineNote
                  }
                  role={codexMessageFailed ? "alert" : "status"}
                  aria-live="polite"
                >
                  {codexMessage}
                </p>
              ) : null}
            </>
          )}
        </CardContent>
      </Card>

      <section className="agent-behavior">
        <h2>Perilaku agen</h2>
        <div>
          <span>Cara menjawab</span>
          {mainTarget === "vllm_local" ? (
            <AnswerMode projectId={activeProjectId} />
          ) : (
            <Link href="/workspace">Atur penalaran di Workspace</Link>
          )}
        </div>
        <div>
          <span>Sumber yang diizinkan</span>
          <Link href="/workspace#workspace-context-sources">Pilih sumber</Link>
        </div>
        <details>
          <summary>Bagaimana mode otomatis bekerja?</summary>
          <p>
            Agen menilai apakah pertanyaan memerlukan sumber yang dipilih. Mode
            Langsung mematikan penalaran tambahan Senopati. Thinking penuh
            mengaktifkannya dengan batas token server. Optimasi prompt tetap
            berjalan di semua mode.
          </p>
        </details>
      </section>
      <div className="theme-row">
        <strong>Tampilan</strong>
        <ThemeToggle settings />
      </div>
      <Card className="account-card">
        <CardHeader>
          <CardTitle>Akun</CardTitle>
          <CardDescription>
            Login langganan untuk Codex dan Claude Code. Sesi disimpan di server
            dan tidak ditampilkan di halaman ini.
          </CardDescription>
        </CardHeader>
        <CardContent className="account-list">
          <div className="account-row">
            <div className="account-copy">
              <strong>Codex</strong>
              <span className="helper">
                {codexAccountReady
                  ? "Akun ChatGPT terhubung."
                  : "Belum login. Login memakai akun ChatGPT, terpisah dari OpenAI API."}
              </span>
            </div>
            <Badge variant={codexAccountReady ? "success" : "muted"}>
              {codexAccountReady ? "Terhubung" : "Belum login"}
            </Badge>
            <div className="account-actions">
              <Button
                type="button"
                variant="secondary"
                onClick={beginCodexLogin}
                disabled={
                  codexAction !== null || codexLogin?.status === "pending"
                }
              >
                {codexAction === "login"
                  ? "Menyiapkan login…"
                  : codexAccountReady
                    ? "Login ulang"
                    : "Login Codex"}
              </Button>
            </div>
            {codexLogin?.status === "pending" ? (
              <div className="account-flow helper" role="status">
                <p>Buka login ChatGPT resmi, lalu masukkan kode ini:</p>
                <p className="mono" aria-label="Kode login Codex">
                  {codexLogin.userCode}
                </p>
                <Button asChild>
                  <a
                    href={codexLogin.verificationUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Buka halaman login Codex
                  </a>
                </Button>
              </div>
            ) : null}
          </div>

          <div className="account-row">
            <div className="account-copy">
              <strong>Claude Code</strong>
              <span className="helper">
                {claudeAccount?.source === "login" ? (
                  <>
                    Masuk sebagai{" "}
                    <span className="mono">
                      {claudeAccount.email ?? "akun Claude"}
                    </span>
                    {claudePlanLabel(claudeAccount.subscriptionType)
                      ? ` (${claudePlanLabel(claudeAccount.subscriptionType)})`
                      : ""}
                  </>
                ) : claudeAccount?.source === "token" ? (
                  "Memakai token Claude Code dari konfigurasi server."
                ) : (
                  "Belum login. Login memakai langganan Claude (Pro atau Max), bukan API berbayar."
                )}
              </span>
            </div>
            <Badge variant={claudeAccountReady ? "success" : "muted"}>
              {claudeAccountReady ? "Terhubung" : "Belum login"}
            </Badge>
            <div className="account-actions">
              {claudeAccount?.source === "login" ? (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={logoutClaude}
                  disabled={claudeAction !== null}
                >
                  {claudeAction === "logout" ? "Keluar…" : "Logout"}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={beginClaudeLogin}
                  disabled={
                    claudeAction !== null ||
                    claudeAccount?.loginAvailable === false
                  }
                >
                  {claudeAction === "login"
                    ? "Menyiapkan login…"
                    : claudeLogin
                      ? "Ulangi login"
                      : "Login Claude Code"}
                </Button>
              )}
            </div>
            {claudeLogin ? (
              <div className="account-flow" role="status">
                <div className="helper">
                  <p>
                    1. Buka halaman login Claude dan masuk dengan akun
                    berlangganan.
                  </p>
                  <p>2. Salin kode yang muncul setelah login.</p>
                  <p>3. Tempel kodenya di bawah, lalu kirim.</p>
                </div>
                <div className="form-row">
                  <Button asChild>
                    <a
                      href={claudeLogin.authorizeUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Buka halaman login Claude
                    </a>
                  </Button>
                </div>
                <form
                  className="field"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void submitClaudeCode();
                  }}
                >
                  <label htmlFor="claude-login-code">
                    Kode dari halaman Claude
                  </label>
                  <div className="form-row">
                    <input
                      id="claude-login-code"
                      className="input mono"
                      value={claudeCode}
                      onChange={(event) => setClaudeCode(event.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={claudeAction !== null}
                    />
                    <Button
                      type="submit"
                      disabled={claudeAction !== null || !claudeCode.trim()}
                    >
                      {claudeAction === "submit"
                        ? "Memeriksa kode…"
                        : "Kirim kode"}
                    </Button>
                  </div>
                </form>
              </div>
            ) : null}
          </div>
          {claudeMessage ? (
            <p
              className="helper"
              role={claudeMessageFailed ? "alert" : "status"}
              aria-live="polite"
            >
              {claudeMessage}
            </p>
          ) : null}
        </CardContent>
      </Card>

      {otherProviders.length ? (
        <details className="provider-diagnostics">
          <summary>Detail koneksi layanan lain</summary>
          <div className="provider-grid">
            {otherProviders.map((provider) => (
              <Card key={`${provider.provider}:${provider.role}`}>
                <CardHeader>
                  <div className="card-heading-row">
                    <div>
                      <CardTitle>
                        {provider.provider === "campus_gateway"
                          ? "Gateway kampus"
                          : provider.provider}
                      </CardTitle>
                      <CardDescription>
                        {roleLabel(provider.role)}
                      </CardDescription>
                    </div>
                    <Badge
                      variant={
                        provider.status === "verified"
                          ? "success"
                          : provider.status === "configured_unverified"
                            ? "warning"
                            : "muted"
                      }
                    >
                      {statusLabel(provider.status)}
                    </Badge>
                  </div>
                </CardHeader>
                <CardContent>
                  <div className="provider-facts">
                    <div>
                      <span>Model</span>
                      <span className="mono">
                        {provider.requestedModel ?? "Tidak dikonfigurasi"}
                      </span>
                    </div>
                    <div>
                      <span>Terakhir diperiksa</span>
                      <span>{provider.checkedAt ?? "Belum diperiksa"}</span>
                    </div>
                  </div>
                  <p className="helper provider-reason">
                    {provider.reason ?? "Kemampuan belum diperiksa."}
                  </p>
                  <CapabilitySummary capabilities={provider.capabilities} />
                </CardContent>
              </Card>
            ))}
          </div>
        </details>
      ) : null}
    </section>
  );
}
