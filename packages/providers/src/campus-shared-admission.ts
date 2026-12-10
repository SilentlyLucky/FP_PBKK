import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

export const MAX_CAMPUS_SHARED_ADMISSION_TIMEOUT_MS = 150_000;

const LEASE_LIFETIME_MARGIN_MS = 30_000;
const MAX_LEASE_LIFETIME_MS =
  MAX_CAMPUS_SHARED_ADMISSION_TIMEOUT_MS + LEASE_LIFETIME_MARGIN_MS;
const RECOVERY_CLAIM_LIFETIME_MS = 5 * 60_000;
const INITIALIZING_LEASE_STALE_AFTER_MS = MAX_LEASE_LIFETIME_MS;
const WAIT_POLL_MS = 25;
const LEASE_DIRECTORY_NAME = "campus-inference.lock";
const OWNER_FILE_NAME = "owner.json";

interface LeaseOwner {
  readonly ownerToken: string;
  readonly expiresAt: number;
}

interface ObservedLease {
  readonly owner: LeaseOwner | null;
  readonly staleKey: string;
}

export class CampusSharedAdmissionError extends Error {
  constructor(message = "Campus shared admission storage is unavailable") {
    super(message);
    this.name = "CampusSharedAdmissionError";
  }
}

/**
 * Acquires the single-host Campus lease. Directory creation is the atomic
 * claim; the owner token protects both ordinary release and stale recovery.
 */
export async function acquireCampusSharedAdmission(
  configuredDirectory: string,
  requestTimeoutMs: number,
  signal: AbortSignal,
): Promise<() => void> {
  if (
    !Number.isSafeInteger(requestTimeoutMs) ||
    requestTimeoutMs < 1 ||
    requestTimeoutMs > MAX_CAMPUS_SHARED_ADMISSION_TIMEOUT_MS
  ) {
    throw new CampusSharedAdmissionError();
  }
  const directory = resolve(configuredDirectory);
  const leasePath = join(directory, LEASE_DIRECTORY_NAME);
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!statSync(directory).isDirectory()) throw new Error("Not a directory");
  } catch {
    throw new CampusSharedAdmissionError();
  }

  while (true) {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    try {
      mkdirSync(leasePath, { mode: 0o700 });
      const owner: LeaseOwner = {
        ownerToken: randomUUID(),
        expiresAt: Date.now() + requestTimeoutMs + LEASE_LIFETIME_MARGIN_MS,
      };
      try {
        writeFileSync(join(leasePath, OWNER_FILE_NAME), JSON.stringify(owner), {
          flag: "wx",
          mode: 0o600,
        });
      } catch {
        // This request created the directory and is the only possible owner.
        try {
          rmSync(leasePath, { recursive: true, force: true });
        } catch {
          // The lease is left to bounded stale recovery if the filesystem fails.
        }
        throw new CampusSharedAdmissionError();
      }
      if (signal.aborted) {
        releaseOwnedLease(leasePath, owner.ownerToken);
        throw new DOMException("Aborted", "AbortError");
      }
      return () => releaseOwnedLease(leasePath, owner.ownerToken);
    } catch (error) {
      if (error instanceof CampusSharedAdmissionError) throw error;
      if (error instanceof DOMException && error.name === "AbortError")
        throw error;
      if (!isAlreadyExists(error)) throw new CampusSharedAdmissionError();
    }

    let observed: ObservedLease;
    try {
      observed = inspectLease(leasePath);
    } catch (error) {
      if (isNotFound(error)) {
        await waitForRetry(signal);
        continue;
      }
      throw new CampusSharedAdmissionError();
    }
    if (leaseIsStale(leasePath, observed, Date.now())) {
      try {
        recoverStaleLease(directory, leasePath, observed);
      } catch {
        throw new CampusSharedAdmissionError();
      }
      await waitForRetry(signal);
      continue;
    }
    await waitForRetry(signal);
  }
}

function inspectLease(leasePath: string): ObservedLease {
  const directoryStat = statSync(leasePath);
  let owner: LeaseOwner | null = null;
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(leasePath, OWNER_FILE_NAME), "utf8"),
    );
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "ownerToken" in parsed &&
      typeof parsed.ownerToken === "string" &&
      parsed.ownerToken.length > 0 &&
      "expiresAt" in parsed &&
      typeof parsed.expiresAt === "number" &&
      Number.isSafeInteger(parsed.expiresAt)
    ) {
      owner = { ownerToken: parsed.ownerToken, expiresAt: parsed.expiresAt };
    }
  } catch (error) {
    if (!isNotFound(error) && !(error instanceof SyntaxError)) throw error;
  }
  const ownerStat = (() => {
    try {
      return statSync(join(leasePath, OWNER_FILE_NAME));
    } catch {
      return directoryStat;
    }
  })();
  return {
    owner,
    staleKey:
      owner?.ownerToken ??
      `${directoryStat.dev}-${directoryStat.ino}-${ownerStat.mtimeMs}`,
  };
}

