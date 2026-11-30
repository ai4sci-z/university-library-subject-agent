import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import {
  preflightResearchImageUpload,
  RESEARCH_IMAGE_MAX_BYTES,
  RESEARCH_IMAGE_MAX_HEIGHT,
  RESEARCH_IMAGE_MAX_WIDTH,
  type ResearchImagePageReceipt,
  verifyResearchImageSanitizedOutput
} from "./research-image-contract.js";

export const RESEARCH_IMAGE_SANITIZER_VERSION = "research-image-libvips-static-png.v1" as const;
export const RESEARCH_IMAGE_SANITIZER_POLICY = Object.freeze({
  timeoutMs: 20_000,
  maxProcessOutputBytes: 64 * 1_024,
  maxSanitizedBytes: RESEARCH_IMAGE_MAX_BYTES,
  concurrency: 1,
  cacheOperations: 16,
  cacheMemoryBytes: 128 * 1_024 * 1_024,
  cacheFiles: 0,
  inputFilename: "source.upload",
  outputFilename: "sanitized.png"
} as const);

export type ResearchImageSanitizerErrorCode =
  | "invalid_request"
  | "executor_failed"
  | "executor_timeout"
  | "unsafe_workspace"
  | "unsafe_output"
  | "cleanup_failed";

export class ResearchImageSanitizerError extends Error {
  constructor(
    public readonly code: ResearchImageSanitizerErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "ResearchImageSanitizerError";
  }
}

export interface ResearchImageDecoderRequest {
  readonly workingDirectory: string;
  readonly timeoutMs: number;
  readonly maxProcessOutputBytes: number;
}

export interface ResearchImageDecoderResult {
  readonly decoderVersion: string;
}

/** Trusted adapter boundary. API/user input never receives this object. */
export interface ResearchImageDecoderAdapter {
  sanitize(request: ResearchImageDecoderRequest): Promise<ResearchImageDecoderResult>;
}

export interface ResearchImageExecFileRequest {
  readonly file: "vips" | "vipsthumbnail";
  readonly args: readonly string[];
  readonly options: {
    readonly cwd: string;
    readonly timeout: number;
    readonly maxBuffer: number;
    readonly encoding: "utf8";
    readonly windowsHide: true;
    readonly shell: false;
    readonly killSignal: "SIGKILL";
    readonly env: Readonly<Record<string, string>>;
  };
}

export interface ResearchImageExecFileResult {
  readonly stdout: string;
  readonly stderr: string;
}

export type ResearchImageExecFileInvoker = (
  request: ResearchImageExecFileRequest
) => Promise<ResearchImageExecFileResult>;

