/**
 * EmailTemplateService — deterministic rendering from token-row id.
 *
 * The verification URL is derived from the public URL and the raw token.
 * The raw token is passed via SendOptions.rawToken (populated from the
 * delivery row's transient raw_token column) and cleared after dispatch.
 * For backward compatibility with tokens issued before the hash migration,
 * the adapter falls back to token_row.token if rawToken is not provided.
 *
 * The adapter never stores the raw token; it is only used to render the
 * email body at dispatch time.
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
   * If `rawToken` is provided (from the delivery row's transient column),
   * it is used directly. Otherwise falls back to token_row.token for
   * pre-migration tokens that still store the raw value.
   */
  static async renderVerificationEmail(
    tokenId: string,
    publicApiUrl: string,
    rawToken?: string | null
  ): Promise<RenderedEmail> {
    const tokenRow = await prisma.email_verification_tokens.findUnique({
      where: { id: tokenId },
      select: { email: true, token: true },
    });

    if (!tokenRow) {
      throw new Error(`Verification token not found: ${tokenId}`);
    }

    // Prefer the transient raw token from the delivery row; fall back to
    // the stored plaintext token for pre-migration rows.
    const token = rawToken || tokenRow.token;

    const base = publicApiUrl.replace(/\/$/, '');
    const verifyUrl = `${base}/api/auth/verify-email?token=${encodeURIComponent(token ?? '')}`;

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
   * The delivery row itself never stores the token or URL — raw_token is
   * passed through SendOptions by the dispatcher.
   */
  static async renderForDelivery(
    deliveryId: string,
    publicApiUrl: string,
    rawToken?: string | null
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
      return this.renderVerificationEmail(delivery.email_verification_token_id, publicApiUrl, rawToken);
    }

    throw new Error(`Unknown template: ${delivery.template}`);
  }
}
