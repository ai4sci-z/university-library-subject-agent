export type PublicationStatus = "legacy" | "pending" | "ready" | "invalid";
export type PublicationJob = { status: string; publicationStatus?: PublicationStatus };
export type CorpusUploadInput = { projectId: number; corpusId: number; file: File };

export function publicationBlocked(job: PublicationJob): boolean {
  const status = job.publicationStatus ?? "legacy";
  return status === "pending" || status === "invalid";
}

function requestKey(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (value) => {
    const random = Math.floor(Math.random() * 16);
    return (value === "x" ? random : (random & 0x3) | 0x8).toString(16);
  });
}

async function sameFile(left: File, right: File): Promise<boolean> {
  if (left === right) return true;
  if (left.name !== right.name || left.size !== right.size || left.type !== right.type) return false;
  // Compare bounded slices on re-selection; ordinary HTTP does not require Web Crypto or a hash library.
  for (let offset = 0; offset < left.size; offset += 64 * 1024) {
    const a = new Uint8Array(await left.slice(offset, offset + 64 * 1024).arrayBuffer());
    const b = new Uint8Array(await right.slice(offset, offset + 64 * 1024).arrayBuffer());
    if (a.some((value, index) => value !== b[index])) return false;
  }
  return true;
}

export function createCorpusUploadRetryCache() {
  let attempts: (CorpusUploadInput & { key: string })[] = [];
  return {
    async get(input: CorpusUploadInput): Promise<string> {
      for (const attempt of attempts) {
        if (attempt.projectId === input.projectId && attempt.corpusId === input.corpusId && await sameFile(attempt.file, input.file)) {
          attempts = [...attempts.filter((item) => item !== attempt), attempt];
          return attempt.key;
        }
      }
      const key = requestKey();
      attempts.push({ ...input, key });
      attempts = attempts.slice(-16);
      return key;
    },
    complete(key: string) { attempts = attempts.filter((attempt) => attempt.key !== key); },
    cancelSource(projectId: number, corpusId: number, source?: { originalFilename: string; byteSize: number }) {
      // Stored filenames are normalized, and content reuse may retain an older filename.
      // Without a matching public source, retire this scope rather than replay a cancelled request.
      const matches = (attempt: CorpusUploadInput) => source !== undefined
        && attempt.file.name.normalize("NFC").trim() === source.originalFilename
        && attempt.file.size === Number(source.byteSize);
      const knownSource = attempts.some((attempt) => attempt.projectId === projectId && attempt.corpusId === corpusId && matches(attempt));
      attempts = attempts.filter((attempt) => attempt.projectId !== projectId || attempt.corpusId !== corpusId
        || (knownSource && !matches(attempt)));
    }
  };
}
