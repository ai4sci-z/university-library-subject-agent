import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { link, lstat, mkdir, open, unlink } from "node:fs/promises";
import { basename, extname, resolve, sep } from "node:path";

export const RESEARCH_OBJECT_MIME_TYPES = [
  "text/plain",
  "text/markdown",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
] as const;

export type ResearchObjectMimeType = (typeof RESEARCH_OBJECT_MIME_TYPES)[number];

export interface StoredResearchObject {
  objectKey: string;
  sha256: string;
  byteSize: number;
  mimeType: ResearchObjectMimeType;
  detectedFormat: "txt" | "markdown" | "pdf" | "docx";
  originalFilename: string;
  created: boolean;
}

export interface PreparedResearchObject extends Omit<StoredResearchObject, "created"> {
  /**
   * Atomically publishes the already validated immutable bytes. Preparing an
   * object never mutates the object-store directory, so callers can bind the
   * content address in their database transaction before publication.
   */
  publish(): Promise<StoredResearchObject>;
}

function detectedFormat(mimeType: ResearchObjectMimeType): StoredResearchObject["detectedFormat"] {
  if (mimeType === "text/plain") return "txt";
  if (mimeType === "text/markdown") return "markdown";
  if (mimeType === "application/pdf") return "pdf";
  return "docx";
}

export class ResearchObjectValidationError extends Error {
  constructor(
    public readonly category: "invalid_filename" | "invalid_mime" | "mime_mismatch" | "invalid_content" | "path_traversal",
    message: string
  ) {
    super(message);
    this.name = "ResearchObjectValidationError";
  }
}

const OBJECT_KEY_PATTERN = /^sha256\/[0-9a-f]{2}\/[0-9a-f]{64}$/;
const MAX_SNIFF_BYTES = 128 * 1_024;

function normalizedMime(value: string): string {
  return value.split(";", 1)[0]!.trim().toLowerCase();
}

function mimeFromFilename(filename: string): ResearchObjectMimeType | null {
  const extension = extname(filename).toLowerCase();
  if (extension === ".txt") return "text/plain";
  if (extension === ".md" || extension === ".markdown") return "text/markdown";
  if (extension === ".pdf") return "application/pdf";
  if (extension === ".docx") return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  return null;
}

function assertSafeFilename(filename: string): string {
  const value = filename.trim();
  if (!value || value !== basename(value) || value.includes("\0") || value === "." || value === "..") {
    throw new ResearchObjectValidationError("invalid_filename", "文件名无效或包含路径信息");
  }
  return value.slice(0, 255);
}

function looksLikeUtf8Text(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function detectResearchObjectMime(bytes: Buffer, filename: string, textValidated = false): ResearchObjectMimeType | null {
  const extensionMime = mimeFromFilename(filename);
  if (bytes.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    const zipDirectory = bytes.toString("latin1");
    const hasDocxParts = zipDirectory.includes("[Content_Types].xml") && zipDirectory.includes("word/");
    return extensionMime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" && hasDocxParts
      ? extensionMime
      : null;
  }
  if ((textValidated || looksLikeUtf8Text(bytes)) && !bytes.includes(0)
    && (extensionMime === "text/plain" || extensionMime === "text/markdown")) {
    return extensionMime;
  }
  return null;
}

export function researchObjectKey(sha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new ResearchObjectValidationError("path_traversal", "对象摘要格式无效");
  }
  return `sha256/${sha256.slice(0, 2)}/${sha256}`;
}

export class LocalResearchObjectStore {
  readonly rootDirectory: string;

  constructor(rootDirectory = process.env.RESEARCH_OBJECT_STORE_DIR || "./data/research-objects") {
    this.rootDirectory = resolve(rootDirectory);
  }

  private objectPath(objectKey: string): string {
    if (!OBJECT_KEY_PATTERN.test(objectKey)) {
      throw new ResearchObjectValidationError("path_traversal", "对象键格式无效");
    }
    const candidate = resolve(this.rootDirectory, ...objectKey.split("/"));
    if (!candidate.startsWith(`${this.rootDirectory}${sep}`)) {
      throw new ResearchObjectValidationError("path_traversal", "对象路径越界");
    }
    return candidate;
  }

