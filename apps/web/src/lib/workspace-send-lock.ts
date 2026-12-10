const LOCK_DATABASE_NAME = "promptlab-workspace-locks";
const LOCK_STORE_NAME = "leases";
const LOCK_LEASE_MS = 2 * 60 * 1000;
const LOCK_HEARTBEAT_MS = 20 * 1000;

interface LockLease {
  name: string;
  owner: string;
  expiresAt: number;
}

export interface WorkspaceSendLockGuard {
  assertHeld(): Promise<void>;
}

export type WorkspaceSendLockResult<T> =
  | { acquired: true; value: T }
  | { acquired: false; reason: "busy" | "unavailable" };

let databasePromise: Promise<IDBDatabase> | null = null;

export async function withWorkspaceSendLock<T>(
  projectId: string,
  operation: (guard: WorkspaceSendLockGuard) => Promise<T>,
): Promise<WorkspaceSendLockResult<T>> {
  const lockName = `promptlab-workspace-send:${projectId}`;
  const lockManager =
    typeof navigator === "undefined" ? undefined : navigator.locks;

  if (lockManager && typeof lockManager.request === "function") {
    let callbackStarted = false;
    let acquired = false;
    try {
      const value = await lockManager.request(
        lockName,
        { mode: "exclusive", ifAvailable: true },
        async (lock) => {
          if (!lock) return undefined;
          acquired = true;
          callbackStarted = true;
          return operation({ assertHeld: async () => undefined });
        },
      );
      return acquired
        ? { acquired: true, value: value as T }
        : { acquired: false, reason: "busy" };
    } catch (error) {
      if (callbackStarted) throw error;
    }
  }

  return withIndexedDbLock(lockName, operation);
}

async function withIndexedDbLock<T>(
  lockName: string,
  operation: (guard: WorkspaceSendLockGuard) => Promise<T>,
): Promise<WorkspaceSendLockResult<T>> {
  if (typeof indexedDB === "undefined") {
    return { acquired: false, reason: "unavailable" };
  }

  let database: IDBDatabase;
  const owner = createOwnerId();
  try {
    database = await openLockDatabase(indexedDB);
  } catch {
    return { acquired: false, reason: "unavailable" };
  }

  let acquired: boolean;
  try {
    acquired = await updateLease(database, lockName, owner, "claim");
  } catch {
    return { acquired: false, reason: "unavailable" };
  }
  if (!acquired) return { acquired: false, reason: "busy" };

  let leaseLost = false;
  let renewal: Promise<void> | null = null;
  const renew = async () => {
    if (leaseLost) return false;
    try {
      const renewed = await updateLease(database, lockName, owner, "renew");
      if (!renewed) leaseLost = true;
      return renewed;
    } catch {
      leaseLost = true;
      return false;
    }
  };
  const heartbeat = setInterval(() => {
    if (renewal || leaseLost) return;
    renewal = renew()
      .then(() => undefined)
      .finally(() => {
        renewal = null;
      });
  }, LOCK_HEARTBEAT_MS);

  try {
    const value = await operation({
      async assertHeld() {
        if (!(await renew())) {
          throw new Error(
            "Kunci lintas-tab Workspace terlepas. Periksa status percakapan atau run sebelum mencoba lagi.",
          );
        }
      },
    });
    return { acquired: true, value };
  } finally {
    clearInterval(heartbeat);
    await updateLease(database, lockName, owner, "release").catch(
      () => undefined,
    );
  }
}

function createOwnerId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function openLockDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;

  databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(LOCK_DATABASE_NAME, 1);
    } catch (error) {
      databasePromise = null;
      reject(error);
      return;
    }

    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(LOCK_STORE_NAME)) {
        request.result.createObjectStore(LOCK_STORE_NAME, { keyPath: "name" });
      }
    };
    request.onerror = () => {
      databasePromise = null;
      reject(request.error ?? new Error("IndexedDB could not be opened."));
    };
    request.onblocked = () => {
      databasePromise = null;
      reject(new Error("IndexedDB upgrade was blocked."));
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        database.close();
        databasePromise = null;
      };
      resolve(database);
    };
  });

  return databasePromise;
}

function updateLease(
  database: IDBDatabase,
  name: string,
  owner: string,
  action: "claim" | "renew" | "release",
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let held = false;
    let transaction: IDBTransaction;
    try {
      transaction = database.transaction(LOCK_STORE_NAME, "readwrite");
      const store = transaction.objectStore(LOCK_STORE_NAME);
      const getRequest = store.get(name);
      getRequest.onsuccess = () => {
        const existing = getRequest.result as LockLease | undefined;
        if (action === "claim") {
          if (existing && existing.expiresAt > Date.now()) return;
          store.put({
            name,
            owner,
            expiresAt: Date.now() + LOCK_LEASE_MS,
          } satisfies LockLease);
          held = true;
          return;
        }
        if (!existing || existing.owner !== owner) return;
        if (action === "release") {
          store.delete(name);
          held = true;
          return;
        }
        store.put({
          name,
          owner,
          expiresAt: Date.now() + LOCK_LEASE_MS,
        } satisfies LockLease);
        held = true;
      };
      getRequest.onerror = () => transaction.abort();
      transaction.oncomplete = () => resolve(held);
      transaction.onerror = () =>
        reject(transaction.error ?? new Error("IndexedDB lock failed."));
      transaction.onabort = () =>
        reject(transaction.error ?? new Error("IndexedDB lock was aborted."));
    } catch (error) {
      reject(error);
    }
  });
}
