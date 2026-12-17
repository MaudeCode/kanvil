import { redactSensitiveText } from "./redaction";

export interface CommunityMailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  idempotencyKey?: string;
  headers?: Readonly<Record<string, string>>;
}

export interface CommunityMailAdapter {
  readonly id: string;
  send(message: CommunityMailMessage): Promise<void>;
}

export interface CommunityMailDeliveryErrorOptions {
  readonly status?: number | undefined;
  readonly retryable?: boolean | undefined;
  readonly timedOut?: boolean | undefined;
}

export function isRetryableMailStatus(status: number | undefined): boolean {
  if (status === undefined) return true;
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export class CommunityMailDeliveryError extends Error {
  readonly status?: number;
  readonly retryable: boolean;
  readonly timedOut: boolean;

  constructor(message: string, statusOrOptions?: number | CommunityMailDeliveryErrorOptions) {
    super(redactSensitiveText(message));
    this.name = "CommunityMailDeliveryError";
    const options: CommunityMailDeliveryErrorOptions =
      typeof statusOrOptions === "number" ? { status: statusOrOptions } : (statusOrOptions ?? {});
    if (options.status !== undefined) this.status = options.status;
    this.timedOut = options.timedOut === true;
    this.retryable =
      options.retryable !== undefined
        ? options.retryable
        : this.timedOut || isRetryableMailStatus(options.status);
  }
}

export interface ResendMailAdapterOptions {
  apiKey: string;
  from: string;
  apiUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const defaultResendApiUrl = "https://api.resend.com/emails";
export const DEFAULT_RESEND_TIMEOUT_MS = 15_000;

export function createResendMailAdapter(options: ResendMailAdapterOptions): CommunityMailAdapter {
  const apiKey = options.apiKey.trim();
  const from = options.from.trim();
  const apiUrl = (options.apiUrl ?? defaultResendApiUrl).trim();
  const timeoutMs = options.timeoutMs ?? DEFAULT_RESEND_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    id: "resend",
    async send(message) {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);

      let response: Response;
      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        };
        if (message.idempotencyKey && message.idempotencyKey.trim().length > 0) {
          headers["Idempotency-Key"] = message.idempotencyKey.trim();
        }
        response = await fetchImpl(apiUrl, {
          method: "POST",
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            from,
            to: [message.to],
            subject: message.subject,
            text: message.text,
            ...(message.html ? { html: message.html } : {}),
            ...(message.headers && Object.keys(message.headers).length > 0
              ? { headers: { ...message.headers } }
              : {}),
          }),
        });
      } catch {
        if (timedOut) {
          throw new CommunityMailDeliveryError("Email delivery provider timed out", {
            retryable: true,
            timedOut: true,
          });
        }
        throw new CommunityMailDeliveryError("Email delivery provider could not be reached", {
          retryable: true,
        });
      } finally {
        clearTimeout(timer);
      }

      if (!response.ok) {
        throw new CommunityMailDeliveryError(
          `Email delivery failed with status ${response.status}`,
          {
            status: response.status,
            retryable: isRetryableMailStatus(response.status),
          },
        );
      }
    },
  };
}