function leaseIsStale(
  leasePath: string,
  observed: ObservedLease,
  now: number,
): boolean {
  if (observed.owner) return observed.owner.expiresAt <= now;
  try {
    const ownerStat = statSync(join(leasePath, OWNER_FILE_NAME));
    return now - ownerStat.mtimeMs >= INITIALIZING_LEASE_STALE_AFTER_MS;
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  return now - statSync(leasePath).mtimeMs >= INITIALIZING_LEASE_STALE_AFTER_MS;
}

function recoverStaleLease(
  directory: string,
  leasePath: string,
  observed: ObservedLease,
): void {
  const recoveryPath = join(
    directory,
    `.campus-recovery-${hash(observed.staleKey)}`,
  );
  const recoveryOwner = claimRecoveryPath(recoveryPath);
  if (!recoveryOwner) return;
  try {
    let current: ObservedLease;
    try {
      current = inspectLease(leasePath);
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
    if (
      !sameObservedLease(current, observed) ||
      !leaseIsStale(leasePath, current, Date.now())
    ) {
      return;
    }

    const stalePath = join(directory, `.campus-stale-${randomUUID()}`);
    renameSync(leasePath, stalePath);
    const moved = inspectLease(stalePath);
    if (
      sameObservedLease(moved, observed) &&
      leaseIsStale(stalePath, moved, Date.now())
    ) {
      rmSync(stalePath, { recursive: true, force: true });
      return;
    }
    // Do not discard a lease whose token differs from the expired snapshot.
    try {
      renameSync(stalePath, leasePath);
    } catch {
      throw new CampusSharedAdmissionError();
    }
  } finally {
    releaseOwnedLease(recoveryPath, recoveryOwner.ownerToken);
  }
}

function claimRecoveryPath(recoveryPath: string): LeaseOwner | null {
  try {
    mkdirSync(recoveryPath, { mode: 0o700 });
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
    recoverStaleRecoveryClaim(recoveryPath);
    return null;
  }
  const owner: LeaseOwner = {
    ownerToken: randomUUID(),
    expiresAt: Date.now() + RECOVERY_CLAIM_LIFETIME_MS,
  };
  try {
    writeFileSync(join(recoveryPath, OWNER_FILE_NAME), JSON.stringify(owner), {
      flag: "wx",
      mode: 0o600,
    });
  } catch {
    try {
      rmSync(recoveryPath, { recursive: true, force: true });
    } catch {
      // A stranded recovery marker expires and can be reclaimed safely.
    }
    throw new CampusSharedAdmissionError();
  }
  return owner;
}

function recoverStaleRecoveryClaim(recoveryPath: string): void {
  let observed: ObservedLease;
  try {
    observed = inspectLease(recoveryPath);
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  if (!recoveryClaimIsStale(recoveryPath, observed, Date.now())) return;
  const stalePath = `${recoveryPath}.stale-${randomUUID()}`;
  renameSync(recoveryPath, stalePath);
  const moved = inspectLease(stalePath);
  if (
    sameObservedLease(moved, observed) &&
    recoveryClaimIsStale(stalePath, moved, Date.now())
  ) {
    rmSync(stalePath, { recursive: true, force: true });
    return;
  }
  try {
    renameSync(stalePath, recoveryPath);
  } catch {
    throw new CampusSharedAdmissionError();
  }
}

function recoveryClaimIsStale(
  recoveryPath: string,
  observed: ObservedLease,
  now: number,
): boolean {
  if (observed.owner) return observed.owner.expiresAt <= now;
  try {
    return (
      now - statSync(join(recoveryPath, OWNER_FILE_NAME)).mtimeMs >=
      RECOVERY_CLAIM_LIFETIME_MS
    );
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  return now - statSync(recoveryPath).mtimeMs >= RECOVERY_CLAIM_LIFETIME_MS;
}

function sameObservedLease(left: ObservedLease, right: ObservedLease): boolean {
  if (left.owner || right.owner) {
    return (
      left.owner?.ownerToken === right.owner?.ownerToken &&
      left.owner?.expiresAt === right.owner?.expiresAt
    );
  }
  return left.staleKey === right.staleKey;
}

function releaseOwnedLease(leasePath: string, ownerToken: string): void {
  let current: ObservedLease;
  try {
    current = inspectLease(leasePath);
  } catch (error) {
    if (isNotFound(error)) return;
    throw new CampusSharedAdmissionError();
  }
  if (current.owner?.ownerToken !== ownerToken) return;
  try {
    rmSync(join(leasePath, OWNER_FILE_NAME));
    rmdirSync(leasePath);
  } catch {
    throw new CampusSharedAdmissionError();
  }
}

function waitForRetry(signal: AbortSignal): Promise<void> {
  if (signal.aborted)
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolvePromise();
    }, WAIT_POLL_MS);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "EEXIST"
  );
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}
