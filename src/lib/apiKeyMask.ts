/**
 * Server-side masking for third-party API keys stored in api_keys.
 *
 * The full key is only ever needed by server code that calls the provider.
 * Anything sent to a browser (admin pages, admin API responses) gets this
 * masked form, so a stolen admin session or a logged response can't leak a
 * usable key. To change a key, an admin enters a new value.
 */
export function maskApiKey(value: string | null | undefined): string {
  const k = value ?? '';
  if (k.length <= 12) return '••••••••';
  return `${k.slice(0, 4)}••••••••${k.slice(-4)}`;
}

export function withMaskedKey<T extends { key_value?: string | null }>(row: T): T {
  return { ...row, key_value: maskApiKey(row.key_value) };
}
