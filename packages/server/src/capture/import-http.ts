import { readBodyBytes } from "../gateway/read-body";

const IMPORT_REQUEST_MS = 30_000;
const MAX_IMPORT_RESPONSE_BYTES = 8 * 1024 * 1024;

interface ImportJsonOptions {
  url: string;
  fetchFn: typeof fetch;
  init?: RequestInit;
  maxBytes?: number;
  timeoutMs?: number;
  httpError: (status: number) => Error;
}

/** Keep the request cancellation armed until the bounded body has been read. */
export async function fetchImportJson<T>(
  o: ImportJsonOptions,
): Promise<{ body: T; bytes: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), o.timeoutMs ?? IMPORT_REQUEST_MS);
  try {
    const response = await o.fetchFn(o.url, { ...o.init, signal: controller.signal });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw o.httpError(response.status);
    }
    const bytes = await readBodyBytes(response, o.maxBytes ?? MAX_IMPORT_RESPONSE_BYTES);
    return { body: JSON.parse(new TextDecoder().decode(bytes)) as T, bytes: bytes.byteLength };
  } catch (error) {
    if (controller.signal.aborted) throw new Error("import response timed out");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

interface PaginationLimits {
  maxPages: number;
  maxRecords: number;
  maxBytes: number;
}

/** Bound the whole import, not just each page. Fail rather than return partial data. */
export class ReadwiseImportBudget {
  private pages = 0;
  private records = 0;
  private bytes = 0;
  private readonly cursors = new Set<string>();
  private readonly deadline = performance.now() + 300_000;

  constructor(
    private readonly limits: PaginationLimits = {
      maxPages: 100,
      maxRecords: 50_000,
      maxBytes: 64 * 1024 * 1024,
    },
  ) {}

  nextRequest(): { maxBytes: number; timeoutMs: number } {
    if (this.pages >= this.limits.maxPages) throw new Error("Readwise import page limit exceeded");
    if (this.records >= this.limits.maxRecords)
      throw new Error("Readwise import record limit exceeded");
    const remaining = this.limits.maxBytes - this.bytes;
    if (remaining <= 0) throw new Error("Readwise import byte budget exceeded");
    const time = this.deadline - performance.now();
    if (time <= 0) throw new Error("Readwise import timed out");
    return {
      maxBytes: Math.min(MAX_IMPORT_RESPONSE_BYTES, remaining),
      timeoutMs: Math.min(IMPORT_REQUEST_MS, Math.ceil(time)),
    };
  }

  acceptPage(bytes: number, records: number, cursor: string | null): void {
    this.pages++;
    this.bytes += bytes;
    this.records += records;
    if (this.pages > this.limits.maxPages) throw new Error("Readwise import page limit exceeded");
    if (this.records > this.limits.maxRecords)
      throw new Error("Readwise import record limit exceeded");
    if (this.bytes > this.limits.maxBytes) throw new Error("Readwise import byte budget exceeded");
    if (performance.now() > this.deadline) throw new Error("Readwise import timed out");
    if (cursor) {
      if (this.cursors.has(cursor)) throw new Error("Readwise import returned a repeated cursor");
      this.cursors.add(cursor);
      this.nextRequest();
    }
  }
}
