import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createResearchImageSanitizer,
  createVipsResearchImageDecoderAdapter,
  RESEARCH_IMAGE_SANITIZER_POLICY,
  RESEARCH_IMAGE_SANITIZER_VERSION,
  ResearchImageSanitizerError,
  type ResearchImageDecoderAdapter,
  type ResearchImageExecFileRequest
} from "../src/lib/research-image-sanitizer.js";

function crc32(bytes: Buffer): number {
  let crc = 0xffff_ffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb8_8320 & -(crc & 1));
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

function pngChunk(type: string, payload: Buffer): Buffer {
  const name = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(payload.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([name, payload])));
  return Buffer.concat([length, name, payload, checksum]);
}

function png(width: number, height: number, metadata = false): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    ...(metadata ? [pngChunk("tEXt", Buffer.from("GPS=31.2,121.5"))] : []),
    pngChunk("IDAT", Buffer.alloc(0)),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "image-sanitizer-test-root-"));
  await chmod(root, 0o700);
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const upload = {
  bytes: png(40, 30, true),
  originalFilename: "camera.png",
  declaredMimeType: "image/png",
  attachmentRef: "attachment:camera-1",
  pageIndex: 3
};

test("stateless sanitizer 使用 0700/0600 固定路径，成功后清理并只返回服务端铸造的 receipt", async () => {
  await withRoot(async (root) => {
    let calls = 0;
    const decoder: ResearchImageDecoderAdapter = {
      async sanitize(request) {
        calls += 1;
        assert.equal(request.timeoutMs, RESEARCH_IMAGE_SANITIZER_POLICY.timeoutMs);
        assert.equal(request.maxProcessOutputBytes, RESEARCH_IMAGE_SANITIZER_POLICY.maxProcessOutputBytes);
        assert.equal((await lstat(request.workingDirectory)).mode & 0o777, 0o700);
        const inputPath = join(request.workingDirectory, RESEARCH_IMAGE_SANITIZER_POLICY.inputFilename);
        assert.equal((await lstat(inputPath)).mode & 0o777, 0o600);
        assert.deepEqual(await readFile(inputPath), upload.bytes);
        await writeFile(join(request.workingDirectory, RESEARCH_IMAGE_SANITIZER_POLICY.outputFilename), png(40, 30), { mode: 0o600 });
        return { decoderVersion: "vips-8.fixture" };
      }
    };
    const artifact = await createResearchImageSanitizer({ decoder, temporaryRoot: root }).sanitize(upload);
    const { receipt, sanitizedBytes } = artifact;
    assert.equal(calls, 1);
    assert.equal(receipt.attachmentRef, upload.attachmentRef);
    assert.equal(receipt.pageIndex, upload.pageIndex);
    assert.equal(receipt.sanitizerVersion, RESEARCH_IMAGE_SANITIZER_VERSION);
    assert.equal(receipt.decoderVersion, "vips-8.fixture");
    assert.notEqual(receipt.attachmentSha256, receipt.sourceSha256);
    assert.deepEqual(sanitizedBytes, png(40, 30));
    assert.equal(createHash("sha256").update(sanitizedBytes).digest("hex"), receipt.attachmentSha256);
    assert.notDeepEqual(sanitizedBytes, upload.bytes, "返回值只能包含复检后的静态 PNG，不能回传 source bytes");
    assert.deepEqual(Object.keys(artifact).sort(), ["receipt", "sanitizedBytes"]);
    assert.deepEqual(await readdir(root), [], "成功路径不得残留原图或清洗输出");
  });
});

