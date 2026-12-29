import { useEffect, useState } from 'react';
import { api } from './client';
import type { NightProfile, QuizSchemaResponse } from './types';

const CACHE_KEY = 'orient_sleep_schema_cache';

export function loadCachedSchema(): QuizSchemaResponse | null {
  try {
    const raw = sessionStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<QuizSchemaResponse> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.total_steps !== 'number' ||
      parsed.total_steps <= 0 ||
      !parsed.q1 ||
      !Array.isArray(parsed.q1.options) ||
      !parsed.q2_branches ||
      typeof parsed.q2_branches !== 'object' ||
      !Array.isArray(parsed.shared_questions) ||
      !Array.isArray(parsed.night_profiles)
    ) {
      return null;
    }
    return parsed as QuizSchemaResponse;
  } catch {
    return null;
  }
}

export function saveCachedSchema(schema: QuizSchemaResponse): void {
  try {
    sessionStorage.setItem(CACHE_KEY, JSON.stringify(schema));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

/** The engine's profile for these answers. Every surface about the visitor's night reads this. */
export function nightProfileFor(
  schema: QuizSchemaResponse | null,
  answers: Record<number, number>
): NightProfile | null {
  return schema?.night_profiles?.[answers[0] ?? -1]?.[answers[1] ?? -1] ?? null;
}

/** Null while loading. The result page can be reached without the quiz having cached the schema. */
export function useNightProfile(answers: Record<number, number> | null): NightProfile | null {
  const [schema, setSchema] = useState(loadCachedSchema);
  const needed = answers !== null && schema === null;

  useEffect(() => {
    if (!needed) return;
    let cancelled = false;
    api
      .getQuizSchema()
      .then((loaded) => {
        saveCachedSchema(loaded);
        if (!cancelled) setSchema(loaded);
      })
      .catch(() => {
        // The written summary still stands without the map
      });
    return () => {
      cancelled = true;
    };
  }, [needed]);

  return answers ? nightProfileFor(schema, answers) : null;
}
