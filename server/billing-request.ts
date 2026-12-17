/** Outcome of reading Factory's billing limits, classified so callers can explain failures. */
export type BillingResponse =
  | { kind: "ok"; body: unknown }
  | { kind: "http"; status: number; attempts: number }
  | { kind: "timeout"; attempts: number }
  | { kind: "network"; attempts: number }
  | { kind: "invalid" };

export interface BillingRetryOptions {
  attempts?: number;
  attemptTimeoutMs?: number;
  /** Budget for every attempt and pause together; Paseo gives a plugin request 30 seconds. */
  totalTimeoutMs?: number;
  retryDelayMs?: number;
}

const DEFAULTS: Required<BillingRetryOptions> = { attempts: 3, attemptTimeoutMs: 8_000, totalTimeoutMs: 25_000, retryDelayMs: 500 };

// Some connections to the billing API stall without ever answering, so a fresh attempt usually succeeds.
function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function isTimeout(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  const name = error && typeof error === "object" && "name" in error ? String(error.name) : "";
  return name === "TimeoutError" || name === "AbortError";
}

/** GETs a billing URL, retrying timeouts, connection failures and server errors within one time budget. */
export async function requestBilling(send: typeof fetch, url: string, headers: Record<string, string>, options: BillingRetryOptions = {}): Promise<BillingResponse> {
  const { attempts, attemptTimeoutMs, totalTimeoutMs, retryDelayMs } = { ...DEFAULTS, ...options };
  const deadline = Date.now() + totalTimeoutMs;
  // An attempt shorter than this cannot realistically complete, so the budget is treated as spent.
  const shortest = Math.min(1_000, attemptTimeoutMs / 2);
  let failure: BillingResponse = { kind: "timeout", attempts: 0 };
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const remaining = deadline - Date.now();
    if (attempt > 1 && remaining < shortest) break;
    const signal = AbortSignal.timeout(Math.max(1, Math.min(attemptTimeoutMs, remaining)));
    try {
      const response = await send(url, { method: "GET", headers, redirect: "error", signal });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (!retryableStatus(response.status)) return { kind: "http", status: response.status, attempts: attempt };
        failure = { kind: "http", status: response.status, attempts: attempt };
      } else {
        const text = await response.text();
        try { return { kind: "ok", body: JSON.parse(text) }; } catch { return { kind: "invalid" }; }
      }
    } catch (error) {
      failure = { kind: isTimeout(error, signal) ? "timeout" : "network", attempts: attempt };
    }
    if (attempt < attempts && deadline - Date.now() >= retryDelayMs + shortest) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  return failure;
}
