export interface SupportConfig {
  url: string;
  label: string;
}

/**
 * Validates an external support / tip link (e.g. Buy Me a Coffee or Ko-fi).
 * Strictly requires https:// to prevent unsafe URL schemes.
 */
export function parseSafeSupportUrl(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export const DEFAULT_SUPPORT_URL = 'https://buymeacoffee.com/vocalisstudio';
export const DEFAULT_SUPPORT_LABEL = 'Buy Me a Coffee';

export function getSupportConfig(
  envOverride?: Record<string, string | undefined>
): SupportConfig | null {
  const env =
    envOverride ?? (import.meta as { env?: Record<string, string | undefined> }).env;
  const rawEnvUrl = env?.VITE_SUPPORT_URL?.trim();
  if (rawEnvUrl && /^(none|off|false)$/i.test(rawEnvUrl)) {
    return null;
  }
  const url = parseSafeSupportUrl(rawEnvUrl || DEFAULT_SUPPORT_URL);
  if (!url) return null;
  const label = env?.VITE_SUPPORT_LABEL?.trim() || DEFAULT_SUPPORT_LABEL;
  return { url, label };
}
