export interface AuthUser {
  id: string;
  role: 'customer' | 'restaurant' | 'rider' | 'admin';
  name: string;
  email: string;
  isDemo?: boolean;
}

export interface ApiErrorEnvelope {
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
  };
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit & { token?: string | null } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string> | undefined),
  };
  if (options.token) {
    headers.authorization = `Bearer ${options.token}`;
  }
  if (options.body && !headers['content-type']) {
    headers['content-type'] = 'application/json';
  }

  const res = await fetch(path, { ...options, headers });
  const text = await res.text();
  let parsed: unknown = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = {};
  }

  if (!res.ok) {
    const err = parsed as ApiErrorEnvelope;
    throw new Error(err.error?.message || `Request failed (${res.status})`);
  }
  return parsed as T;
}

export function connectSse(
  url: string,
  handlers: Record<string, (data: unknown) => void>,
): () => void {
  const es = new EventSource(url);
  for (const [event, handler] of Object.entries(handlers)) {
    es.addEventListener(event, (ev) => {
      try {
        handler(JSON.parse((ev as MessageEvent).data));
      } catch {
        // Ignore malformed frame
      }
    });
  }
  return () => es.close();
}