  private async ensureDirectory(directory: string): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const metadata = await lstat(directory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new ResearchObjectValidationError("path_traversal", "对象存储目录不能是符号链接");
    }
  }

  private async sniffFile(path: string, byteSize: number): Promise<Buffer> {
    const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const headLength = Math.min(byteSize, MAX_SNIFF_BYTES);
      const head = Buffer.alloc(headLength);
      await handle.read(head, 0, headLength, 0);
      if (byteSize <= MAX_SNIFF_BYTES) return head;
      const tailLength = Math.min(byteSize - headLength, MAX_SNIFF_BYTES);
      const tail = Buffer.alloc(tailLength);
      await handle.read(tail, 0, tailLength, byteSize - tailLength);
      return Buffer.concat([head, tail]);
    } finally {
      await handle.close();
    }
  }

  private async publishPrepared(
    bytes: Buffer,
    metadata: Omit<StoredResearchObject, "created">
  ): Promise<StoredResearchObject> {
    await this.ensureDirectory(this.rootDirectory);
    await this.ensureDirectory(resolve(this.rootDirectory, ".tmp"));
    await this.ensureDirectory(resolve(this.rootDirectory, "sha256"));
    const destination = this.objectPath(metadata.objectKey);
    await this.ensureDirectory(resolve(destination, ".."));
    const temporaryPath = resolve(this.rootDirectory, ".tmp", `${randomUUID()}.upload`);
    const temporary = await open(temporaryPath, "wx", 0o600);
    let failure: unknown = null;
    try {
      let written = 0;
      while (written < bytes.length) {
        const result = await temporary.write(bytes, written, bytes.length - written);
        written += result.bytesWritten;
      }
      await temporary.sync();
    } catch (error) {
      failure = error;
    } finally {
      await temporary.close().catch(() => undefined);
    }
    if (failure) {
      await unlink(temporaryPath).catch(() => undefined);
      throw failure;
    }

    let created = true;
    try {
      // Hard-link publication never replaces an existing immutable object.
      // Every publisher owns only its private temporary file; no loser deletes
      // the shared content-addressed destination.
      await link(temporaryPath, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        await unlink(temporaryPath).catch(() => undefined);
        throw error;
      }
      created = false;
    }
    await unlink(temporaryPath).catch(() => undefined);

    const handle = await open(destination, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const persisted = await handle.stat();
      if (!persisted.isFile() || persisted.size !== metadata.byteSize) {
        throw new ResearchObjectValidationError("invalid_content", "已存在对象的大小与摘要记录不一致");
      }
      const persistedHash = createHash("sha256").update(await handle.readFile()).digest("hex");
      if (persistedHash !== metadata.sha256) {
        throw new ResearchObjectValidationError("invalid_content", "已存在对象的内容与摘要记录不一致");
      }
    } finally {
      await handle.close();
    }
    return { ...metadata, created };
  }

  async prepareFile(input: {
    sourcePath: string;
    originalFilename: string;
    declaredMimeType: string;
  }): Promise<PreparedResearchObject> {
    const originalFilename = assertSafeFilename(input.originalFilename);
    const declaredMime = normalizedMime(input.declaredMimeType);
    if (!(RESEARCH_OBJECT_MIME_TYPES as readonly string[]).includes(declaredMime)) {
      throw new ResearchObjectValidationError("invalid_mime", "不支持的来源 MIME 类型");
    }
    const declaredMimeType = declaredMime as ResearchObjectMimeType;
    if (mimeFromFilename(originalFilename) !== declaredMimeType) {
      throw new ResearchObjectValidationError("mime_mismatch", "文件扩展名与声明 MIME 不一致");
    }

    const source = await open(input.sourcePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    let bytes: Buffer;
    try {
      const metadata = await source.stat();
      if (!metadata.isFile() || metadata.isSymbolicLink()) {
        throw new ResearchObjectValidationError("path_traversal", "来源对象不是普通文件");
      }
      bytes = await source.readFile();
    } finally {
      await source.close();
    }
    if (bytes.length === 0) {
      throw new ResearchObjectValidationError("invalid_content", "空文件不能作为研究来源");
    }
    const textValidated = declaredMimeType === "text/plain" || declaredMimeType === "text/markdown";
    if (textValidated) {
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new ResearchObjectValidationError("invalid_content", "文本不是有效的 UTF-8 编码");
      }
    }
    const sniff = bytes.length <= MAX_SNIFF_BYTES
      ? bytes
      : Buffer.concat([bytes.subarray(0, MAX_SNIFF_BYTES), bytes.subarray(-MAX_SNIFF_BYTES)]);
    const detectedMime = detectResearchObjectMime(sniff, originalFilename, textValidated);
    if (!detectedMime) {
      throw new ResearchObjectValidationError("invalid_content", "文件内容特征无法识别");
    }
    if (detectedMime !== declaredMimeType) {
      throw new ResearchObjectValidationError("mime_mismatch", "文件内容特征与声明 MIME 不一致");
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const preparedMetadata = {
      objectKey: researchObjectKey(sha256), sha256, byteSize: bytes.length,
      mimeType: declaredMimeType, detectedFormat: detectedFormat(declaredMimeType), originalFilename
    } as const;
    return {
      ...preparedMetadata,
      publish: () => this.publishPrepared(bytes, preparedMetadata)
    };
  }

  async putFile(input: {
    sourcePath: string;
    originalFilename: string;
    declaredMimeType: string;
  }): Promise<StoredResearchObject> {
    return (await this.prepareFile(input)).publish();
  }

  async read(objectKey: string): Promise<Buffer> {
    const handle = await open(this.objectPath(objectKey), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile()) throw new ResearchObjectValidationError("path_traversal", "对象不是普通文件");
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }

  async exists(objectKey: string): Promise<boolean> {
    try {
      const handle = await open(this.objectPath(objectKey), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      try {
        return (await handle.stat()).isFile();
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error instanceof ResearchObjectValidationError) throw error;
      return false;
    }
  }
}
