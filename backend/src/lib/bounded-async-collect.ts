export const DEFAULT_BOUNDED_ASYNC_CONCURRENCY = 4;

export interface BoundedAsyncCollectOptions {
  concurrency?: number;
  limit: number;
}

function nonNegativeSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
  return value;
}

/**
 * Inspects input in bounded windows and collects non-null matches in input
 * order. Once a completed window reaches the requested limit, no later window
 * is started. Errors from every started inspection are deliberately propagated.
 */
export async function collectAsyncMatchesInOrder<T, Result>(
  values: readonly T[],
  options: BoundedAsyncCollectOptions,
  inspect: (value: T, index: number) => Promise<Result | null>
): Promise<Result[]> {
  const limit = nonNegativeSafeInteger(options.limit, "limit");
  const concurrency = nonNegativeSafeInteger(
    options.concurrency ?? DEFAULT_BOUNDED_ASYNC_CONCURRENCY,
    "concurrency"
  );
  if (concurrency === 0) throw new RangeError("concurrency must be greater than zero");
  if (limit === 0 || values.length === 0) return [];

  const matches: Result[] = [];
  for (let offset = 0; offset < values.length; offset += concurrency) {
    const window = values.slice(offset, offset + concurrency);
    const inspected = await Promise.all(window.map((value, index) => inspect(value, offset + index)));
    for (const result of inspected) {
      if (result === null) continue;
      matches.push(result);
      if (matches.length === limit) return matches;
    }
  }
  return matches;
}
