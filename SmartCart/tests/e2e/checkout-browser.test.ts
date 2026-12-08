import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserContext, Page } from 'playwright';
import { checkStoreBrowser, closeStoreBrowser, finishPendingLogin, holdPendingLogin, withStoreContext } from '@/lib/checkout/browser';
import { completeRamiLevyLogin, startRamiLevyLogin, transferToRamiLevy } from '@/lib/checkout/rami-levy';
import { completeShufersalLogin, loginShufersal, transferToShufersal } from '@/lib/checkout/shufersal';
import { navigateSupplier } from '@/lib/checkout/supplier-navigation';
import { STORE_CART_URLS, type ProductLink, type TransferLine } from '@/lib/checkout/types';

const products: TransferLine[] = [
  { productCode: '1001', name: 'Fixture flour', packageCount: 2 },
  { productCode: '1002', name: 'Fixture salt', packageCount: 1 }
];

function shufersalProducts(lines: TransferLine[]): ProductLink[] {
  return lines.map(line => ({ ...line, onlineCode: `P_${line.productCode}`, availableOnline: true, url: '#' }));
}

async function ramiFixture(context: BrowserContext, label: string) {
  await context.route('https://www.rami-levy.co.il/**', async route => {
    if (new URL(route.request().url()).pathname === '/api/catalog') {
      return route.fulfill({ json: { data: [{ id: 11, barcode: '1001' }, { id: 12, barcode: '1002' }] } });
    }
    await route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
      <button id="login-user">Sign in</button>
      <div class="modal-content" hidden>
        <div id="initial"><input id="email"><label>הודעת SMS</label><button id="send">שלח קוד אימות</button></div>
      </div>
      <script>
        const owner = ${JSON.stringify(label)};
        const identity = () => localStorage.getItem('fixtureOwner') === owner;
        const getters = {};
        for (const key of ['authuser/loggedInUser', 'authuser/isAuthenticated']) Object.defineProperty(getters, key, {get: identity});
        window.$nuxt = {
          $store: {getters, state: {cart: {storeId: 331}}},
          $api: {
            club: {customer: {show: async () => ({data: {user: identity(), cart: {items: JSON.parse(localStorage.getItem('fixtureCart') || '{}')}}})}},
            cart: {addLineToCart: async (_store, _club, items) => {
              localStorage.setItem('fixtureCart', JSON.stringify(Object.fromEntries(items.map(i => [i.C, Number(i.Quantity)]))));
              return {data: {status: 200, items: items.map(i => ({id: i.C, quantity: Number(i.Quantity)}))}};
            }}
          }
        };
        document.querySelector('#login-user').onclick = () => document.querySelector('.modal-content').hidden = false;
        document.querySelector('#send').onclick = () => {
          document.querySelector('#initial').outerHTML = '<input id="email_otp_code" autocomplete="one-time-code"><button id="verify">אמת קוד</button>';
          document.querySelector('#verify').onclick = () => {
            if (document.querySelector('#email_otp_code').value === '314159') localStorage.setItem('fixtureOwner', owner);
          };
        };
      </script>` });
  });
}

async function shufersalFixture(context: BrowserContext, label: string, cart: Map<string, number>) {
  await context.route('https://www.shufersal.co.il/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/online/he/login') {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
        <form id="loginForm">
          <input id="j_username"><input name="j_password" type="password"><button type="submit">Sign in</button>
        </form>
        <form id="otp" hidden><input id="smsCodeInput"><button type="submit">אישור</button></form>
        <script>
          const showOtp = event => { event.preventDefault(); document.getElementById('otp').hidden = false; };
          document.getElementById('loginForm').onsubmit = showOtp;
          document.getElementById('otp').onsubmit = event => {
            event.preventDefault();
            if (document.getElementById('smsCodeInput').value === '271828') {
              document.cookie = 'fixtureAccount=' + ${JSON.stringify(label)} + '; Secure; Path=/';
              location.href = '/online/he';
            }
          };
        </script>` });
    }
    const requestHeaders = await request.allHeaders();
    const authenticated = requestHeaders.cookie?.includes(`fixtureAccount=${label}`);
    if (url.pathname.endsWith('/cart/load')) {
      if (!authenticated) return route.fulfill({ status: 401 });
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: [...cart].map(([key, qty], index) =>
        `<article data-product-code="${key}" data-entry-number="${index}" data-entry-qty="${qty}"></article>`).join('') });
    }
    if (url.pathname.endsWith('/cart/add')) {
      if (!authenticated) return route.fulfill({ status: 401 });
      const { productCode, qty } = request.postDataJSON();
      cart.set(productCode, (cart.get(productCode) ?? 0) + Number(qty));
      return route.fulfill({ status: 200 });
    }
    if (url.pathname.endsWith('/cart/update')) {
      if (!authenticated) return route.fulfill({ status: 401 });
      const key = [...cart.keys()][Number(url.searchParams.get('entryNumber'))]!;
      const quantity = Number(url.searchParams.get('qty'));
      if (quantity) cart.set(key, quantity);
      else cart.delete(key);
      return route.fulfill({ status: 200 });
    }
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: authenticated ? '<a href="/online/he/logout">Signed in</a>' : 'Guest' });
  });
}

