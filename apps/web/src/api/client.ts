import type { ConfigResponse, QuizSchemaResponse } from './types';

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `Request failed (${res.status})`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  getConfig: () => fetchJson<ConfigResponse>('/api/config'),
  getQuizSchema: () => fetchJson<QuizSchemaResponse>('/api/quiz/schema'),
};
