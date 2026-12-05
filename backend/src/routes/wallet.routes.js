import { Router } from 'express';
import express from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { uploadLimiter } from '../middleware/rateLimiters.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import * as wallet from '../controllers/wallet.controller.js';

export const router = Router();

// Top-up accepts EITHER:
//   - application/json body  { amount, referenceId }
//   - image/{jpeg,png,webp}  body with fields in the query string,
//     plus an image attached as raw bytes (payment screenshot).
//
// Both content types funnel into wallet.topup, which validates the
// fields in the service layer (instead of wiring two zod schemas on
// the same path). uploadLimiter only kicks in for the image variant.
const topupImageBody = express.raw({
  type: ['image/jpeg', 'image/png', 'image/webp'],
  limit: '5mb',
});
router.post(
  '/topup',
  requireAuth,
  uploadLimiter,
  topupImageBody,
  asyncHandler(wallet.topup),
);

// Razorpay top-up flow:
//   1) POST /wallet/order  → server creates a Razorpay order, returns
//      orderId + keyId for the browser to launch checkout with.
//   2) POST /wallet/verify → browser posts the signed payment payload
//      back, server verifies HMAC + credits the wallet atomically.
const orderSchema = z.object({
  body: z.object({
    amount: z.number().positive(),
  }),
});
const verifySchema = z.object({
  body: z.object({
    walletRequestId: z.string().min(1),
    razorpayOrderId: z.string().min(1),
    razorpayPaymentId: z.string().min(1),
    razorpaySignature: z.string().min(1),
  }),
});
router.post('/order', requireAuth, validate(orderSchema), asyncHandler(wallet.createOrder));
router.post('/verify', requireAuth, validate(verifySchema), asyncHandler(wallet.verifyOrder));

// Cashfree top-up flow:
//   1) POST /wallet/cashfree/order  → server creates a Cashfree order,
//      returns a payment_session_id for the browser SDK.
//   2) POST /wallet/cashfree/verify → browser confirms after the
//      checkout modal closes; server GETs the order + credits.
const cashfreeOrderSchema = z.object({
  body: z.object({ amount: z.number().positive() }),
});
const cashfreeVerifySchema = z.object({
  body: z.object({ walletRequestId: z.string().min(1) }),
});
router.post('/cashfree/order', requireAuth, validate(cashfreeOrderSchema), asyncHandler(wallet.createCashfreeOrder));
router.post('/cashfree/verify', requireAuth, validate(cashfreeVerifySchema), asyncHandler(wallet.verifyCashfreeOrder));

// UPI QR (self-hosted gateway, env.UPI_GATEWAY_URL):
//   1) POST /wallet/upi/order  → QR for the exact amount to pay.
//   2) POST /wallet/upi/verify → browser polls every few seconds; the
//      server asks the gateway and credits once the bank alert matched.
const upiQrOrderSchema = z.object({
  body: z.object({ amount: z.number().int().positive() }),
});
const upiQrVerifySchema = z.object({
  body: z.object({ walletRequestId: z.string().min(1) }),
});
router.post('/upi/order', requireAuth, validate(upiQrOrderSchema), asyncHandler(wallet.createUpiQrOrder));
router.post('/upi/verify', requireAuth, validate(upiQrVerifySchema), asyncHandler(wallet.verifyUpiQrOrder));

// UPI Collect (S2S): user enters their UPI ID or phone, server pushes a
// "collect" request via Razorpay so the user gets a prompt inside their
// UPI app. /poll-status is hit by the browser every few seconds while
// waiting for the user to approve.
const upiSchema = z.object({
  body: z.object({
    amount: z.number().positive(),
    vpa: z.string().min(2).max(120),
    phone: z.string().max(20).optional(),
  }),
});
router.post('/upi-collect', requireAuth, validate(upiSchema), asyncHandler(wallet.upiCollect));
router.get('/poll-status', requireAuth, asyncHandler(wallet.pollStatus));

// Withdraw: raw image bytes in body + amount/upiId in query string.
// Same shape as POST /media/upload so the frontend can reuse the
// established direct-upload pattern.
const qrBody = express.raw({
  type: ['image/jpeg', 'image/png', 'image/webp'],
  limit: '5mb',
});
router.post('/withdraw', requireAuth, uploadLimiter, qrBody, asyncHandler(wallet.withdraw));

router.get('/requests', requireAuth, asyncHandler(wallet.myRequests));
router.get('/referral-payouts', requireAuth, asyncHandler(wallet.myReferralPayouts));
// Public-but-auth'd: returns one random active payment QR for the
// topup page to display. Picks a fresh one on every page load.
router.get('/payment-qr', requireAuth, asyncHandler(wallet.paymentQr));
// Public-but-auth'd: returns the admin-controlled payment-config the
// Add-credits modal needs to know which payment tabs to render
// (currently just `razorpayEnabled`). Cheap — one Mongo read.
router.get('/payment-config', requireAuth, asyncHandler(wallet.paymentConfig));

// Razorpay webhook — Razorpay's dashboard hits this URL when a
// payment is captured / fails. NO auth (Razorpay can't authenticate
// as a user); HMAC signature verification inside the controller is
// the gate. Raw body bytes are required for the signature to match
// — preserved by app.js's express.json `verify` hook on req.rawBody.
router.post('/razorpay/webhook', asyncHandler(wallet.razorpayWebhook));

// Cashfree webhook — Cashfree's dashboard hits this when a payment
// succeeds / fails. NO auth; the `x-webhook-signature` HMAC check
// inside the controller is the gate. Needs the raw body bytes,
// preserved by app.js's express.json `verify` hook on req.rawBody.
router.post('/cashfree/webhook', asyncHandler(wallet.cashfreeWebhook));
