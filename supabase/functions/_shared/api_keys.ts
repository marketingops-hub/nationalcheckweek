/**
 * Supabase API keys inside Edge Functions, across both key generations.
 *
 * New-format keys (sb_secret_…, sb_publishable_…) reach the runtime as JSON
 * maps keyed by key name: SUPABASE_SECRET_KEYS and SUPABASE_PUBLISHABLE_KEYS.
 * The legacy plain-string SUPABASE_SERVICE_ROLE_KEY is still injected, but
 * once legacy API keys are disabled it can hold a dead value
 * (supabase/supabase#37648). So prefer the new variables and fall back to the
 * legacy one, which keeps functions working before, during and after the
 * switch.
 */

function readKeyMap(name: string): Record<string, string> {
  const raw = Deno.env.get(name);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return Object.fromEntries(
        Object.entries(parsed).filter(([, v]) => typeof v === "string" && v.length > 0),
      ) as Record<string, string>;
    }
  } catch {
    // Not JSON: ignore and fall back to the legacy variable.
  }
  return {};
}

/** The secret (service role) key to create a privileged Supabase client with. */
export function getSecretKey(): string {
  const keys = readKeyMap("SUPABASE_SECRET_KEYS");
  return keys["default"] ?? Object.values(keys)[0] ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}

/**
 * Every secret key a trusted caller might present as a bearer token: all
 * new-format secret keys plus the legacy service role key, if still set.
 * Used only for constant-time comparison in auth checks.
 */
export function getAcceptedSecretKeys(): string[] {
  const keys = Object.values(readKeyMap("SUPABASE_SECRET_KEYS"));
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) keys.push(legacy);
  return [...new Set(keys)];
}