function defaultExecFileInvoker(request: ResearchImageExecFileRequest): Promise<ResearchImageExecFileResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(request.file, [...request.args], request.options, (error, stdout, stderr) => {
      if (error) {
        const processError = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
        const timeout = processError.killed === true || processError.signal === "SIGKILL" || processError.code === "ETIMEDOUT";
        rejectPromise(new ResearchImageSanitizerError(
          timeout ? "executor_timeout" : "executor_failed",
          timeout ? "图片隔离解码超时" : "图片隔离解码失败",
          { cause: error }
        ));
        return;
      }
      resolvePromise({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

function safeProcessEnvironment(workingDirectory: string): Readonly<Record<string, string>> {
  return Object.freeze({
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    HOME: workingDirectory,
    TMPDIR: workingDirectory,
    VIPS_CONCURRENCY: String(RESEARCH_IMAGE_SANITIZER_POLICY.concurrency)
  });
}

function commandOptions(request: ResearchImageDecoderRequest): ResearchImageExecFileRequest["options"] {
  return {
    cwd: request.workingDirectory,
    timeout: request.timeoutMs,
    maxBuffer: request.maxProcessOutputBytes,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    killSignal: "SIGKILL",
    env: safeProcessEnvironment(request.workingDirectory)
  };
}

/**
 * Production adapter. Both executable names and every conversion argv element are fixed by the
 * server. Only the random server-created cwd changes between requests.
 */
export function createVipsResearchImageDecoderAdapter(
  invoke: ResearchImageExecFileInvoker = defaultExecFileInvoker
): ResearchImageDecoderAdapter {
  return Object.freeze({
    async sanitize(request: ResearchImageDecoderRequest): Promise<ResearchImageDecoderResult> {
      const options = commandOptions(request);
      const version = await invoke({ file: "vips", args: ["--version"], options });
      const decoderVersion = version.stdout.trim().slice(0, 255);
      if (!decoderVersion) throw new ResearchImageSanitizerError("executor_failed", "无法确认服务端 libvips 版本");
      await invoke({
        file: "vipsthumbnail",
        args: [
          RESEARCH_IMAGE_SANITIZER_POLICY.inputFilename,
          // libvips thumbnail() interprets EXIF orientation and rotates upright by default.
          // vipsthumbnail 8.18 has no --autorot CLI switch; the verified receipt below
          // still requires orientation=1 and the expected post-rotation dimensions.
          // The trailing `>` means shrink-only. Without it vipsthumbnail may enlarge a small
          // upload to the 20k bounding box and turn a harmless image into a pixel-budget failure.
          "--size", `${RESEARCH_IMAGE_MAX_WIDTH}x${RESEARCH_IMAGE_MAX_HEIGHT}>`,
          "--output", `${RESEARCH_IMAGE_SANITIZER_POLICY.outputFilename}[strip,interlace=false,compression=6]`,
          `--vips-concurrency=${RESEARCH_IMAGE_SANITIZER_POLICY.concurrency}`,
          `--vips-cache-max=${RESEARCH_IMAGE_SANITIZER_POLICY.cacheOperations}`,
          `--vips-cache-max-memory=${RESEARCH_IMAGE_SANITIZER_POLICY.cacheMemoryBytes}`,
          `--vips-cache-max-files=${RESEARCH_IMAGE_SANITIZER_POLICY.cacheFiles}`
        ],
        options
      });
      return { decoderVersion };
    }
  });
}

const sanitizerInputSchema = z.object({
  bytes: z.instanceof(Buffer),
  originalFilename: z.string().min(1).max(255),
  declaredMimeType: z.string().min(1).max(255),
  attachmentRef: z.string().trim().min(1).max(255).regex(/^[A-Za-z0-9._:-]+$/),
  pageIndex: z.number().int().min(0).max(100_000).default(0)
}).strict();

export interface ResearchImageSanitizer {
  sanitize(input: unknown): Promise<ResearchImageSanitizedArtifact>;
}

export interface ResearchImageSanitizedArtifact {
  /** Server-internal verified bytes; never serialize this object as a public DTO. */
  readonly sanitizedBytes: Buffer;
  readonly receipt: ResearchImagePageReceipt;
}

export interface ResearchImageSanitizerDependencies {
  readonly decoder?: ResearchImageDecoderAdapter;
  /** Internal/test-only root; never populate it from a request field. */
  readonly temporaryRoot?: string;
}

function assertWorkspaceInsideRoot(workspace: string, root: string): void {
  const resolvedRoot = resolve(root);
  const resolvedWorkspace = resolve(workspace);
  if (resolvedWorkspace === resolvedRoot || !resolvedWorkspace.startsWith(`${resolvedRoot}${sep}`)) {
    throw new ResearchImageSanitizerError("unsafe_workspace", "图片临时工作目录越界");
  }
}

async function readBoundedRegularFile(path: string): Promise<Buffer> {
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW).catch((error: unknown) => {
    throw new ResearchImageSanitizerError("unsafe_output", "清洗器没有生成普通 PNG 输出", { cause: error });
  });
  try {
    await handle.chmod(0o600);
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size < 1 || metadata.size > RESEARCH_IMAGE_SANITIZER_POLICY.maxSanitizedBytes) {
      throw new ResearchImageSanitizerError("unsafe_output", "清洗器 PNG 输出为空、非普通文件或超过上限");
    }
    const bytes = await handle.readFile();
    if (bytes.length !== metadata.size || bytes.length > RESEARCH_IMAGE_SANITIZER_POLICY.maxSanitizedBytes) {
      throw new ResearchImageSanitizerError("unsafe_output", "清洗器 PNG 输出在读取期间发生变化或超过上限");
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

async function runSanitizer(input: unknown, dependencies: ResearchImageSanitizerDependencies): Promise<ResearchImageSanitizedArtifact> {
  const parsed = sanitizerInputSchema.safeParse(input);
  if (!parsed.success) throw new ResearchImageSanitizerError("invalid_request", "图片清洗请求不符合严格契约");
  const source = preflightResearchImageUpload({
    bytes: parsed.data.bytes,
    originalFilename: parsed.data.originalFilename,
    declaredMimeType: parsed.data.declaredMimeType
  });
  const decoder = dependencies.decoder ?? createVipsResearchImageDecoderAdapter();
  const temporaryRoot = resolve(dependencies.temporaryRoot ?? tmpdir());
  const rootMetadata = await lstat(temporaryRoot).catch((error: unknown) => {
    throw new ResearchImageSanitizerError("unsafe_workspace", "图片临时根目录不可用", { cause: error });
  });
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) {
    throw new ResearchImageSanitizerError("unsafe_workspace", "图片临时根目录必须是真实目录");
  }

  let workspace: string | null = null;
  let result: ResearchImageSanitizedArtifact | null = null;
  let failure: unknown = null;
  try {
    workspace = await mkdtemp(join(temporaryRoot, "subject-agent-image-"));
    assertWorkspaceInsideRoot(workspace, temporaryRoot);
    await chmod(workspace, 0o700);
    const inputPath = join(workspace, RESEARCH_IMAGE_SANITIZER_POLICY.inputFilename);
    await writeFile(inputPath, parsed.data.bytes, { flag: "wx", mode: 0o600 });
    const inputMetadata = await lstat(inputPath);
    if (!inputMetadata.isFile() || inputMetadata.isSymbolicLink() || (inputMetadata.mode & 0o777) !== 0o600) {
      throw new ResearchImageSanitizerError("unsafe_workspace", "图片临时输入不是 0600 普通文件");
    }
    const execution = await decoder.sanitize({
      workingDirectory: workspace,
      timeoutMs: RESEARCH_IMAGE_SANITIZER_POLICY.timeoutMs,
      maxProcessOutputBytes: RESEARCH_IMAGE_SANITIZER_POLICY.maxProcessOutputBytes
    });
    const outputPath = join(workspace, RESEARCH_IMAGE_SANITIZER_POLICY.outputFilename);
    const sanitizedBytes = await readBoundedRegularFile(outputPath);
    const receipt = verifyResearchImageSanitizedOutput({
      source,
      sanitizedBytes,
      attachmentRef: parsed.data.attachmentRef,
      pageIndex: parsed.data.pageIndex,
      sanitizerVersion: RESEARCH_IMAGE_SANITIZER_VERSION,
      decoderVersion: execution.decoderVersion
    });
    result = { receipt, sanitizedBytes };
  } catch (error) {
    failure = error;
  }
  if (workspace) {
    try {
      assertWorkspaceInsideRoot(workspace, temporaryRoot);
      await rm(workspace, { recursive: true, force: true });
    } catch (error) {
      failure = new ResearchImageSanitizerError("cleanup_failed", "图片临时工作目录清理失败", {
        cause: failure ? new AggregateError([failure, error], "图片处理和临时目录清理均失败") : error
      });
    }
  }
  if (failure) throw failure;
  if (!result) throw new ResearchImageSanitizerError("executor_failed", "图片清洗没有生成回执");
  return result;
}

/** Stateless boundary suitable for direct use inside a later isolated sanitizer HTTP service. */
export function createResearchImageSanitizer(
  dependencies: ResearchImageSanitizerDependencies = {}
): ResearchImageSanitizer {
  const fixedDependencies = Object.freeze({ ...dependencies });
  return Object.freeze({
    sanitize: (input: unknown) => runSanitizer(input, fixedDependencies)
  });
}

export const researchImageSanitizer = createResearchImageSanitizer();