test("生产 vips adapter 只发出固定 argv，shell=false，且不继承应用密钥", async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, RESEARCH_IMAGE_SANITIZER_POLICY.inputFilename), upload.bytes, { mode: 0o600 });
    const requests: ResearchImageExecFileRequest[] = [];
    const adapter = createVipsResearchImageDecoderAdapter(async (request) => {
      requests.push(request);
      if (request.file === "vips") return { stdout: "vips-8.16.0\n", stderr: "" };
      await writeFile(join(request.options.cwd, RESEARCH_IMAGE_SANITIZER_POLICY.outputFilename), png(40, 30), { mode: 0o600 });
      return { stdout: "", stderr: "" };
    });
    const result = await adapter.sanitize({
      workingDirectory: root,
      timeoutMs: RESEARCH_IMAGE_SANITIZER_POLICY.timeoutMs,
      maxProcessOutputBytes: RESEARCH_IMAGE_SANITIZER_POLICY.maxProcessOutputBytes
    });
    assert.equal(result.decoderVersion, "vips-8.16.0");
    assert.deepEqual(requests.map((request) => request.file), ["vips", "vipsthumbnail"]);
    for (const request of requests) {
      assert.equal(request.options.shell, false);
      assert.equal(request.options.cwd, root);
      assert.equal(request.options.timeout, RESEARCH_IMAGE_SANITIZER_POLICY.timeoutMs);
      assert.equal(request.options.maxBuffer, RESEARCH_IMAGE_SANITIZER_POLICY.maxProcessOutputBytes);
      assert.deepEqual(Object.keys(request.options.env).sort(), ["HOME", "LANG", "LC_ALL", "PATH", "TMPDIR", "VIPS_CONCURRENCY"]);
      assert.equal(request.options.env.HOME, root);
      assert.equal(request.options.env.TMPDIR, root);
    }
    const conversion = requests[1]!;
    assert.equal(conversion.args[0], "source.upload");
    assert.equal(conversion.args.includes("--autorot"), false);
    assert.ok(conversion.args.includes("20000x20000>"));
    assert.ok(conversion.args.includes("sanitized.png[strip,interlace=false,compression=6]"));
    assert.equal(conversion.args.some((value) => /[;&|`$]/.test(value)), false, "argv 不得包含 shell 控制字符");
  });
});

test("超时、执行失败、危险输出和清洗复检失败均 finally 清理", async () => {
  await withRoot(async (root) => {
    const scenarios: Array<{ decoder: ResearchImageDecoderAdapter; code: string }> = [
      {
        decoder: { async sanitize() { throw new ResearchImageSanitizerError("executor_timeout", "fixture timeout"); } },
        code: "executor_timeout"
      },
      {
        decoder: { async sanitize() { throw new ResearchImageSanitizerError("executor_failed", "fixture failure"); } },
        code: "executor_failed"
      },
      {
        decoder: {
          async sanitize(request) {
            await symlink(join(request.workingDirectory, RESEARCH_IMAGE_SANITIZER_POLICY.inputFilename),
              join(request.workingDirectory, RESEARCH_IMAGE_SANITIZER_POLICY.outputFilename));
            return { decoderVersion: "vips-fixture" };
          }
        },
        code: "unsafe_output"
      },
      {
        decoder: {
          async sanitize(request) {
            await writeFile(join(request.workingDirectory, RESEARCH_IMAGE_SANITIZER_POLICY.outputFilename), upload.bytes, { mode: 0o600 });
            return { decoderVersion: "vips-fixture" };
          }
        },
        code: "metadata_not_stripped"
      }
    ];
    for (const scenario of scenarios) {
      await assert.rejects(
        createResearchImageSanitizer({ decoder: scenario.decoder, temporaryRoot: root }).sanitize(upload),
        (error: unknown) => (error as { code?: string }).code === scenario.code
      );
      assert.deepEqual(await readdir(root), [], `${scenario.code} 后不得残留工作目录`);
    }
  });
});

test("请求不能伪造 source/hash/version/path/receipt，拒绝发生在 executor 和落盘之前", async () => {
  await withRoot(async (root) => {
    let calls = 0;
    const decoder: ResearchImageDecoderAdapter = {
      async sanitize() { calls += 1; throw new Error("不应执行"); }
    };
    const sanitizer = createResearchImageSanitizer({ decoder, temporaryRoot: root });
    for (const forged of [
      { ...upload, sourceSha256: "a".repeat(64) },
      { ...upload, attachmentSha256: "b".repeat(64) },
      { ...upload, sanitizerVersion: "client-forged" },
      { ...upload, decoderVersion: "client-forged" },
      { ...upload, inputPath: "/etc/passwd" },
      { ...upload, outputPath: "/tmp/stolen.png" },
      { ...upload, attachmentRef: "../other-project" }
    ]) {
      await assert.rejects(sanitizer.sanitize(forged), (error: unknown) => error instanceof ResearchImageSanitizerError && error.code === "invalid_request");
    }
    assert.equal(calls, 0);
    assert.deepEqual(await readdir(root), [], "无效请求不得创建工作目录");
  });
});
