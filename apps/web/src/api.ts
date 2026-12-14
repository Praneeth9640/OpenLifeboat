export type ApiErrorBody = { code: string; message: string; status: number };

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = data as ApiErrorBody;
    throw new Error(err.message || `Request failed (${res.status})`);
  }
  return data as T;
}
