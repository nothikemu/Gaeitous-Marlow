// Redaction for anything that reaches logs, status output, audit records or model-visible tool results.

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\b(?:ak|ck|oak)_[A-Za-z0-9_-]{12,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  /\b(?:AC|SK)[0-9a-f]{32}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "[redacted]");
  for (const [name, value] of Object.entries(process.env)) {
    if (value && value.length >= 8 && /(KEY|TOKEN|SECRET|PASSWORD)/i.test(name)) {
      out = out.split(value).join("[redacted]");
    }
  }
  return out;
}

export function maskPhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  return digits.length < 4 ? "(not set)" : `***${digits.slice(-4)}`;
}

/** For log lines and audit details: secrets and phone numbers removed, length bounded. */
export function sanitize(text: string, max = 300): string {
  const out = redactSecrets(text).replace(/\+\d{7,15}/g, (n) => maskPhone(n));
  return out.length > max ? `${out.slice(0, max)}…` : out;
}

export function errorText(error: unknown): string {
  return sanitize(error instanceof Error ? error.message : String(error));
}

/** Strips terminal control sequences from untrusted text before it is displayed. */
export function stripControl(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}
