import { redactSensitiveText } from "./redaction";

export interface CommunityMailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface CommunityMailAdapter {
  readonly id: string;
  send(message: CommunityMailMessage): Promise<void>;
}

export class CommunityMailDeliveryError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(redactSensitiveText(message));
    this.name = "CommunityMailDeliveryError";
    if (status !== undefined) this.status = status;
  }
}

export interface ResendMailAdapterOptions {
  apiKey: string;
  from: string;
  apiUrl?: string;
  fetchImpl?: typeof fetch;
}

const defaultResendApiUrl = "https://api.resend.com/emails";

export function createResendMailAdapter(options: ResendMailAdapterOptions): CommunityMailAdapter {
  const apiKey = options.apiKey.trim();
  const from = options.from.trim();
  const apiUrl = (options.apiUrl ?? defaultResendApiUrl).trim();
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    id: "resend",
    async send(message) {
      let response: Response;
      try {
        response = await fetchImpl(apiUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            from,
            to: [message.to],
            subject: message.subject,
            text: message.text,
            ...(message.html ? { html: message.html } : {}),
          }),
        });
      } catch {
        throw new CommunityMailDeliveryError("Email delivery provider could not be reached");
      }

      if (!response.ok) {
        throw new CommunityMailDeliveryError(
          `Email delivery failed with status ${response.status}`,
          response.status,
        );
      }
    },
  };
}
