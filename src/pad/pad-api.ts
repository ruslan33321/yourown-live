export interface PadApiResult {
  ok?: boolean;
  error?: string;
}

export async function padFetch<T extends PadApiResult>(
  path: string,
  body?: object,
  signal?: AbortSignal,
): Promise<T & { httpStatus: number }> {
  const response = await fetch(`/cast/api/${path}`, {
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
    ...(body ? {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    } : {}),
  });
  const result = await response.json() as T;
  return { ...result, httpStatus: response.status };
}

export function makePadCommandId(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) => part.toString(36)).join('-');
}

const qrExchanges = new Map<string, Promise<PadApiResult>>();

export function exchangePadQr(pairToken: string): Promise<PadApiResult> {
  const pending = qrExchanges.get(pairToken);
  if (pending) return pending;
  const exchange = padFetch('pair/pad-qr', { pairToken, role: 'pad' }).finally(() => {
    qrExchanges.delete(pairToken);
  });
  qrExchanges.set(pairToken, exchange);
  return exchange;
}
