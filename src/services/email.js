import { httpError } from '../util.js';

const RESEND_ENDPOINT = 'https://api.resend.com/emails';

export function requireEmailConfiguration() {
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) {
    throw httpError(503, 'Email delivery is not configured. Please try again later.');
  }
}

export async function sendEmail({ to, subject, text, html }) {
  requireEmailConfiguration();
  let response;
  try {
    response = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM,
        to: [to],
        subject,
        text,
        html,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw httpError(502, 'The email could not be sent. Please try again later.');
  }
  if (!response.ok) {
    throw httpError(502, 'The email could not be sent. Please try again later.');
  }
}
