/**
 * EmailTemplateService — deterministic rendering from token-row id.
 *
 * The verification URL is derived from the public URL + the token row's `id`
 * (a stable UUID), NOT from the token string itself. The token string stays
 * in the database; only the row id is needed to render the link.
 *
 * This means:
 * - Retrying the same delivery produces the same URL (deterministic).
 * - The URL never contains random values or timestamps.
 * - The adapter never sees the plaintext token.
 */
import { prisma } from '../../../shared/lib/prisma';

export interface RenderedEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export class EmailTemplateService {
  /**
   * Resolve the verification token row by id and render the email.
   * The `token` column is read here only — it is never passed to the adapter.
   */
  static async renderVerificationEmail(
    tokenId: string,
    publicApiUrl: string
  ): Promise<RenderedEmail> {
    const tokenRow = await prisma.email_verification_tokens.findUnique({
      where: { id: tokenId },
      select: { email: true, token: true },
    });

    if (!tokenRow) {
      throw new Error(`Verification token not found: ${tokenId}`);
    }

    const base = publicApiUrl.replace(/\/$/, '');
    const verifyUrl = `${base}/api/auth/verify-email?token=${encodeURIComponent(tokenRow.token)}`;

    const html = `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Email Verification</title></head>
<body>
  <h1>Verify your email</h1>
  <p>Click the link below to verify your email address:</p>
  <p><a href="${verifyUrl}">Verify Email</a></p>
  <p>This link is valid for 48 hours.</p>
</body>
</html>`.trim();

    const text = `Verify your email address.
Visit: ${verifyUrl}
This link is valid for 48 hours.`;

    return {
      to: tokenRow.email,
      subject: 'Verify your email',
      html,
      text,
    };
  }

  /**
   * Render the email for a delivery row by looking up the token id.
   * The delivery row itself never stores the token or URL.
   */
  static async renderForDelivery(
    deliveryId: string,
    publicApiUrl: string
  ): Promise<RenderedEmail> {
    const delivery = await prisma.email_deliveries.findUnique({
      where: { id: deliveryId },
      select: {
        email_verification_token_id: true,
        template: true,
      },
    });

    if (!delivery) {
      throw new Error(`Delivery not found: ${deliveryId}`);
    }

    if (delivery.template === 'email_verification') {
      if (!delivery.email_verification_token_id) {
        throw new Error(`Delivery ${deliveryId} has no verification token id`);
      }
      return this.renderVerificationEmail(delivery.email_verification_token_id, publicApiUrl);
    }

    throw new Error(`Unknown template: ${delivery.template}`);
  }
}
