import type { Page, Response } from 'playwright';
import { checkoutFailureReason, logCheckoutFailure } from '@/lib/checkout/diagnostics';
import { StoreError, type StoreRetailer } from '@/lib/checkout/types';

export const STORE_LOGIN_PAGES: Record<StoreRetailer, string> = {
  rami_levy: 'https://www.rami-levy.co.il/he',
  shufersal: 'https://www.shufersal.co.il/online/he/login'
};

export async function assertNoSupplierChallenge(page: Page, retailer: StoreRetailer): Promise<void> {
  const challenge = page.locator(
    '#challenge-running, #challenge-stage, iframe[title*="recaptcha challenge" i], iframe[title*="hcaptcha challenge" i]'
  ).filter({ visible: true }).first();
  const title = await page.title().catch(() => '');
  if (await challenge.isVisible().catch(() => false) || /^(?:just a moment|checking your browser|security challenge)/iu.test(title)) {
    logCheckoutFailure('supplier.security-challenge', undefined, { retailer });
    throw new StoreError('The retailer requires a security challenge. Contact the retailer for supported access.', 'STORE_SECURITY_CHALLENGE');
  }
}

/** Observe only the specified first-party form requests. No request or response bodies enter the log. */
export async function observeSupplierForm<T>(
  page: Page, retailer: StoreRetailer, handles: (url: URL) => boolean, task: () => Promise<T>
): Promise<T> {
  let denied: Response | undefined;
  const observe = (response: Response) => {
    if ([403, 429, 451, 503].includes(response.status()) &&
        response.request().method() === 'POST' && handles(new URL(response.url()))) denied = response;
  };
  page.on('response', observe);
  try {
    return await task();
  } finally {
    page.off('response', observe);
    if (denied) await confirmResponse(page, retailer, denied);
  }
}

async function confirmResponse(page: Page, retailer: StoreRetailer, response: Response): Promise<void> {
  const status = response.status();
  const challengeHeader = await response.headerValue('cf-mitigated');
  if (response.ok() && challengeHeader !== 'challenge') return;
  // Record only controlled values. Error pages can contain dynamic information about the request.
  logCheckoutFailure('supplier.document', undefined, { retailer, status, challenge: challengeHeader === 'challenge',
    redirected: Boolean(response.request().redirectedFrom()) });
  if (challengeHeader === 'challenge') {
    throw new StoreError('The retailer presented a web security challenge.', 'STORE_SECURITY_CHALLENGE');
  }
  if (status === 429) throw new StoreError('The retailer is limiting requests. Try again later.', 'STORE_RATE_LIMITED');
  if (status === 403 || status === 451) {
    const body = await page.locator('body').innerText({ timeout: 1_500 }).catch(() => '');
    if (/unavailable (?:in|from) your (?:country|region)|(?:blocked|restricted) in your (?:country|region)|not available outside israel|הגישה מ(?:חו״ל|חו"ל|חוץ לארץ) חסומה/iu.test(body.slice(0, 3000))) {
      throw new StoreError('The retailer reports a geographic access restriction.', 'STORE_GEOGRAPHIC_RESTRICTION');
    }
    await assertNoSupplierChallenge(page, retailer);
    throw new StoreError('The retailer refused the connection from the SmartCart checkout service.', 'STORE_ACCESS_DENIED');
  }
  throw new StoreError(`The retailer returned HTTP ${status} while loading the requested page.`, 'STORE_LOGIN_UNAVAILABLE');
}

/** Retry a safe page GET once on a transient failure. Never retry a login or cart mutation here. */
export async function navigateSupplier(page: Page, retailer: StoreRetailer, url: string): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    let response: Response | null;
    try {
      response = await page.goto(url, { waitUntil: 'commit', timeout: 15_000 });
    } catch (error) {
      const reason = checkoutFailureReason(error);
      logCheckoutFailure('supplier.navigation', error, { retailer, attempt });
      if (attempt === 1 && ['network-connection', 'timeout'].includes(reason) && !page.isClosed()) continue;
      throw new StoreError('The checkout service could not reach the retailer.', 'STORE_NETWORK_UNAVAILABLE', { cause: error });
    }
    if (!response) throw new StoreError('The retailer did not return a page.', 'STORE_NETWORK_UNAVAILABLE');
    // A 503 can be a challenge, so always classify it before considering a retry.
    try {
      await confirmResponse(page, retailer, response);
    } catch (error) {
      if (attempt === 1 && [502, 503, 504].includes(response.status()) && error instanceof StoreError
        && error.code === 'STORE_LOGIN_UNAVAILABLE') {
        await assertNoSupplierChallenge(page, retailer);
        continue;
      }
      throw error;
    }
    return response;
  }
}
