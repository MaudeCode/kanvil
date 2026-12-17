const sensitiveParamNames = new Set([
  "code",
  "state",
  "token",
  "ott",
  "otp",
  "challenge",
  "access_token",
  "refresh_token",
  "id_token",
  "client_secret",
  "api_key",
  "apikey",
  "secret",
  "email",
]);

const sensitiveKeyPattern =
  /(?:secret|token|password|cookie|authorization|api[-_]?key|otp|code|email|session|challenge)/i;

const emailPattern = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const bearerPattern = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const resendKeyPattern = /\bre_[A-Za-z0-9_-]{8,}\b/g;
const sixDigitOtpPattern = /\b\d{6}\b/g;
const querySecretPattern =
  /([?&](?:code|state|token|ott|otp|challenge|access_token|refresh_token|id_token|client_secret|email)=)[^&#\s]+/gi;

export function redactSensitiveText(input: string): string {
  return input
    .replace(resendKeyPattern, "[redacted-key]")
    .replace(bearerPattern, "$1[redacted]")
    .replace(querySecretPattern, "$1[redacted]")
    .replace(emailPattern, "[redacted-email]")
    .replace(sixDigitOtpPattern, "[redacted-code]");
}

export function redactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (sensitiveParamNames.has(key.toLowerCase())) {
        parsed.searchParams.set(key, "[redacted]");
      }
    }
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
    }
    return parsed.toString();
  } catch {
    return redactSensitiveText(rawUrl);
  }
}

export function redactLogValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[redacted]";
  if (typeof value === "string") return redactSensitiveText(value);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveText(value.message),
    };
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactLogValue(entry, depth + 1));
  }
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    output[key] = sensitiveKeyPattern.test(key) ? "[redacted]" : redactLogValue(entry, depth + 1);
  }
  return output;
}
