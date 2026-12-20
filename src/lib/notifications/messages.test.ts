import { describe, expect, it, vi } from "vitest";
import { sendReminderEmail } from "./messages";

const email = { subject: "Reviews due", text: "You have reviews due.", html: "<p>You have reviews due.</p>" };
const unsubscribeUrl = "https://learn.example/api/notifications/unsubscribe?token=t";

describe("reminder email transport", () => {
  it("asks sendmail to add DKIM-signed one-click unsubscribe headers", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      void input; void init;
      return new Response("{}", { status: 202 });
    });
    await sendReminderEmail("learner@example.com", email, unsubscribeUrl, {
      environment: { SENDMAIL_URL: "http://172.30.0.1:10025", SENDMAIL_TOKEN: "send-token" },
      fetcher,
    });
    const body = JSON.parse(String(fetcher.mock.calls[0]![1]?.body)) as Record<string, unknown>;
    expect(body).toEqual({ to: "learner@example.com", subject: "Reviews due", text: "You have reviews due.", listUnsubscribe: unsubscribeUrl });
  });

  it("keeps sending RFC 8058 headers through Resend", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      void input; void init;
      return new Response(null, { status: 200 });
    });
    await sendReminderEmail("learner@example.com", email, unsubscribeUrl, {
      environment: { RESEND_API_KEY: "key", AUTH_EMAIL_FROM: "EduLoop <accounts@learn.example>" },
      fetcher,
    });
    const body = JSON.parse(String(fetcher.mock.calls[0]![1]?.body)) as { headers: Record<string, string> };
    expect(body.headers).toEqual({ "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
  });
});
