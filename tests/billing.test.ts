// 2026-12-21: Razorpay demo payments (billing.service.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { billingConfig, expectedSignature, signatureValid, extendPremium, isTestKey, sqlTime, verifyPayment } from '../src/backend/services/billing.service';
import { routeAccess } from '../src/backend/middleware/auth';

test('billing config: needs both keys; price and days fall back to defaults', () => {
  assert.equal(billingConfig({}), null);
  assert.equal(billingConfig({ RAZORPAY_KEY_ID: 'rzp_test_x' }), null);
  const c = billingConfig({ RAZORPAY_KEY_ID: ' rzp_test_abc ', RAZORPAY_KEY_SECRET: 's', PREMIUM_PRICE_INR: 'x', PREMIUM_DAYS: '0' })!;
  assert.deepEqual(c, { keyId: 'rzp_test_abc', keySecret: 's', priceInr: 499, days: 30 });
  assert.equal(billingConfig({ RAZORPAY_KEY_ID: 'a', RAZORPAY_KEY_SECRET: 'b', PREMIUM_PRICE_INR: '99', PREMIUM_DAYS: '7' })!.priceInr, 99);
  assert.equal(isTestKey('rzp_test_abc'), true);
  assert.equal(isTestKey('rzp_live_abc'), false);
});

test('signature: HMAC-SHA256 of order_id|payment_id, compared in constant time', () => {
  const sig = createHmac('sha256', 'secret').update('order_ABC123|pay_XYZ789').digest('hex');
  assert.equal(expectedSignature('order_ABC123', 'pay_XYZ789', 'secret'), sig);
  assert.equal(signatureValid('order_ABC123', 'pay_XYZ789', sig, 'secret'), true);
  assert.equal(signatureValid('order_ABC123', 'pay_XYZ789', sig, 'other'), false);
  assert.equal(signatureValid('order_ABC123', 'pay_OTHER1', sig, 'secret'), false);
  assert.equal(signatureValid('order_ABC123', 'pay_XYZ789', 'short', 'secret'), false);
});

test('a bad signature is rejected before anything is read or written', async () => {
  const cfg = { keyId: 'rzp_test_a', keySecret: 'secret', priceInr: 499, days: 30 };
  await assert.rejects(verifyPayment('user_1', { orderId: 'order_ABC123', paymentId: 'pay_XYZ789', signature: 'f'.repeat(64) }, cfg),
    /signature did not match/);
});

test('premium extends from the later of now and the current end', () => {
  const now = new Date('2026-12-21T10:00:00Z');
  assert.equal(extendPremium(null, now, 30), '2027-01-20 10:00:00');
  assert.equal(extendPremium('2026-12-01 00:00:00', now, 30), '2027-01-20 10:00:00');   // ended: from now
  assert.equal(extendPremium('2027-01-10 00:00:00', now, 30), '2027-02-09 00:00:00');   // still on: stacks
  assert.equal(sqlTime(now), '2026-12-21 10:00:00');
});

test('billing routes need sign-in', () => {
  for (const [m, p] of [['GET', '/billing/status'], ['POST', '/billing/order'], ['POST', '/billing/verify']] as const) {
    assert.equal(routeAccess(m, p), 'user');
  }
});
