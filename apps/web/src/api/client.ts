import type { QuizSchemaResponse } from './types';

/** `message` is always one of our own sentences, safe to show. Branch on `status` or `code`. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null = null) {
    super(message);
  }
}

const NO_CONNECTION = 'No connection. Try again.';

function messageFor(status: number): string {
  if (status === 404) return 'Not found.';
  if (status === 429) return 'Too many tries. Wait a moment.';
  if (status === 503) return 'Not available right now. Try again later.';
  return 'The server had a problem. Try again.';
}

/** Server wording stays out of the page: only the machine-readable code is kept. */
export async function apiError(res: Response): Promise<ApiError> {
  const body: unknown = await res.json().catch(() => null);
  const code = body && typeof body === 'object' ? (body as { code?: unknown }).code : null;
  return new ApiError(messageFor(res.status), res.status, typeof code === 'string' ? code : null);
}

/** A sentence for the screen. Browser wording such as "Failed to fetch" never gets through. */
export function errorText(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message;
  return err instanceof TypeError ? NO_CONNECTION : fallback;
}

async function fetchJson<T>(path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path);
  } catch {
    throw new ApiError(NO_CONNECTION, 0);
  }
  if (!res.ok) throw await apiError(res);
  try {
    return (await res.json()) as T;
  } catch {
    throw new ApiError(messageFor(500), res.status);
  }
}

export const api = {
  getQuizSchema: () => fetchJson<QuizSchemaResponse>('/api/quiz/schema'),
};