test('persistent Chromium runs both retailer fixture flows concurrently with isolated logins and exact cart quantities', { timeout: 45_000 }, async () => {
  try {
    assert.match((await checkStoreBrowser()).chromium, /^\d+\./u);
    const shufersalCart = new Map<string, number>();
    const username = 'fixture@example.invalid';
    const [rami, shufersal] = await Promise.all([
      holdPendingLogin('fixture-rami', username, async page => {
        await ramiFixture(page.context(), 'rami-owner');
        return startRamiLevyLogin(page, username);
      }),
      holdPendingLogin('fixture-shufersal', username, async page => {
        await shufersalFixture(page.context(), 'shufersal-owner', shufersalCart);
        return loginShufersal(page, { username, password: 'fixture-password' });
      })
    ]);
    assert.equal(rami.pending, true);
    assert.equal(shufersal.pending, true);
    await assert.rejects(finishPendingLogin('other-owner', async () => assert.fail('wrong owner accessed the page')), { code: 'STORE_CODE_EXPIRED' });
    const [rSession, sSession] = await Promise.all([
      finishPendingLogin('fixture-rami', page => completeRamiLevyLogin(page, '314159')),
      finishPendingLogin('fixture-shufersal', page => completeShufersalLogin(page, '271828'))
    ]);
    assert.equal(rSession.state.cookies.some(cookie => cookie.name === 'fixtureAccount'), false);
    assert.equal(sSession.state.origins.some(entry => entry.origin.includes('rami-levy')), false);
    await assert.rejects(finishPendingLogin('fixture-rami', async () => assert.fail('OTP context reused')), { code: 'STORE_CODE_EXPIRED' });

    const revised = [{ ...products[0]!, packageCount: 4 }];
    await Promise.all([
      withStoreContext('fixture-rami', rSession.state, async page => {
        await ramiFixture(page.context(), 'rami-owner');
        const first = await transferToRamiLevy(page, products, 331);
        assert.deepEqual(first.lines.map(line => line.status), ['ADDED', 'ADDED']);
        const update = await transferToRamiLevy(page, revised, 331, { managed: first.managed });
        assert.equal(update.removed, 1);
        assert.deepEqual(update.managed, { '11': { productCode: '1001', quantity: 4 } });
        assert.equal((await page.goto(STORE_CART_URLS.rami_levy))?.status(), 200);
        assert.equal(await page.evaluate(() => localStorage.getItem('fixtureOwner')), 'rami-owner');
      }),
      withStoreContext('fixture-shufersal', sSession.state, async page => {
        await shufersalFixture(page.context(), 'shufersal-owner', shufersalCart);
        const first = await transferToShufersal(page, shufersalProducts(products));
        assert.deepEqual(first.lines.map(line => line.status), ['ADDED', 'ADDED']);
        const update = await transferToShufersal(page, shufersalProducts(revised), { managed: first.managed });
        assert.equal(update.removed, 1);
        assert.deepEqual([...shufersalCart], [['P_1001', 4]]);
        await page.goto(STORE_CART_URLS.shufersal);
        assert.equal(await page.getByText('Signed in').isVisible(), true);
      })
    ]);
  } finally {
    await closeStoreBrowser();
  }
});

test('retailer denial and throttling are classified without retrying the response', { timeout: 20_000 }, async () => {
  try {
    await withStoreContext('fixture-denial', undefined, async (page: Page) => {
      const url = 'https://www.shufersal.co.il/online/he/login';
      const restrictions = [
        { status: 403, body: 'Access denied', code: 'STORE_ACCESS_DENIED' },
        { status: 403, body: 'Not available outside Israel', code: 'STORE_GEOGRAPHIC_RESTRICTION' },
        { status: 429, body: 'Slow down', code: 'STORE_RATE_LIMITED' },
        { status: 503, body: 'Security check', code: 'STORE_SECURITY_CHALLENGE', headers: { 'cf-mitigated': 'challenge' } }
      ];
      for (const { status, body, code, headers } of restrictions) {
        let hits = 0;
        await page.route(url, async route => {
          hits++;
          await route.fulfill({ status, body, ...(headers ? { headers } : {}) });
        });
        await assert.rejects(navigateSupplier(page, 'shufersal', url), { code });
        assert.equal(hits, 1);
        await page.unroute(url);
      }
    });
  } finally {
    await closeStoreBrowser();
  }
});
