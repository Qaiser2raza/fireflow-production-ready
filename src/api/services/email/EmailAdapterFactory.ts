/**
 * EmailAdapterFactory — selects the correct adapter based on config.
 *
 * EMAIL_PROVIDER=smtp  → SmtpEmailAdapter (production)
 * EMAIL_PROVIDER=capture → CaptureEmailAdapter (dev/test)
 * unset → capture in dev/test, error in production
 */
import type { EmailPort } from './EmailPort';
import { SmtpEmailAdapter } from './SmtpEmailAdapter';
import { CaptureEmailAdapter } from './CaptureEmailAdapter';
import { config } from '../../../config/env';
import { getEmailProvider } from '../../../config/env';

let _instance: EmailPort | null = null;

export function getEmailAdapter(): EmailPort {
  if (_instance) return _instance;

  const provider = getEmailProvider();

  if (provider === 'smtp') {
    _instance = new SmtpEmailAdapter();
  } else if (provider === 'capture') {
    _instance = new CaptureEmailAdapter();
  } else if (!provider && config.NODE_ENV !== 'production') {
    // Default to capture in dev/test when EMAIL_PROVIDER is unset.
    _instance = new CaptureEmailAdapter();
  } else {
    throw new Error(
      `No EMAIL_PROVIDER configured. Set EMAIL_PROVIDER=smtp or EMAIL_PROVIDER=capture. ` +
      `Capture is only allowed in development/test.`
    );
  }

  return _instance;
}

export function resetEmailAdapter(): void {
  _instance = null;
}

export function getEmailAdapterForTest(): EmailPort | null {
  return _instance;
}
