import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  LocalResearchObjectStore,
  ResearchObjectValidationError,
  detectResearchObjectMime,
  researchObjectKey
} from "../src/lib/research-object-store.ts";

test("研究对象存储使用服务端内容寻址键、原子去重且可重读", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "research-object-store-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sourcePath = resolve(directory, "source.md");
  const content = Buffer.from("# 可复查标题\n\n第一段研究文本。\n", "utf8");
  await writeFile(sourcePath, content);
  const store = new LocalResearchObjectStore(resolve(directory, "objects"));
  const [first, second] = await Promise.all([
    store.putFile({ sourcePath, originalFilename: "paper.md", declaredMimeType: "text/markdown; charset=utf-8" }),
    store.putFile({ sourcePath, originalFilename: "paper.md", declaredMimeType: "text/markdown" })
  ]);
  const expectedHash = createHash("sha256").update(content).digest("hex");
  assert.equal(first.sha256, expectedHash);
  assert.equal(first.objectKey, `sha256/${expectedHash.slice(0, 2)}/${expectedHash}`);
  assert.equal(second.objectKey, first.objectKey);
  assert.equal(Number(first.created) + Number(second.created), 1, "并发重复上传只能发布一个不可变对象");
  assert.deepEqual(await store.read(first.objectKey), content);
  assert.equal(await store.exists(first.objectKey), true);
});

test("prepare 不落对象目录，绑定后并发 publish 不会误删同摘要对象", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "research-object-prepare-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sourcePath = resolve(directory, "candidate.md");
  const root = resolve(directory, "objects");
  await writeFile(sourcePath, "# 事务后发布\n\n对象必须先被数据库引用。\n");
  const store = new LocalResearchObjectStore(root);
  const first = await store.prepareFile({
    sourcePath, originalFilename: "candidate.md", declaredMimeType: "text/markdown"
  });
  const second = await store.prepareFile({
    sourcePath, originalFilename: "candidate.md", declaredMimeType: "text/markdown"
  });
  await assert.rejects(access(root), (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT");
  const published = await Promise.all([first.publish(), second.publish()]);
  assert.equal(Number(published[0]!.created) + Number(published[1]!.created), 1);
  assert.deepEqual(await store.read(first.objectKey), await store.read(second.objectKey));
});

test("研究对象存储拒绝扩展名、声明 MIME 和内容 magic 不一致", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "research-object-mime-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new LocalResearchObjectStore(resolve(directory, "objects"));
  const sourcePath = resolve(directory, "fake.txt");
  await writeFile(sourcePath, Buffer.from("%PDF-1.7\nnot really text", "ascii"));
  await assert.rejects(
    store.putFile({ sourcePath, originalFilename: "fake.txt", declaredMimeType: "text/plain" }),
    (error: unknown) => error instanceof ResearchObjectValidationError && error.category === "mime_mismatch"
  );
  await assert.rejects(
    store.putFile({ sourcePath, originalFilename: "../fake.txt", declaredMimeType: "text/plain" }),
    (error: unknown) => error instanceof ResearchObjectValidationError && error.category === "invalid_filename"
  );
  const genericZip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("random.zip")]);
  assert.equal(detectResearchObjectMime(genericZip, "renamed.docx"), null, "普通 ZIP 不得冒充 DOCX");

  const largeUtf8Path = resolve(directory, "large.md");
  const largeUtf8 = Buffer.from("汉".repeat(150_000), "utf8");
  await writeFile(largeUtf8Path, largeUtf8);
  const large = await store.putFile({ sourcePath: largeUtf8Path, originalFilename: "large.md", declaredMimeType: "text/markdown" });
  assert.equal(large.byteSize, largeUtf8.length, "UTF-8 校验必须支持 sniff 边界落在多字节字符中间的大文件");

  const invalidUtf8Path = resolve(directory, "invalid.txt");
  await writeFile(invalidUtf8Path, Buffer.from([0xc3, 0x28]));
  await assert.rejects(
    store.putFile({ sourcePath: invalidUtf8Path, originalFilename: "invalid.txt", declaredMimeType: "text/plain" }),
    (error: unknown) => error instanceof ResearchObjectValidationError && error.category === "invalid_content"
  );
});

test("对象键路径穿越和符号链接不能逃逸私有持久卷", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "research-object-path-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new LocalResearchObjectStore(resolve(directory, "objects"));
  assert.throws(() => researchObjectKey("../outside"), /摘要格式无效/);
  await assert.rejects(store.read("../../etc/passwd"), /对象键格式无效/);

  const sourcePath = resolve(directory, "source.txt");
  await writeFile(sourcePath, "安全文本");
  const stored = await store.putFile({ sourcePath, originalFilename: "source.txt", declaredMimeType: "text/plain" });
  const destination = resolve(directory, "outside.txt");
  await writeFile(destination, "outside");
  const objectPath = resolve(directory, "objects", ...stored.objectKey.split("/"));
  await rm(objectPath);
  await symlink(destination, objectPath);
  await assert.rejects(store.read(stored.objectKey), (error: unknown) => (error as NodeJS.ErrnoException).code === "ELOOP");
});
