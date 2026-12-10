import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { link, lstat, mkdir, open, readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

import { IdSchema } from "@promptlab/contracts";

export const MAX_KNOWLEDGE_SNAPSHOT_BYTES = 5_242_880;

export interface KnowledgeSnapshotReference {
  readonly sha256: string;
  readonly size: number;
}

export class KnowledgeSnapshotStoreError extends Error {
  constructor(
    readonly code:
      | "PROJECT_ID_INVALID"
      | "SNAPSHOT_BYTES_INVALID"
      | "SNAPSHOT_TOO_LARGE"
      | "SNAPSHOT_BLOB_INTEGRITY_ERROR",
    message: string,
  ) {
    super(message);
    this.name = "KnowledgeSnapshotStoreError";
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function checkedProjectId(projectId: string): string {
  const parsed = IdSchema.safeParse(projectId);
  if (!parsed.success) {
    throw new KnowledgeSnapshotStoreError(
      "PROJECT_ID_INVALID",
      "Project ID is invalid",
    );
  }
  return parsed.data;
}

export class KnowledgeSnapshotStore {
  private readonly rootDirectory: string;

  constructor(rootDirectory: string) {
    if (!rootDirectory.trim()) throw new Error("SNAPSHOT_ROOT_REQUIRED");
    this.rootDirectory = resolve(rootDirectory);
  }

  async put(
    projectId: string,
    rawBytes: Uint8Array,
  ): Promise<KnowledgeSnapshotReference> {
    const project = checkedProjectId(projectId);
    if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength === 0) {
      throw new KnowledgeSnapshotStoreError(
        "SNAPSHOT_BYTES_INVALID",
        "Snapshot bytes are empty or invalid",
      );
    }
    if (rawBytes.byteLength > MAX_KNOWLEDGE_SNAPSHOT_BYTES) {
      throw new KnowledgeSnapshotStoreError(
        "SNAPSHOT_TOO_LARGE",
        "Snapshot exceeds the local source size limit",
      );
    }

    const bytes = Buffer.from(rawBytes);
    const digest = sha256(bytes);
    const directory = join(
      this.rootDirectory,
      project,
      "blobs",
      "sha256",
      digest.slice(0, 2),
    );
    const destination = join(directory, digest);
    const temporary = join(directory, `.${digest}.${randomUUID()}.tmp`);
    await mkdir(directory, { recursive: true, mode: 0o700 });

    if (await this.verifyFile(destination, digest, bytes.byteLength, true)) {
      return { sha256: digest, size: bytes.byteLength };
    }

    let createdTemporary = false;
    try {
      const handle = await open(
        temporary,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
        0o600,
      );
      createdTemporary = true;
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }

      try {
        await link(temporary, destination);
      } catch (error) {
        if (!isAlreadyExistsError(error)) throw error;
        await this.verifyFile(destination, digest, bytes.byteLength);
      }
      return { sha256: digest, size: bytes.byteLength };
    } finally {
      if (createdTemporary) await unlink(temporary).catch(() => undefined);
    }
  }

  async read(projectId: string, digest: string): Promise<Uint8Array> {
    const project = checkedProjectId(projectId);
    if (!/^[a-f0-9]{64}$/u.test(digest)) {
      throw new KnowledgeSnapshotStoreError(
        "SNAPSHOT_BLOB_INTEGRITY_ERROR",
        "Snapshot reference is invalid",
      );
    }
    const path = join(
      this.rootDirectory,
      project,
      "blobs",
      "sha256",
      digest.slice(0, 2),
      digest,
    );
    const bytes = await readFile(path).catch(() => null);
    if (!bytes || sha256(bytes) !== digest) {
      throw new KnowledgeSnapshotStoreError(
        "SNAPSHOT_BLOB_INTEGRITY_ERROR",
        "Snapshot blob is missing or failed its SHA-256 check",
      );
    }
    return new Uint8Array(bytes);
  }

  private async verifyFile(
    path: string,
    digest: string,
    expectedSize: number,
    missingIsOk = false,
  ): Promise<boolean> {
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      handle = await open(
        path,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      );
      const stats = await handle.stat();
      if (!stats.isFile() || stats.size !== expectedSize) {
        throw new KnowledgeSnapshotStoreError(
          "SNAPSHOT_BLOB_INTEGRITY_ERROR",
          "Existing content-addressed blob failed verification",
        );
      }
      const hash = createHash("sha256");
      const buffer = Buffer.allocUnsafe(Math.min(expectedSize, 64 * 1024));
      let bytesReadTotal = 0;
      while (bytesReadTotal < expectedSize) {
        const bytesToRead = Math.min(
          buffer.byteLength,
          expectedSize - bytesReadTotal,
        );
        const { bytesRead } = await handle.read(
          buffer,
          0,
          bytesToRead,
          bytesReadTotal,
        );
        if (bytesRead === 0) {
          throw new KnowledgeSnapshotStoreError(
            "SNAPSHOT_BLOB_INTEGRITY_ERROR",
            "Existing content-addressed blob failed verification",
          );
        }
        hash.update(buffer.subarray(0, bytesRead));
        bytesReadTotal += bytesRead;
      }

      const growthProbe = Buffer.allocUnsafe(1);
      const { bytesRead: extraBytesRead } = await handle.read(
        growthProbe,
        0,
        growthProbe.byteLength,
        expectedSize,
      );
      const finalStats = await handle.stat();
      if (
        bytesReadTotal !== expectedSize ||
        extraBytesRead !== 0 ||
        hash.digest("hex") !== digest ||
        !finalStats.isFile() ||
        finalStats.size !== expectedSize ||
        finalStats.dev !== stats.dev ||
        finalStats.ino !== stats.ino
      ) {
        throw new KnowledgeSnapshotStoreError(
          "SNAPSHOT_BLOB_INTEGRITY_ERROR",
          "Existing content-addressed blob failed verification",
        );
      }
      const pathStats = await lstat(path);
      if (
        !pathStats.isFile() ||
        pathStats.size !== expectedSize ||
        pathStats.dev !== stats.dev ||
        pathStats.ino !== stats.ino
      ) {
        throw new KnowledgeSnapshotStoreError(
          "SNAPSHOT_BLOB_INTEGRITY_ERROR",
          "Existing content-addressed blob failed verification",
        );
      }
      return true;
    } catch (error) {
      if (missingIsOk && isNotFoundError(error)) return false;
      if (error instanceof KnowledgeSnapshotStoreError) throw error;
      throw new KnowledgeSnapshotStoreError(
        "SNAPSHOT_BLOB_INTEGRITY_ERROR",
        "Existing content-addressed blob failed verification",
      );
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
}

function isAlreadyExistsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "EEXIST"
  );
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

export function knowledgeSnapshotStoreFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): KnowledgeSnapshotStore {
  const configuredRoot = env.PROMPTLAB_DATA_DIR?.trim();
  const root =
    configuredRoot || join(process.cwd(), ".local", "promptlab-data");
  return new KnowledgeSnapshotStore(root);
}
