import * as walletService from '../services/wallet.service.js';
import * as paymentQrService from '../services/paymentQr.service.js';

/**
 * Top-up flow accepts EITHER:
 *   - JSON body { amount, referenceId }
 *   - Raw image bytes (jpeg/png/webp) with the same fields in the
 *     query string — same shape as /wallet/withdraw and /media/upload.
 *
 * The route is mounted twice in wallet.routes.js so each variant gets
 * the right body parser; this handler just normalises both into the
 * service call.
 */
export async function topup(req, res) {
  const isImageUpload =
    req.is('image/jpeg') || req.is('image/png') || req.is('image/webp');

  const fields = isImageUpload
    ? {
        amount: Number(req.query.amount),
        referenceId: req.query.referenceId,
      }
    : {
        amount: req.body?.amount,
        referenceId: req.body?.referenceId,
      };

  res.json(
    await walletService.createTopupRequest(
      req.user.id,
      fields,
      isImageUpload ? req.body : null,
      isImageUpload ? req.headers['content-type'] || null : null,
    ),
  );
}

/**
 * The QR screenshot is sent as the raw request body (express.raw) and
 * the textual fields ride along as query params. This matches the
 * existing /media/upload pattern and keeps the upload as a single round
 * trip with no multipart parsing.
 */
export async function withdraw(req, res) {
  const { amount, upiId, source } = req.query;
  const contentType = req.headers['content-type'] || '';
  res.json(
    await walletService.createWithdrawRequest(
      req.user.id,
      { amount: Number(amount), upiId, source },
      req.body, // raw Buffer thanks to express.raw
      contentType,
    ),
  );
}

export async function myRequests(req, res) {
  res.json(await walletService.listMyRequests(req.user.id));
}

export async function paymentQr(_req, res) {
  res.json(await paymentQrService.pickRandomActiveQr());
}

export async function myReferralPayouts(req, res) {
  const { cursor, limit, direction } = req.query || {};
  res.json(
    await walletService.listMyReferralPayouts(req.user.id, {
      cursor,
      limit: limit ? Number(limit) : undefined,
      direction: direction === 'sent' ? 'sent' : 'received',
    }),
  );
}

export async function createOrder(req, res) {
  res.json(
    await walletService.createRazorpayOrder(req.user.id, {
      amount: Number(req.body?.amount),
    }),
  );
}

export async function verifyOrder(req, res) {
  res.json(
    await walletService.verifyRazorpayPayment(req.user.id, {
      walletRequestId: req.body?.walletRequestId,
      razorpayOrderId: req.body?.razorpayOrderId,
      razorpayPaymentId: req.body?.razorpayPaymentId,
      razorpaySignature: req.body?.razorpaySignature,
    }),
  );
}

export async function upiCollect(req, res) {
  res.json(
    await walletService.createUpiCollect(req.user.id, {
      amount: Number(req.body?.amount),
      vpa: req.body?.vpa,
      phone: req.body?.phone,
    }),
  );
}

export async function pollStatus(req, res) {
  const { walletRequestId } = req.query;
  res.json(await walletService.pollWalletRequestStatus(req.user.id, walletRequestId));
}

/**
 * Razorpay server-to-server webhook. No auth — the route is gated
 * by HMAC signature verification inside the service. Always replies
 * 200 so Razorpay doesn't infinite-retry; the `reason` field shows
 * up in pino logs for diagnosis.
 */
export async function razorpayWebhook(req, res) {
  const result = await walletService.processRazorpayWebhook({
    rawBody: req.rawBody,
    signature: req.header('x-razorpay-signature'),
  });
  res.json(result);
}

/**
 * Cashfree top-up flow:
 *   POST /wallet/cashfree/order  → server creates a Cashfree order +
 *     pending WalletRequest, returns a `payment_session_id`.
 *   POST /wallet/cashfree/verify → browser confirms after checkout;
 *     server GETs the order and credits the wallet if PAID.
 *   POST /wallet/cashfree/webhook → server-to-server backup.
 */
export async function createCashfreeOrder(req, res) {
  res.json(
    await walletService.createCashfreeOrder(req.user.id, {
      amount: Number(req.body?.amount),
    }),
  );
}

export async function verifyCashfreeOrder(req, res) {
  res.json(
    await walletService.verifyCashfreeOrder(req.user.id, {
      walletRequestId: req.body?.walletRequestId,
    }),
  );
}

/**
 * Cashfree server-to-server webhook. No auth — gated by the
 * `x-webhook-signature` HMAC check inside the service. Always 200 so
 * Cashfree doesn't infinite-retry.
 */
export async function cashfreeWebhook(req, res) {
  const result = await walletService.processCashfreeWebhook({
    rawBody: req.rawBody,
    signature: req.header('x-webhook-signature'),
    timestamp: req.header('x-webhook-timestamp'),
  });
  res.json(result);
}

/**
 * UPI QR top-up flow (self-hosted gateway):
 *   POST /wallet/upi/order  → pending WalletRequest + QR for the exact
 *     amount (whole credits + unique paise).
 *   POST /wallet/upi/verify → browser polls; server asks the gateway
 *     and credits once the bank alert has matched.
 */
export async function createUpiQrOrder(req, res) {
  res.json(
    await walletService.createUpiQrOrder(req.user.id, {
      amount: Number(req.body?.amount),
    }),
  );
}

export async function verifyUpiQrOrder(req, res) {
  res.json(
    await walletService.verifyUpiQrOrder(req.user.id, {
      walletRequestId: req.body?.walletRequestId,
    }),
  );
}

/**
 * Lightweight config endpoint the frontend hits on the Add-credits
 * modal to decide which tabs to render — exposes the per-gateway
 * enabled flags.
 */
export async function paymentConfig(_req, res) {
  res.json({
    razorpayEnabled: await walletService.getRazorpayEnabled(),
    cashfreeEnabled: await walletService.getCashfreeEnabled(),
    upiQrEnabled: walletService.getUpiQrEnabled(),
  });
}
