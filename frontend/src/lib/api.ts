const rawApiUrl = import.meta.env.VITE_API_URL ?? 'http://localhost:3000';
// A bare domain (no http/https) becomes a relative URL that silently
// resolves against the frontend's own origin instead of the API — this
// bit us in production, so guard against it here rather than trust every
// deploy's env var to include the scheme.
const API_URL = /^https?:\/\//.test(rawApiUrl) ? rawApiUrl : `https://${rawApiUrl}`;

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

let authToken: string | null = null;

export function setAuthToken(token: string | null) {
  authToken = token;
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }

  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, { ...options, headers });
  } catch {
    throw new ApiError(`Could not reach the API at ${API_URL} — is it running, and is VITE_API_URL correct?`, 0);
  }

  if (res.status === 204 || res.headers.get('content-length') === '0') {
    return undefined as T;
  }

  // A misconfigured VITE_API_URL (e.g. missing the scheme) can silently
  // resolve to this app's own origin, which returns the SPA's index.html
  // instead of JSON. Fail loudly here instead of letting `null` propagate
  // into components that assume real data.
  const contentType = res.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    throw new ApiError(
      `Expected JSON from ${API_URL}${path} but got "${contentType || 'an unrecognized content type'}" ` +
        `(status ${res.status}) — check that VITE_API_URL includes "https://" and points at the real API.`,
      res.status,
    );
  }

  const body = await res.json();

  if (!res.ok) {
    const message = Array.isArray(body?.message) ? body.message.join(', ') : (body?.message ?? res.statusText);
    throw new ApiError(message, res.status);
  }

  return body as T;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, data?: unknown) =>
    request<T>(path, { method: 'POST', body: data !== undefined ? JSON.stringify(data) : undefined }),
};

export { API_URL };
