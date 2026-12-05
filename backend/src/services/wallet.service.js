import crypto from 'crypto';
import Razorpay from 'razorpay';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { nanoid } from 'nanoid';
import mongoose from 'mongoose';
import { WalletRequest } from '../models/walletRequest.model.js';
import { ReferralPayout } from '../models/referralPayout.model.js';
import { User } from '../models/user.model.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { s3, S3_BUCKET, CDN_BASE_URL } from '../config/s3.js';
import { badRequest, internal } from '../utils/HttpError.js';
import { Setting, getSetting } from '../models/setting.model.js';

const ALLOWED_QR_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_QR_BYTES = 4 * 1024 * 1024; // 4MB — QR screenshots are small

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Map a content-type to the file extension we'll use for R2 keys.
const QR_EXT_FOR = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/**
 * Upload a QR screenshot to R2 / S3 under a stable, namespaced key
 * and return the public URL we'll persist on the WalletRequest.
 *
 * Throws `internal` if the bucket isn't configured or the upload
 * itself fails — caller is responsible for surfacing that to the
 * client without leaking SDK internals.
 */
async function uploadQrToR2({ buffer, contentType, userId, prefix = 'wallet-qr' }) {
  if (!S3_BUCKET) {
    throw internal('Storage bucket is not configured on this server');
  }
  const ext = QR_EXT_FOR[contentType] || 'jpg';
  // <prefix>/<userId>/<utc-yyyymmdd>-<nanoid>.<ext>
  // Date prefix keeps R2 lists scannable; nanoid avoids collisions.
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const key = `${prefix}/${userId}/${date}-${nanoid(10)}.${ext}`;

  try {
    await s3.send(
      new PutObjectCommand({
        Bucket: S3_BUCKET,
        Key: key,
        Body: buffer,
        ContentType: contentType,
        // QR screenshots are not cache-busted, but admins shouldn't
        // need to re-fetch often. Keep it private-cacheable.
        CacheControl: 'private, max-age=86400',
      }),
    );
  } catch (err) {
    logger.error({ err, key }, 'r2 qr upload failed');
    throw internal('Failed to store QR screenshot');
  }

  const base = (CDN_BASE_URL || '').replace(/\/+$/, '');
  if (!base) {
    // No CDN configured — return an internal indicator so the caller
    // knows something is wrong; the admin endpoint will fall back to
    // serving raw bytes via the legacy qrData path if needed.
    throw internal('CDN base URL is not configured');
  }
  return `${base}/${key}`;
}

// Razorpay client. Lazy-init so the server can boot without keys (dev
// environments / staging without a payment gateway). Throws cleanly if
// someone hits a payment endpoint without keys configured.
let _razorpay = null;
function razorpayClient() {
  if (_razorpay) return _razorpay;
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    throw internal('Razorpay is not configured on this server');
  }
  _razorpay = new Razorpay({
    key_id: env.RAZORPAY_KEY_ID,
    key_secret: env.RAZORPAY_KEY_SECRET,
  });
  return _razorpay;
}

/**
 * User-initiated top-up request. The user has already paid via UPI by
 * scanning the platform QR; they paste the bank transaction reference
 * here. An admin matches it against the collection account before
 * flipping the request to `approved` and crediting the wallet.
 *
 * `referenceId` is the UPI reference (a.k.a. UTR / RRN). 12 digits
 * is the standard UPI RRN length, but we accept anything that looks
 * like a non-trivial alphanumeric identifier so banks with longer
 * reference formats also work.
 */
export async function createTopupRequest(
  userId,
  { amount, referenceId },
  screenshotBuffer = null,
  screenshotContentType = null,
) {
  const amt = round2(amount);
  if (!Number.isFinite(amt) || amt <= 0) {
    throw badRequest('Amount must be greater than zero');
  }
  if (amt > 1_000_000) {
    throw badRequest('Amount looks too high — contact support');
  }
  const ref = String(referenceId || '').trim();
  if (!ref) throw badRequest('Reference / transaction id is required');
  if (ref.length < 6 || ref.length > 64) {
    throw badRequest('Reference id should be 6–64 characters');
  }
  if (!/^[A-Za-z0-9_\-]+$/.test(ref)) {
    throw badRequest('Reference id must be letters, digits, dashes or underscores only');
  }

  // Block obvious replay: same user submitting the same reference id
  // twice (whether pending or already approved). The unique-by-user
  // check is loose enough that the admin can still see both rows if
  // needed (we surface a 409, not delete anything).
  const existing = await WalletRequest.findOne({ userId, type: 'topup', referenceId: ref });
  if (existing) {
    throw badRequest(
      `Reference ${ref} is already on file (status: ${existing.status})`,
    );
  }

  // First-payment bonus: every regular user gets 40 demo credits at
  // signup so they can try out a creator call. On their FIRST top-up,
  // we automatically tack 40 onto the amount as a thank-you for
  // converting from demo. "First" = no prior non-rejected topup
  // request exists; rejected-and-retry doesn't lose the bonus.
  const FIRST_TOPUP_BONUS = 40;
  const priorTopup = await WalletRequest.exists({
    userId,
    type: 'topup',
    status: { $ne: 'rejected' },
  });
  const isFirstTopup = !priorTopup;
  const finalAmount = isFirstTopup ? round2(amt + FIRST_TOPUP_BONUS) : amt;
  const firstPaymentNote = isFirstTopup
    ? `first-payment-bonus:+${FIRST_TOPUP_BONUS}`
    : null;

  // Payment screenshot (optional but strongly recommended). Same
  // validation rules as the withdraw QR path: jpeg/png/webp, ≤4MB.
  // Uploads go to R2 under `wallet-topup/...` so admin moderation can
  // visually verify without round-tripping bytes through Mongo.
  let screenshotUrl = null;
  if (screenshotBuffer && screenshotBuffer.length) {
    if (screenshotBuffer.length > MAX_QR_BYTES) {
      throw badRequest('Screenshot too large (max 4MB)');
    }
    if (!ALLOWED_QR_TYPES.includes(screenshotContentType)) {
      throw badRequest('Screenshot must be a JPEG, PNG, or WebP image');
    }
    screenshotUrl = await uploadQrToR2({
      buffer: screenshotBuffer,
      contentType: screenshotContentType,
      userId: String(userId),
      prefix: 'wallet-topup',
    });
  }

  const doc = await WalletRequest.create({
    userId,
    type: 'topup',
    // Persist the bumped amount so the admin sees the full sum they
    // need to credit. The user's entered value is recoverable from
    // adminNote ("first-payment-bonus:+40") if support ever needs it.
    amount: finalAmount,
    status: 'pending',
    referenceId: ref,
    qrUrl: screenshotUrl,
    qrContentType: screenshotUrl ? screenshotContentType : null,
    adminNote: firstPaymentNote,
  });
  return {
    id: String(doc._id),
    status: doc.status,
    referenceId: ref,
    qrUrl: screenshotUrl,
    enteredAmount: amt,
    bonusApplied: isFirstTopup ? FIRST_TOPUP_BONUS : 0,
    finalAmount,
  };
}

// VPA validation: accepts standard UPI handle shape `name@bank`. We
// also accept all-digit "phone-style" inputs (10–13 digits) and
// auto-suffix them with the most common provider's domain — see
// resolveVpa() below — so users who only know their phone number get
// a sensible default.
const VPA_RE = /^[\w.\-]{2,}@[\w.\-]{2,}$/;

/**
 * Resolve a user-typed identifier into a real UPI VPA. If it already
 * contains '@', trust it. If it's all digits (a phone number), append
 * '@<defaultProvider>'. The default is `paytm` because Paytm assigns
 * the user's phone as their default VPA — but in practice many users
 * will need to specify their actual provider's suffix (e.g. @ybl,
 * @okhdfcbank). The form on the frontend explains this.
 */
function resolveVpa(input, defaultProvider = 'paytm') {
  const trimmed = String(input || '').trim();
  if (!trimmed) return null;
  if (trimmed.includes('@')) {
    return VPA_RE.test(trimmed) ? trimmed : null;
  }
  // Phone-only input — keep it loose, allow optional country code.
  const digits = trimmed.replace(/[\s+\-]/g, '');
  if (!/^\d{10,13}$/.test(digits)) return null;
  return `${digits}@${defaultProvider}`;
}

/**
 * Step 1 of the Razorpay top-up flow: create an order on Razorpay's
 * side, persist a corresponding pending WalletRequest, and return the
 * minimal payload the browser needs to launch the checkout.
 *
 * `amount` is in credits (1 credit == 1 INR for now). Razorpay wants
 * paise, so we multiply by 100 before handing it off.
 */
export async function createRazorpayOrder(userId, { amount }) {
  const amt = round2(amount);
  if (!Number.isFinite(amt) || amt <= 0) {
    throw badRequest('Amount must be greater than zero');
  }
  if (amt < 1) throw badRequest('Minimum top-up is 1 credit');
  if (amt > 1_000_000) throw badRequest('Amount looks too high — contact support');

  const client = razorpayClient();
  const request = await WalletRequest.create({
    userId,
    type: 'topup',
    amount: amt,
    status: 'pending',
  });

  const order = await client.orders.create({
    amount: Math.round(amt * 100), // paise
    currency: 'INR',
    // Receipt is shown in the Razorpay dashboard — link the order back
    // to our internal request so support can cross-reference.
    receipt: `topup_${String(request._id)}`,
    notes: {
      userId: String(userId),
      walletRequestId: String(request._id),
      credits: String(amt),
    },
  });

  // Persist the Razorpay orderId on the request so verify can match
  // them later. Stored in adminNote because the schema doesn't have a
  // dedicated `gatewayOrderId` field yet — and we don't want to bump
  // the schema for a single string.
  request.adminNote = `razorpay:${order.id}`;
  await request.save();

  return {
    orderId: order.id,
    amount: order.amount,
    currency: order.currency,
    keyId: env.RAZORPAY_KEY_ID,
    walletRequestId: String(request._id),
  };
}

/**
 * Step 2 of the Razorpay top-up flow: verify the HMAC signature
 * Razorpay returned to the browser, then atomically credit the user's
 * wallet and mark the request approved.
 *
 * If the signature doesn't match (tampering / replay), reject loudly
 * and leave the wallet untouched.
 */
export async function verifyRazorpayPayment(
  userId,
  { walletRequestId, razorpayOrderId, razorpayPaymentId, razorpaySignature },
) {
  if (!walletRequestId || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
    throw badRequest('Missing payment fields');
  }

  if (!env.RAZORPAY_KEY_SECRET) {
    throw internal('Razorpay is not configured on this server');
  }

  const expected = crypto
    .createHmac('sha256', env.RAZORPAY_KEY_SECRET)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');

  // Constant-time compare to avoid timing-side-channel guesses.
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(String(razorpaySignature), 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    logger.warn(
      { userId, walletRequestId, razorpayOrderId },
      'razorpay signature mismatch',
    );
    throw badRequest('Payment signature mismatch');
  }

  const request = await WalletRequest.findOne({
    _id: walletRequestId,
    userId,
    type: 'topup',
  });
  if (!request) throw badRequest('Wallet request not found');
  if (request.status === 'approved') {
    // Idempotency: payment already credited — return current state.
    const user = await User.findById(userId).select('walletBalance').lean();
    return {
      ok: true,
      walletBalance: round2(user?.walletBalance || 0),
      walletRequestId: String(request._id),
      alreadyApproved: true,
    };
  }
  if (request.status === 'rejected') {
    throw badRequest('This top-up was already rejected');
  }
  // Confirm the order id stored at creation matches the one Razorpay
  // signed — defends against a malicious client submitting a verify
  // payload that points at a different request.
  if (request.adminNote && request.adminNote !== `razorpay:${razorpayOrderId}`) {
    throw badRequest('Order mismatch');
  }

  // Credit the wallet and mark the request approved in one go.
  const user = await User.findById(userId);
  if (!user) throw badRequest('User not found');
  user.walletBalance = round2((user.walletBalance || 0) + request.amount);
  await user.save();

  request.status = 'approved';
  request.actionedAt = new Date();
  request.adminNote = `razorpay:${razorpayOrderId}|paid:${razorpayPaymentId}`;
  await request.save();

  logger.info(
    {
      userId: String(userId),
      walletRequestId: String(request._id),
      amount: request.amount,
      razorpayPaymentId,
    },
    'wallet top-up via razorpay',
  );

  return {
    ok: true,
    walletBalance: user.walletBalance,
    walletRequestId: String(request._id),
  };
}

/**
 * Creator-initiated withdrawal request. Stores the UPI id and the QR
 * screenshot (raw bytes) so an admin can verify the destination before
 * paying out and debiting the creator's earnings.
 */
export async function createWithdrawRequest(
  userId,
  { amount, upiId, source },
  qrBuffer,
  qrContentType,
) {
  const amt = round2(amount);
  if (!Number.isFinite(amt) || amt <= 0) {
    throw badRequest('Amount must be greater than zero');
  }
  const upi = String(upiId || '').trim();
  if (!upi) throw badRequest('UPI id is required');
  if (upi.length > 200) throw badRequest('UPI id is too long');
  // Lightweight format check — `<handle>@<bank>`. Don't be too strict;
  // some PSP handles include digits, dots, dashes, underscores.
  if (!/^[\w.\-]{2,}@[\w.\-]{2,}$/.test(upi)) {
    throw badRequest('UPI id should look like name@bank');
  }
  if (!qrBuffer || !qrBuffer.length) {
    throw badRequest('QR screenshot is required');
  }
  if (qrBuffer.length > MAX_QR_BYTES) {
    throw badRequest('QR image too large (max 4MB)');
  }
  if (!ALLOWED_QR_TYPES.includes(qrContentType)) {
    throw badRequest('QR must be a JPEG, PNG, or WebP image');
  }

  // Source decides which wallet the approval debits. 'earnings' is
  // the creator-income path (legacy default); 'referral' debits the
  // dedicated referral wallet. We pre-check the user has enough on
  // that side so insufficient-balance failures land at submit time
  // (not on admin approve).
  const withdrawSource = source === 'referral' ? 'referral' : 'earnings';
  const u = await User.findById(userId)
    .select('earningsBalance referralWalletBalance role')
    .lean();
  if (!u) throw badRequest('User not found');
  const sourceBalance =
    withdrawSource === 'referral'
      ? u.referralWalletBalance || 0
      : u.earningsBalance || 0;
  if (sourceBalance < amt) {
    throw badRequest(
      `Not enough credits in ${
        withdrawSource === 'referral' ? 'referral wallet' : 'earnings'
      } (you have ${sourceBalance})`,
    );
  }
  // Earnings withdraws are creator-only; regular users have no
  // earnings to draw from. Referral withdraws are open to anyone
  // with a referral balance.
  if (withdrawSource === 'earnings' && u.role !== 'provider' && u.role !== 'admin') {
    throw badRequest('Only creators can withdraw from earnings');
  }

  // Upload to R2 first; only persist the resulting URL on the
  // WalletRequest so the document stays small and the admin panel
  // can <img src> the QR directly without an authenticated fetch.
  const qrUrl = await uploadQrToR2({
    buffer: qrBuffer,
    contentType: qrContentType,
    userId: String(userId),
  });

  // Per-source platform fee. Creators withdrawing earnings pay 20%;
  // referral-wallet withdrawals are full payout. Stored on the row
  // so the admin (and the user's history view) can show the
  // breakdown without the constants drifting later.
  const feeRate =
    withdrawSource === 'referral'
      ? WITHDRAW_FEE_RATE_REFERRAL
      : WITHDRAW_FEE_RATE_EARNINGS;
  const fee = round2(amt * feeRate);
  const netAmount = round2(amt - fee);

  const doc = await WalletRequest.create({
    userId,
    type: 'withdraw',
    amount: amt, // GROSS — debited from earningsBalance / referralWalletBalance
    upiId: upi,
    qrUrl,
    qrContentType,
    withdrawSource,
    feeRate,
    status: 'pending',
  });
  return {
    id: String(doc._id),
    status: doc.status,
    qrUrl,
    withdrawSource,
    grossAmount: amt,
    fee,
    netAmount,
    feeRate,
  };
}

/**
 * List the current user's recent wallet requests so they can see what
 * they've submitted and whether each one is still pending. Cap to the
 * latest 30 — older history isn't actionable.
 */
// UPI QR orders are created the moment a user opens a QR, paid or not.
// Until the bank alert confirms payment they aren't real requests:
// keep them out of user history and the admin queue / stats (and out
// of reach of a manual "Approve" that would credit unpaid money).
const HIDE_UNPAID_UPI_QR = {
  $nor: [{ gatewayMethod: 'upi-qr', status: { $ne: 'approved' } }],
};

// The user's own history keeps open UPI QR orders (shown as "waiting
// for payment", so a payment made after closing the QR doesn't look
// lost) and only drops the ones that expired unpaid.
const HIDE_EXPIRED_UPI_QR = {
  $nor: [{ gatewayMethod: 'upi-qr', status: 'rejected' }],
};

export async function listMyRequests(userId) {
  const items = await WalletRequest.find({ userId, ...HIDE_EXPIRED_UPI_QR })
    .sort({ _id: -1 })
    .limit(30)
    .select('-qrData')
    .lean();
  return {
    items: items.map((r) => ({
      id: String(r._id),
      type: r.type,
      amount: r.amount,
      paidAmount: r.paidAmount ?? null,
      gatewayMethod: r.gatewayMethod || null,
      // Topup-specific:
      referenceId: r.referenceId,
      payerUpiId: r.payerUpiId,
      // Withdraw-specific:
      upiId: r.upiId,
      // Both flows now write a CDN URL when a screenshot was uploaded.
      // Legacy rows might only have qrContentType (bytes were in qrData
      // before R2 migration) — frontend treats hasQr as "an image
      // exists somewhere", qrUrl as the direct link.
      qrUrl: r.qrUrl || null,
      hasQr: !!(r.qrUrl || r.qrContentType),
      withdrawSource: r.withdrawSource || (r.type === 'withdraw' ? 'earnings' : null),
      // Fee + net are inlined so callers don't need to know the
      // current rate constants. amount is gross (debited from the
      // user); netAmount is what the admin actually pays out via UPI.
      feeRate: r.feeRate || 0,
      netAmount:
        r.type === 'withdraw'
          ? Math.round((r.amount || 0) * (1 - (r.feeRate || 0)) * 100) / 100
          : null,
      status: r.status,
      adminNote: r.adminNote,
      createdAt: r.createdAt,
      actionedAt: r.actionedAt,
    })),
  };
}

/* -----------------------------------------------------------------------
 * Admin-side wallet-request management.
 * ---------------------------------------------------------------------*/

/**
 * List wallet requests for the admin panel. `type` filters topup vs
 * withdraw; `status` filters pending / approved / rejected; both are
 * optional. Hydrates the requesting user's username + balance so the
 * admin can verify before approving.
 */
export async function adminListWalletRequests({ type, status, cursor, limit = 30 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 30, 1), 100);
  const filter = { ...HIDE_UNPAID_UPI_QR };
  if (type === 'topup' || type === 'withdraw') filter.type = type;
  if (status === 'pending' || status === 'approved' || status === 'rejected') {
    filter.status = status;
  }
  if (cursor) {
    try {
      filter._id = { $lt: new mongoose.Types.ObjectId(cursor) };
    } catch {
      /* ignore malformed cursor */
    }
  }

  const items = await WalletRequest.find(filter)
    .sort({ _id: -1 })
    .limit(lim + 1)
    .select('-qrData') // Image bytes only fetched on demand for admin preview.
    .lean();

  const hasMore = items.length > lim;
  const trimmed = hasMore ? items.slice(0, lim) : items;

  const userIds = [...new Set(trimmed.map((r) => String(r.userId)))];
  const users = userIds.length
    ? await User.find({ _id: { $in: userIds } })
        .select('_id username displayName email role walletBalance earningsBalance')
        .lean()
    : [];
  const userMap = new Map(
    users.map((u) => [
      String(u._id),
      {
        id: String(u._id),
        username: u.username,
        displayName: u.displayName || u.username,
        email: u.email,
        role: u.role,
        walletBalance: round2(u.walletBalance || 0),
        earningsBalance: round2(u.earningsBalance || 0),
      },
    ]),
  );

  return {
    items: trimmed.map((r) => ({
      id: String(r._id),
      type: r.type,
      amount: r.amount,
      paidAmount: r.paidAmount ?? null,
      status: r.status,
      adminNote: r.adminNote,
      createdAt: r.createdAt,
      actionedAt: r.actionedAt,
      // Topup-specific:
      referenceId: r.referenceId,
      payerUpiId: r.payerUpiId,
      // Withdraw-specific:
      upiId: r.upiId,
      qrUrl: r.qrUrl || null,
      hasQr: !!(r.qrUrl || r.qrContentType),
      withdrawSource: r.withdrawSource || (r.type === 'withdraw' ? 'earnings' : null),
      // Fee + net are inlined so callers don't need to know the
      // current rate constants. amount is gross (debited from the
      // user); netAmount is what the admin actually pays out via UPI.
      feeRate: r.feeRate || 0,
      netAmount:
        r.type === 'withdraw'
          ? Math.round((r.amount || 0) * (1 - (r.feeRate || 0)) * 100) / 100
          : null,
      // Gateway markers (only set for Razorpay flows):
      gatewayOrderId: r.gatewayOrderId,
      gatewayPaymentId: r.gatewayPaymentId,
      gatewayMethod: r.gatewayMethod,
      gatewayVpa: r.gatewayVpa,
      user: userMap.get(String(r.userId)) || null,
    })),
    nextCursor: hasMore ? String(trimmed[trimmed.length - 1]._id) : null,
  };
}

/**
 * Aggregate cash-flow totals for the admin dashboard:
 *   - in:    approved top-ups (real cash received from users)
 *   - out:   approved withdrawals (cash paid out to creators)
 *   - profit: in − out (platform's net cash position)
 *
 * Also returns pending counts per type so the admin can see how much
 * is still queued without scrolling.
 */
export async function adminWalletStats() {
  const [topupAggs, withdrawAggs] = await Promise.all([
    WalletRequest.aggregate([
      { $match: { type: 'topup', ...HIDE_UNPAID_UPI_QR } },
      {
        $group: {
          _id: '$status',
          // Money actually received where known (UPI QR), else the
          // credited amount (older / manual top-ups).
          // UPI QR rows count only money that actually arrived, so a
          // row approved by hand without a bank alert adds ₹0.
          total: {
            $sum: {
              $cond: [
                { $eq: ['$gatewayMethod', 'upi-qr'] },
                { $ifNull: ['$paidAmount', 0] },
                '$amount',
              ],
            },
          },
          count: { $sum: 1 },
        },
      },
    ]),
    WalletRequest.aggregate([
      { $match: { type: 'withdraw' } },
      {
        $group: {
          _id: '$status',
          total: { $sum: '$amount' },
          count: { $sum: 1 },
        },
      },
    ]),
  ]);

  const pick = (rows, status) => {
    const r = rows.find((x) => x._id === status);
    return { total: round2(r?.total || 0), count: r?.count || 0 };
  };

  const topupApproved = pick(topupAggs, 'approved');
  const topupPending = pick(topupAggs, 'pending');
  const withdrawApproved = pick(withdrawAggs, 'approved');
  const withdrawPending = pick(withdrawAggs, 'pending');

  return {
    in: topupApproved,
    out: withdrawApproved,
    profit: round2(topupApproved.total - withdrawApproved.total),
    pendingIn: topupPending,
    pendingOut: withdrawPending,
  };
}

// Referral payout: 10% of an approved top-up goes to whoever referred
// the topping-up user. Pulled to a constant so we can tweak it without
// hunting through code.
const REFERRAL_RATE = 0.1;

// Platform margin on earnings withdrawals. Creator's `earningsBalance`
// is already net of the call-time platform cut, so this is an
// additional withdrawal-side fee on top. Doesn't apply to referral
// wallet withdrawals (full payout, no fee). Tweak by changing this
// single constant.
// Exported so other services (e.g. call.handlers.js) can compute the
// post-fee net earnings — referral payouts are sized off NET, not gross.
export const WITHDRAW_FEE_RATE_EARNINGS = 0.2;
const WITHDRAW_FEE_RATE_REFERRAL = 0;

/**
 * Approve a top-up request: credits the user's wallet by the request
 * amount and flips the request to `approved`. If the user was referred
 * by someone, 10% of the topped-up amount is also credited to the
 * referrer's wallet (`$inc` so it's race-safe against concurrent
 * billing ticks). Idempotent — second approval of the same request is
 * a no-op.
 */
export async function adminApproveTopup(adminId, requestId, { adminNote } = {}) {
  const request = await WalletRequest.findById(requestId);
  if (!request) throw badRequest('Request not found');
  if (request.type !== 'topup') {
    throw badRequest('Not a top-up request — use approve-withdraw instead');
  }
  if (request.status === 'approved') {
    return { ok: true, alreadyApproved: true, requestId: String(request._id) };
  }
  if (request.status === 'rejected') {
    throw badRequest('This request was already rejected');
  }
  if (request.gatewayMethod === 'upi-qr') {
    // Credited automatically once the bank alert matches; a manual
    // approve here would credit money that may never have arrived.
    throw badRequest('UPI QR top-ups are approved automatically once the payment arrives');
  }
  const user = await User.findById(request.userId);
  if (!user) throw badRequest('User not found');
  user.walletBalance = round2((user.walletBalance || 0) + request.amount);
  await user.save();
  request.status = 'approved';
  request.actionedBy = adminId;
  request.actionedAt = new Date();
  if (adminNote) request.adminNote = String(adminNote).slice(0, 500);
  await request.save();
  logger.info(
    {
      adminId: String(adminId),
      requestId: String(request._id),
      userId: String(user._id),
      amount: request.amount,
    },
    'admin approved topup',
  );

  // Referral payout: fires once, on the user's FIRST approved
  // top-up. Subsequent top-ups credit the user's wallet normally
  // but no longer pay the referrer — otherwise a referrer gets
  // milked every time someone refills, which we don't want for
  // regular-user referrals (creator referrals stay separate, paid
  // per call for 30 days). We use $inc to avoid a load+save race
  // with concurrent billing ticks on the referrer's wallet.
  let referralPayout = 0;
  let isFirstApprovedTopup = false;
  if (user.referredBy) {
    // Count *other* approved top-ups by this user. The current
    // request is already saved as approved above, so we exclude it
    // by id. Zero means this is the user's first.
    const priorApproved = await WalletRequest.countDocuments({
      userId: user._id,
      type: 'topup',
      status: 'approved',
      _id: { $ne: request._id },
    });
    isFirstApprovedTopup = priorApproved === 0;
  }
  if (user.referredBy && isFirstApprovedTopup) {
    referralPayout = round2(request.amount * REFERRAL_RATE);
    if (referralPayout > 0) {
      try {
        const res = await User.updateOne(
          { _id: user.referredBy, deletedAt: null, banned: false },
          {
            $inc: {
              // Land in the dedicated referral wallet so it can't
              // accidentally be spent on calls. referralEarnings is
              // a lifetime tally (display only) and stays parallel.
              referralWalletBalance: referralPayout,
              referralEarnings: referralPayout,
            },
          },
        );
        if (res.matchedCount === 0) {
          // Referrer was banned/deleted between signup and now —
          // skip the payout silently.
          referralPayout = 0;
        } else {
          // Persist a row so the referrer can see a history of their
          // payouts. We store the topping-up user's id for admin
          // auditing, but the public read endpoint only exposes the
          // payout amount + (optionally) the referred username — never
          // the original top-up amount.
          await ReferralPayout.create({
            userId: user.referredBy,
            referredUserId: user._id,
            walletRequestId: request._id,
            amount: referralPayout,
          });
          logger.info(
            {
              adminId: String(adminId),
              requestId: String(request._id),
              userId: String(user._id),
              referrerId: String(user.referredBy),
              amount: referralPayout,
              source: 'topup',
            },
            'referral payout',
          );
        }
      } catch (err) {
        logger.error(
          { err, referrerId: String(user.referredBy) },
          'referral payout failed',
        );
        referralPayout = 0;
      }
    }
  }

  return {
    ok: true,
    requestId: String(request._id),
    walletBalance: user.walletBalance,
    referralPayout,
  };
}

/**
 * Approve a withdrawal request: debits the appropriate balance
 * (`earningsBalance` for source='earnings', `referralWalletBalance`
 * for source='referral') and flips the request to `approved`. Caller
 * should have already paid out off-platform via the UPI handle.
 */
export async function adminApproveWithdraw(adminId, requestId, { adminNote } = {}) {
  const request = await WalletRequest.findById(requestId);
  if (!request) throw badRequest('Request not found');
  if (request.type !== 'withdraw') {
    throw badRequest('Not a withdrawal request — use approve-topup instead');
  }
  if (request.status === 'approved') {
    return { ok: true, alreadyApproved: true, requestId: String(request._id) };
  }
  if (request.status === 'rejected') {
    throw badRequest('This request was already rejected');
  }
  const user = await User.findById(request.userId);
  if (!user) throw badRequest('User not found');
  // Default to 'earnings' so legacy rows (no withdrawSource set) keep
  // working under the original creator-payout semantics.
  const source = request.withdrawSource === 'referral' ? 'referral' : 'earnings';
  const sourceField =
    source === 'referral' ? 'referralWalletBalance' : 'earningsBalance';
  const sourceLabel =
    source === 'referral' ? 'Referral wallet' : 'Earnings';
  const sourceBalance = user[sourceField] || 0;
  if (sourceBalance < request.amount) {
    throw badRequest(
      `${sourceLabel} balance ${sourceBalance} is below request amount ${request.amount}`,
    );
  }
  user[sourceField] = round2(sourceBalance - request.amount);
  await user.save();
  request.status = 'approved';
  request.actionedBy = adminId;
  request.actionedAt = new Date();
  if (adminNote) request.adminNote = String(adminNote).slice(0, 500);
  await request.save();
  logger.info(
    {
      adminId: String(adminId),
      requestId: String(request._id),
      userId: String(user._id),
      amount: request.amount,
    },
    'admin approved withdrawal',
  );
  return {
    ok: true,
    requestId: String(request._id),
    earningsBalance: user.earningsBalance,
  };
}

/**
 * Reject either a top-up or withdrawal request. No balance changes.
 */
export async function adminRejectWalletRequest(adminId, requestId, { adminNote } = {}) {
  const request = await WalletRequest.findById(requestId);
  if (!request) throw badRequest('Request not found');
  if (request.status === 'approved') {
    throw badRequest('Already approved — cannot reject');
  }
  if (request.status === 'rejected') {
    return { ok: true, alreadyRejected: true, requestId: String(request._id) };
  }
  request.status = 'rejected';
  request.actionedBy = adminId;
  request.actionedAt = new Date();
  if (adminNote) request.adminNote = String(adminNote).slice(0, 500);
  await request.save();
  logger.info(
    { adminId: String(adminId), requestId: String(request._id) },
    'admin rejected wallet request',
  );
  return { ok: true, requestId: String(request._id) };
}

/**
 * Legacy QR fetch path. New uploads are stored on R2 with the public
 * URL on `qrUrl` — the admin panel reads that directly via <img src>.
 * This endpoint is only needed for old WalletRequests written before
 * the R2 migration, where the bytes still live in Mongo.
 *
 * `.lean()` returns Buffer-typed fields as MongoDB Binary objects (not
 * Node Buffers), so `Buffer.from(...)` normalises them. Same pattern as
 * admin.service.js::getVerificationPhoto.
 */
export async function adminGetWithdrawQr(requestId) {
  let id;
  try {
    id = new mongoose.Types.ObjectId(requestId);
  } catch {
    return null; // malformed id → 404 not 500
  }
  const r = await WalletRequest.findById(id)
    .select({ qrData: 1, qrContentType: 1, qrUrl: 1, type: 1 })
    .lean();
  if (!r || r.type !== 'withdraw') return null;
  // If the new R2 path is in use, redirect-style hand-off — caller
  // can serve a 302 instead of streaming bytes.
  if (r.qrUrl) {
    return { redirectUrl: r.qrUrl };
  }
  if (!r.qrData || !r.qrData.length) return null;
  return {
    buffer: Buffer.from(r.qrData),
    contentType: r.qrContentType || 'image/jpeg',
  };
}

/**
 * List referral payouts touching the current user. Two directions:
 *   - 'received' (default): payouts the user GOT (they're the referrer).
 *     Each row shows credits earned + the referee's username.
 *   - 'sent': payouts the user TRIGGERED (their top-ups paid their
 *     referrer). Same shape, with the referrer's username instead.
 *
 * Either direction returns ONLY the payout amount (the 10% credit) —
 * never the source top-up amount, in either direction. So a referrer
 * can't reverse-engineer how much a specific friend recharged, and a
 * referee can't see exactly how their referrer's wallet ledger moves
 * beyond what was sent on their behalf.
 *
 * Cursor-paginated by _id desc; latest payouts first.
 */
export async function listMyReferralPayouts(
  userId,
  { cursor, limit = 30, direction = 'received' } = {},
) {
  const lim = Math.min(Math.max(Number(limit) || 30, 1), 100);
  const isSent = direction === 'sent';
  // 'received' shows everything the user got (topup + creator-earn
  // payouts + their own signup bonus). 'sent' is "money I caused to
  // flow" — topup payouts (the user recharged and triggered a 10% to
  // their referrer) plus creator-earn (the user is a referred creator
  // whose calls have been generating bonus payouts to their referrer).
  // Signup-bonus rows pair the new user with their referrer but they
  // didn't really "send" that bonus, so they're excluded from sent.
  const filter = isSent
    ? { referredUserId: userId, kind: { $in: ['topup', 'creator-earn'] } }
    : { userId };
  if (cursor) {
    try {
      filter._id = { $lt: new mongoose.Types.ObjectId(cursor) };
    } catch {
      /* malformed cursor — ignore */
    }
  }

  const rows = await ReferralPayout.find(filter)
    .sort({ _id: -1 })
    .limit(lim + 1)
    .lean();

  const hasMore = rows.length > lim;
  const trimmed = hasMore ? rows.slice(0, lim) : rows;

  // Lookup the OTHER side's user so we can show a username on each
  // row. For 'received' that's the referee; for 'sent' that's the
  // referrer. One round-trip either way.
  const peerIds = [
    ...new Set(
      trimmed.map((r) => String(isSent ? r.userId : r.referredUserId)),
    ),
  ];
  const peers = peerIds.length
    ? await User.find({ _id: { $in: peerIds } })
        .select('_id username displayName')
        .lean()
    : [];
  const peerMap = new Map(
    peers.map((u) => [String(u._id), { username: u.username, displayName: u.displayName }]),
  );

  return {
    direction,
    items: trimmed.map((r) => {
      const peerId = String(isSent ? r.userId : r.referredUserId);
      const peer = peerMap.get(peerId) || null;
      return {
        id: String(r._id),
        amount: r.amount,
        // Field name reflects the direction so the frontend can render
        // either side cleanly. Source top-up amount intentionally absent.
        peerUsername: peer?.username || null,
        // 'topup'        — 10% from a referee's recharge
        // 'signup'       — one-time bonus the referee got at signup
        // 'creator-earn' — 10% of a referred creator's call earnings
        //                  (per-call aggregate, in-window only)
        // Lets the frontend label the row appropriately.
        kind: r.kind || 'topup',
        createdAt: r.createdAt,
      };
    }),
    nextCursor: hasMore ? String(trimmed[trimmed.length - 1]._id) : null,
  };
}

/**
 * UPI Collect (server-to-server) top-up flow:
 *   - Caller supplies VPA (or a phone we'll resolve) + amount.
 *   - We create a Razorpay order, then call payments.createUpi with
 *     `flow: 'collect'` so Razorpay pushes a collect request straight
 *     to the user's UPI app — no checkout modal.
 *   - We persist the gateway ids on a pending WalletRequest so the
 *     poll endpoint can reconcile when the user approves the prompt.
 *
 * Caveat: this endpoint requires the merchant account to have S2S UPI
 * enabled. If it isn't, the createUpi call returns a clean error and
 * we surface it to the caller.
 */
export async function createUpiCollect(userId, { amount, vpa, phone }) {
  const amt = round2(amount);
  if (!Number.isFinite(amt) || amt < 1) {
    throw badRequest('Minimum top-up is 1 credit');
  }
  if (amt > 1_000_000) throw badRequest('Amount looks too high — contact support');

  const resolvedVpa = resolveVpa(vpa);
  if (!resolvedVpa) {
    throw badRequest("Enter a valid UPI ID (e.g. yourname@paytm) or a phone number");
  }
  const contact = String(phone || '').trim() || undefined;

  const client = razorpayClient();
  const user = await User.findById(userId).select('email username displayName').lean();

  const request = await WalletRequest.create({
    userId,
    type: 'topup',
    amount: amt,
    status: 'pending',
    gatewayMethod: 'upi-collect',
    gatewayVpa: resolvedVpa,
  });

  let order;
  try {
    order = await client.orders.create({
      amount: Math.round(amt * 100), // paise
      currency: 'INR',
      receipt: `topup_${String(request._id)}`,
      notes: {
        userId: String(userId),
        walletRequestId: String(request._id),
        credits: String(amt),
        vpa: resolvedVpa,
      },
    });
  } catch (err) {
    request.status = 'rejected';
    request.adminNote = `order-create-failed:${err?.error?.description || err.message}`;
    await request.save();
    throw badRequest(err?.error?.description || 'Failed to create payment order');
  }

  request.gatewayOrderId = order.id;
  await request.save();

  // S2S UPI Collect. Razorpay will push a "Pay X" notification to the
  // VPA's UPI app; user approves there. We rely on the poll endpoint
  // (or a webhook, if configured) to detect capture.
  let payment;
  try {
    payment = await client.payments.createUpi({
      amount: order.amount,
      currency: order.currency,
      order_id: order.id,
      email: user?.email || 'noreply@callnade.site',
      contact: contact || '0000000000',
      method: 'upi',
      customer_id: undefined,
      ip: undefined,
      referer: undefined,
      user_agent: undefined,
      description: `Top up ${amt} credit${amt === 1 ? '' : 's'}`,
      upi: {
        flow: 'collect',
        vpa: resolvedVpa,
        expiry_time: 5, // minutes — UPI apps usually time out collects fast
      },
    });
  } catch (err) {
    request.status = 'rejected';
    request.adminNote = `upi-create-failed:${err?.error?.description || err.message}`;
    await request.save();
    const msg =
      err?.error?.description ||
      err?.message ||
      'Failed to send UPI collect request';
    logger.warn({ err, userId, vpa: resolvedVpa }, 'razorpay upi collect failed');
    throw badRequest(msg);
  }

  // payments.createUpi returns an object containing razorpay_payment_id.
  const paymentId =
    payment?.razorpay_payment_id ||
    payment?.id ||
    payment?.payment_id ||
    null;

  if (paymentId) {
    request.gatewayPaymentId = paymentId;
    await request.save();
  }

  return {
    walletRequestId: String(request._id),
    paymentId,
    orderId: order.id,
    vpa: resolvedVpa,
    amount: amt,
    status: 'pending',
    expiresInSec: 5 * 60,
  };
}

/**
 * Poll the status of a UPI-collect (or any gateway-driven) wallet
 * request. The frontend hits this every few seconds while the user
 * has the UPI app prompt open. On `captured` we credit the wallet
 * once and flip the request to approved; on `failed` / `expired` we
 * mark it rejected.
 */
export async function pollWalletRequestStatus(userId, walletRequestId) {
  const request = await WalletRequest.findOne({
    _id: walletRequestId,
    userId,
  });
  if (!request) throw badRequest('Wallet request not found');

  // Terminal states — return current snapshot, no Razorpay roundtrip.
  if (request.status === 'approved') {
    const user = await User.findById(userId).select('walletBalance').lean();
    return {
      status: 'approved',
      walletBalance: round2(user?.walletBalance || 0),
      walletRequestId: String(request._id),
    };
  }
  if (request.status === 'rejected') {
    return {
      status: 'rejected',
      reason: request.adminNote || null,
      walletRequestId: String(request._id),
    };
  }

  // Not yet terminal — ask Razorpay.
  if (!request.gatewayPaymentId) {
    return { status: 'pending', walletRequestId: String(request._id) };
  }

  const client = razorpayClient();
  let payment;
  try {
    payment = await client.payments.fetch(request.gatewayPaymentId);
  } catch (err) {
    logger.warn(
      { err, walletRequestId, paymentId: request.gatewayPaymentId },
      'razorpay payment fetch failed',
    );
    return { status: 'pending', walletRequestId: String(request._id) };
  }

  const gwStatus = payment?.status || 'created';

  if (gwStatus === 'captured' || gwStatus === 'authorized') {
    // Credit the wallet — but only once. Re-check status in case two
    // poll calls raced.
    const fresh = await WalletRequest.findById(request._id);
    if (fresh.status === 'approved') {
      const user = await User.findById(userId).select('walletBalance').lean();
      return {
        status: 'approved',
        walletBalance: round2(user?.walletBalance || 0),
        walletRequestId: String(fresh._id),
      };
    }
    const user = await User.findById(userId);
    if (!user) throw badRequest('User not found');
    user.walletBalance = round2((user.walletBalance || 0) + fresh.amount);
    await user.save();
    fresh.status = 'approved';
    fresh.actionedAt = new Date();
    fresh.adminNote = `razorpay:${request.gatewayOrderId}|paid:${request.gatewayPaymentId}`;
    await fresh.save();
    logger.info(
      {
        userId: String(userId),
        walletRequestId: String(fresh._id),
        amount: fresh.amount,
        razorpayPaymentId: request.gatewayPaymentId,
      },
      'wallet top-up via upi-collect',
    );
    return {
      status: 'approved',
      walletBalance: user.walletBalance,
      walletRequestId: String(fresh._id),
    };
  }

  if (gwStatus === 'failed') {
    request.status = 'rejected';
    request.actionedAt = new Date();
    request.adminNote = `gateway-failed:${payment?.error_description || 'unknown'}`;
    await request.save();
    return {
      status: 'rejected',
      reason: payment?.error_description || 'Payment failed',
      walletRequestId: String(request._id),
    };
  }

  // 'created' or anything else → still waiting.
  return {
    status: 'pending',
    walletRequestId: String(request._id),
    gatewayStatus: gwStatus,
  };
}


// ─── Razorpay webhook ──────────────────────────────────────────────
//
// Razorpay sends server-to-server webhooks for payment events. We
// only act on `payment.captured` (the "money is ours" signal — for
// the auto-capture mode our orders use, captured == authorised).
//
// Why bother when the browser-side `/wallet/verify` already credits
// on success? Two failure modes that handler can't cover:
//   1. User closes the modal before our `handler` callback runs.
//      Razorpay still captures the payment server-side; without the
//      webhook, the wallet never credits.
//   2. Browser crashes / loses connection between Razorpay's success
//      and our /verify call.
//
// The webhook is idempotent: if /verify already credited the request,
// we early-return. Both paths converge on the same WalletRequest row.

/**
 * Verify the `x-razorpay-signature` header on a webhook callback.
 * Razorpay signs with `HMAC_SHA256(rawBody, RAZORPAY_WEBHOOK_SECRET)`
 * and base64-... no wait — Razorpay uses hex encoding for webhooks
 * (different from the checkout signature which is also hex). See:
 * https://razorpay.com/docs/webhooks/validate-test/#validate-the-webhook-signature
 */
export function verifyRazorpayWebhookSignature({ rawBody, signature }) {
  if (!env.RAZORPAY_WEBHOOK_SECRET || !signature || !rawBody) return false;
  const expected = crypto
    .createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET)
    .update(rawBody)
    .digest('hex');
  try {
    return crypto.timingSafeEqual(
      Buffer.from(expected),
      Buffer.from(signature),
    );
  } catch {
    return false;
  }
}

/**
 * Process an incoming Razorpay webhook. Verifies signature, finds
 * the matching WalletRequest, credits on `payment.captured`,
 * marks rejected on `payment.failed`. Returns `{ ok, reason? }`
 * — always 200 to Razorpay so it doesn't infinite-retry.
 */
export async function processRazorpayWebhook({ rawBody, signature }) {
  if (!verifyRazorpayWebhookSignature({ rawBody, signature })) {
    return { ok: false, reason: 'signature' };
  }
  let body;
  try { body = JSON.parse(rawBody); } catch { return { ok: false, reason: 'malformed' }; }
  const event = body?.event;
  // We only handle the two terminal events; everything else (e.g.
  // payment.authorized, refund.*) is acknowledged and ignored.
  if (event !== 'payment.captured' && event !== 'payment.failed') {
    return { ok: true, reason: 'ignored', event };
  }
  const payment = body?.payload?.payment?.entity;
  if (!payment) return { ok: false, reason: 'no-payment' };
  const orderId = payment.order_id;
  const paymentId = payment.id;
  if (!orderId) return { ok: false, reason: 'no-order-id' };

  const request = await WalletRequest.findOne({
    type: 'topup',
    gatewayOrderId: orderId,
  });
  if (!request) return { ok: false, reason: 'no-matching-request', orderId };
  if (request.status === 'approved') {
    return { ok: true, reason: 'already-approved', walletRequestId: String(request._id) };
  }
  if (request.status === 'rejected') {
    return { ok: true, reason: 'already-rejected', walletRequestId: String(request._id) };
  }

  if (event === 'payment.failed') {
    request.status = 'rejected';
    request.actionedAt = new Date();
    request.gatewayPaymentId = paymentId || request.gatewayPaymentId || null;
    request.adminNote = `razorpay-webhook:failed (${payment.error_code || 'unknown'})`;
    await request.save();
    return { ok: true, walletRequestId: String(request._id), status: 'rejected' };
  }

  // payment.captured → credit the user. Mirror the same first-payment
  // bonus + referral payout logic the manual approve uses so the
  // economics match regardless of which path captured the payment.
  const user = await User.findById(request.userId);
  if (!user) return { ok: false, reason: 'no-user' };

  const priorApproved = await WalletRequest.countDocuments({
    userId: user._id,
    type: 'topup',
    status: 'approved',
  });
  const isFirstTopup = priorApproved === 0;
  const FIRST_TOPUP_BONUS = 40;
  const REFERRAL_RATE = 0.1;
  const bonus = isFirstTopup ? FIRST_TOPUP_BONUS : 0;
  const finalCredit = round2(request.amount + bonus);

  user.walletBalance = round2((user.walletBalance || 0) + finalCredit);
  await user.save();

  request.status = 'approved';
  request.amount = finalCredit;
  request.actionedAt = new Date();
  request.gatewayPaymentId = paymentId;
  request.adminNote = isFirstTopup
    ? `razorpay-webhook:captured · first-payment-bonus:+${FIRST_TOPUP_BONUS}`
    : 'razorpay-webhook:captured';
  await request.save();

  logger.info(
    {
      walletRequestId: String(request._id),
      userId: String(user._id),
      amount: finalCredit,
      bonus,
      orderId,
      paymentId,
    },
    'razorpay topup approved via webhook',
  );

  if (isFirstTopup && user.referredBy) {
    const referralPayout = round2(request.amount * REFERRAL_RATE);
    if (referralPayout > 0) {
      try {
        const r = await User.updateOne(
          { _id: user.referredBy, deletedAt: null, banned: false },
          {
            $inc: {
              referralWalletBalance: referralPayout,
              referralEarnings: referralPayout,
            },
          },
        );
        if (r.matchedCount > 0) {
          await ReferralPayout.create({
            userId: user.referredBy,
            referredUserId: user._id,
            walletRequestId: request._id,
            amount: referralPayout,
          });
        }
      } catch (err) {
        logger.error({ err }, 'razorpay-webhook referral payout failed');
      }
    }
  }

  return { ok: true, walletRequestId: String(request._id), status: 'approved' };
}


// ─── Cashfree ──────────────────────────────────────────────────────
//
// Cashfree's modern "Orders" API (PG v2023-08-01). The flow mirrors
// Razorpay:
//   1. createCashfreeOrder → create a pending WalletRequest + a
//      Cashfree order, return its `payment_session_id` to the browser.
//   2. The browser opens the Cashfree JS SDK checkout with that
//      session id.
//   3. verifyCashfreeOrder → after the modal closes, the browser asks
//      us to confirm; we GET the order from Cashfree and credit on
//      `order_status === 'PAID'`.
//   4. processCashfreeWebhook → server-to-server backup for the case
//      where the browser dies before step 3. Same crediting path.
//
// Everything is idempotent on the WalletRequest row — verify and
// webhook converge, second crediting is a no-op.

const CASHFREE_API_VERSION = '2023-08-01';

function cashfreeBase() {
  return env.CASHFREE_MODE === 'sandbox'
    ? 'https://sandbox.cashfree.com'
    : 'https://api.cashfree.com';
}

function cashfreeConfigured() {
  return !!(env.CASHFREE_APP_ID && env.CASHFREE_SECRET_KEY);
}

function cashfreeHeaders() {
  return {
    'Content-Type': 'application/json',
    'x-api-version': CASHFREE_API_VERSION,
    'x-client-id': env.CASHFREE_APP_ID,
    'x-client-secret': env.CASHFREE_SECRET_KEY,
  };
}

/**
 * Credit a gateway top-up (Cashfree or UPI QR) exactly once. Shared by
 * the verify, webhook and sweep paths so all apply the same
 * first-payment bonus + referral payout. The pending → approved flip is
 * a single atomic update, so two racing callers can't double-credit:
 * only the one whose update matched does the crediting.
 */
async function creditCashfreeTopup(requestId, { via = 'verify', gateway = 'cashfree' } = {}) {
  const fresh = await WalletRequest.findOneAndUpdate(
    { _id: requestId, type: 'topup', status: 'pending' },
    { $set: { status: 'approved', actionedAt: new Date() } },
    { new: true },
  );
  if (!fresh) {
    const existing = await WalletRequest.findById(requestId).lean();
    if (!existing) throw badRequest('Wallet request not found');
    if (existing.status === 'rejected') {
      throw badRequest('This top-up was already rejected');
    }
    const u = await User.findById(existing.userId).select('walletBalance').lean();
    return {
      ok: true,
      status: 'approved',
      walletBalance: round2(u?.walletBalance || 0),
      walletRequestId: String(existing._id),
      alreadyApproved: true,
    };
  }

  // First-payment bonus mirrors the Razorpay webhook path. Excludes
  // this request, which was just flipped to approved above.
  const priorApproved = await WalletRequest.countDocuments({
    _id: { $ne: fresh._id },
    userId: fresh.userId,
    type: 'topup',
    status: 'approved',
  });
  const isFirstTopup = priorApproved === 0;
  const FIRST_TOPUP_BONUS = 40;
  const bonus = isFirstTopup ? FIRST_TOPUP_BONUS : 0;
  const baseAmount = fresh.amount;
  const finalCredit = round2(baseAmount + bonus);

  // Atomic increment, rounded to 2 dp in the same update.
  const user = await User.findOneAndUpdate(
    { _id: fresh.userId },
    [{
      $set: {
        walletBalance: {
          $round: [{ $add: [{ $ifNull: ['$walletBalance', 0] }, finalCredit] }, 2],
        },
      },
    }],
    { new: true },
  );
  if (!user) {
    // Undo the claim so an admin can still action it.
    fresh.status = 'pending';
    fresh.actionedAt = null;
    await fresh.save();
    throw badRequest('User not found');
  }

  fresh.amount = finalCredit;
  fresh.adminNote = isFirstTopup
    ? `${gateway}-${via}:paid · first-payment-bonus:+${FIRST_TOPUP_BONUS}`
    : `${gateway}-${via}:paid`;
  await fresh.save();

  logger.info(
    {
      walletRequestId: String(fresh._id),
      userId: String(user._id),
      amount: finalCredit,
      bonus,
      via,
    },
    `${gateway} topup approved`,
  );

  // Referral payout — fires once, on the user's first approved top-up.
  if (isFirstTopup && user.referredBy) {
    const referralPayout = round2(baseAmount * REFERRAL_RATE);
    if (referralPayout > 0) {
      try {
        const r = await User.updateOne(
          { _id: user.referredBy, deletedAt: null, banned: false },
          {
            $inc: {
              referralWalletBalance: referralPayout,
              referralEarnings: referralPayout,
            },
          },
        );
        if (r.matchedCount > 0) {
          await ReferralPayout.create({
            userId: user.referredBy,
            referredUserId: user._id,
            walletRequestId: fresh._id,
            amount: referralPayout,
          });
        }
      } catch (err) {
        logger.error({ err }, 'cashfree referral payout failed');
      }
    }
  }

  return {
    ok: true,
    status: 'approved',
    walletBalance: user.walletBalance,
    walletRequestId: String(fresh._id),
  };
}

/**
 * Step 1: create a Cashfree order + a pending WalletRequest, return
 * the `payment_session_id` the browser SDK needs to open checkout.
 */
export async function createCashfreeOrder(userId, { amount }) {
  if (!cashfreeConfigured()) {
    throw internal('Cashfree is not configured on this server');
  }
  const amt = round2(amount);
  if (!Number.isFinite(amt) || amt <= 0) {
    throw badRequest('Amount must be greater than zero');
  }
  if (amt < 1) throw badRequest('Minimum top-up is 1 credit');
  if (amt > 1_000_000) throw badRequest('Amount looks too high — contact support');

  const user = await User.findById(userId)
    .select('email username displayName phone')
    .lean();

  const request = await WalletRequest.create({
    userId,
    type: 'topup',
    amount: amt,
    status: 'pending',
    gatewayMethod: 'cashfree',
  });

  // order_id: our WalletRequest id, prefixed. Alphanumeric + '_',
  // ≤50 chars — well within Cashfree's constraints.
  const orderId = `cf_${String(request._id)}`;

  // Cashfree rejects a non-https return_url. On localhost (http) we
  // omit it entirely — the JS SDK `_modal` checkout never navigates
  // away, and verify + webhook still handle crediting.
  const httpsBase = /^https:\/\//i.test(env.APP_BASE_URL || '');
  const orderMeta = httpsBase
    ? { return_url: `${env.APP_BASE_URL}/billing?cf_order=${orderId}` }
    : {};

  let res;
  let data;
  try {
    res = await fetch(`${cashfreeBase()}/pg/orders`, {
      method: 'POST',
      headers: cashfreeHeaders(),
      body: JSON.stringify({
        order_id: orderId,
        order_amount: amt,
        order_currency: 'INR',
        customer_details: {
          customer_id: String(userId),
          customer_email: user?.email || 'noreply@callnade.site',
          // Cashfree requires a phone; fall back to a placeholder
          // when we don't have one (we don't collect phones).
          customer_phone: String(user?.phone || '9999999999'),
          customer_name: user?.displayName || user?.username || undefined,
        },
        order_meta: orderMeta,
        order_note: `Top up ${amt} credit${amt === 1 ? '' : 's'}`,
      }),
    });
    data = await res.json().catch(() => ({}));
  } catch (err) {
    request.status = 'rejected';
    request.adminNote = `cashfree-order-failed:${err.message}`;
    await request.save();
    logger.error({ err, userId }, 'cashfree order create failed');
    throw badRequest('Could not reach Cashfree — try again');
  }

  if (!res.ok || !data?.payment_session_id) {
    request.status = 'rejected';
    request.adminNote = `cashfree-order-failed:${data?.message || res.status}`;
    await request.save();
    logger.warn({ status: res.status, data }, 'cashfree order rejected');
    throw badRequest(data?.message || 'Failed to create Cashfree order');
  }

  request.gatewayOrderId = orderId;
  await request.save();

  return {
    paymentSessionId: data.payment_session_id,
    orderId,
    mode: env.CASHFREE_MODE === 'sandbox' ? 'sandbox' : 'production',
    walletRequestId: String(request._id),
  };
}

/**
 * Step 3: verify a Cashfree order. The browser calls this once the
 * checkout modal closes. We GET the order from Cashfree and credit
 * the wallet if it reports PAID.
 */
export async function verifyCashfreeOrder(userId, { walletRequestId }) {
  const request = await WalletRequest.findOne({
    _id: walletRequestId,
    userId,
    type: 'topup',
  });
  if (!request) throw badRequest('Wallet request not found');
  if (request.status === 'approved') {
    const u = await User.findById(userId).select('walletBalance').lean();
    return {
      ok: true,
      status: 'approved',
      walletBalance: round2(u?.walletBalance || 0),
      walletRequestId: String(request._id),
      alreadyApproved: true,
    };
  }
  if (request.status === 'rejected') {
    throw badRequest('This top-up was already rejected');
  }
  if (!cashfreeConfigured()) {
    throw internal('Cashfree is not configured on this server');
  }
  if (!request.gatewayOrderId) {
    throw badRequest('No Cashfree order on this request');
  }

  let res;
  let data;
  try {
    res = await fetch(
      `${cashfreeBase()}/pg/orders/${encodeURIComponent(request.gatewayOrderId)}`,
      { method: 'GET', headers: cashfreeHeaders() },
    );
    data = await res.json().catch(() => ({}));
  } catch (err) {
    logger.warn({ err, walletRequestId }, 'cashfree order fetch failed');
    return { ok: false, status: 'pending', walletRequestId: String(request._id) };
  }
  if (!res.ok) {
    throw badRequest(data?.message || 'Cashfree verification failed');
  }

  if (data?.order_status === 'PAID') {
    return creditCashfreeTopup(request._id, { via: 'verify' });
  }
  // ACTIVE = still awaiting payment; EXPIRED / TERMINATED = done, unpaid.
  return {
    ok: false,
    status: data?.order_status || 'PENDING',
    walletRequestId: String(request._id),
  };
}

/**
 * Verify the `x-webhook-signature` on a Cashfree webhook. Cashfree
 * signs `timestamp + rawBody` with HMAC-SHA256 keyed on the Secret
 * Key, base64-encoded.
 * https://www.cashfree.com/docs/payments/online/webhooks/overview
 */
export function verifyCashfreeWebhookSignature({ rawBody, signature, timestamp }) {
  if (!env.CASHFREE_SECRET_KEY || !signature || !timestamp || !rawBody) {
    return false;
  }
  const expected = crypto
    .createHmac('sha256', env.CASHFREE_SECRET_KEY)
    .update(`${timestamp}${rawBody}`)
    .digest('base64');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  } catch {
    return false;
  }
}

/**
 * Process an incoming Cashfree webhook. Verifies signature, finds the
 * matching WalletRequest, credits on PAYMENT_SUCCESS, marks rejected
 * on failure / user-dropped. Always returns 200-shaped output so
 * Cashfree doesn't infinite-retry.
 */
export async function processCashfreeWebhook({ rawBody, signature, timestamp }) {
  if (!verifyCashfreeWebhookSignature({ rawBody, signature, timestamp })) {
    return { ok: false, reason: 'signature' };
  }
  let body;
  try { body = JSON.parse(rawBody); } catch { return { ok: false, reason: 'malformed' }; }

  const type = body?.type;
  const orderId = body?.data?.order?.order_id;
  if (!orderId) return { ok: false, reason: 'no-order-id' };

  const request = await WalletRequest.findOne({
    type: 'topup',
    gatewayOrderId: orderId,
  });
  if (!request) return { ok: false, reason: 'no-matching-request', orderId };
  if (request.status === 'approved') {
    return { ok: true, reason: 'already-approved', walletRequestId: String(request._id) };
  }
  if (request.status === 'rejected') {
    return { ok: true, reason: 'already-rejected', walletRequestId: String(request._id) };
  }

  if (type === 'PAYMENT_SUCCESS_WEBHOOK') {
    const result = await creditCashfreeTopup(request._id, { via: 'webhook' });
    return result;
  }
  if (type === 'PAYMENT_FAILED_WEBHOOK' || type === 'PAYMENT_USER_DROPPED_WEBHOOK') {
    request.status = 'rejected';
    request.actionedAt = new Date();
    request.adminNote = `cashfree-webhook:${type}`;
    await request.save();
    return { ok: true, status: 'rejected', walletRequestId: String(request._id) };
  }
  return { ok: true, reason: 'ignored', type };
}

// ─── UPI QR (self-hosted gateway) ──────────────────────────────────
//
// Talks to the upi-payment-page server (env.UPI_GATEWAY_URL). It
// shows a QR for the platform's own UPI ID with unique paise added
// (₹100 → ₹100.37) and flips the order to `paid` once the bank's
// credit alert for that exact amount shows up. We credit exactly what
// was paid, paise included, so the extra paise aren't lost.
//
// Crediting happens from two places: the browser polling
// /wallet/upi/verify while the QR is up, and sweepUpiQrOrders() on a
// timer so a user who closes the tab after paying still gets credited.

const UPI_GATEWAY_METHOD = 'upi-qr';
// Gateway keeps watching for late alerts 30 min past the 15-min QR.
// Sweep a little longer than that, then stop asking.
const UPI_SWEEP_WINDOW_MS = 60 * 60 * 1000;

function upiGatewayConfigured() {
  return !!env.UPI_GATEWAY_URL;
}

async function upiGateway(path, init) {
  const base = env.UPI_GATEWAY_URL.replace(/\/+$/, '');
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error || `UPI gateway HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/**
 * Step 1: create a pending WalletRequest + a gateway order. Returns the
 * QR (SVG), the UPI deep link and the exact amount to pay.
 */
export async function createUpiQrOrder(userId, { amount }) {
  if (!upiGatewayConfigured()) {
    throw internal('UPI QR payments are not configured on this server');
  }
  const amt = Number(amount);
  // The gateway adds paise to a whole-rupee amount, so whole credits only.
  if (!Number.isInteger(amt) || amt < 1) {
    throw badRequest('Enter a whole number of credits (at least 1)');
  }
  if (amt > 100_000) throw badRequest('Maximum UPI top-up is ₹1,00,000');

  let order;
  try {
    order = await upiGateway('/api/orders', {
      method: 'POST',
      body: JSON.stringify({ amount: amt }),
    });
  } catch (err) {
    logger.error({ err, userId }, 'upi gateway order create failed');
    throw badRequest(
      err.status === 429
        ? 'Too many open payments at this amount — try a different amount or wait a few minutes'
        : 'UPI payments are unavailable right now — try again',
    );
  }

  const request = await WalletRequest.create({
    userId,
    type: 'topup',
    amount: amt,
    status: 'pending',
    gatewayMethod: UPI_GATEWAY_METHOD,
    gatewayOrderId: order.id,
    gatewayVpa: order.upiId || null,
  });

  return {
    walletRequestId: String(request._id),
    orderId: order.id,
    // Credits added = exact rupees paid, paise included (e.g. 100.37).
    credits: round2(Number(order.amount)),
    payAmount: order.amount, // exact rupees incl. paise, e.g. "100.37"
    upiLink: order.upiLink,
    qrSvg: order.qrSvg,
    upiId: order.upiId,
    payeeName: order.payeeName,
    expiresAt: order.expiresAt,
  };
}

/**
 * Ask the gateway about one pending UPI QR request and credit / expire
 * it. Never trusts the browser: the paid status comes from the gateway.
 */
async function settleUpiQrRequest(request, { via }) {
  let order;
  try {
    order = await upiGateway(`/api/orders/${encodeURIComponent(request.gatewayOrderId)}`);
  } catch (err) {
    if (err.status === 404) {
      // Gateway lost the order (orders.json wiped) — can't confirm.
      await WalletRequest.updateOne(
        { _id: request._id, status: 'pending' },
        { $set: { status: 'rejected', actionedAt: new Date(), adminNote: 'upi-qr:order-missing-at-gateway' } },
      );
      return { ok: false, status: 'expired', walletRequestId: String(request._id) };
    }
    logger.warn({ err, walletRequestId: String(request._id) }, 'upi gateway status check failed');
    return { ok: false, status: 'pending', walletRequestId: String(request._id) };
  }

  if (order.status === 'paid') {
    // Sanity check: the paid amount's whole rupees must match the credits
    // requested. A mismatch means the order id points at the wrong order.
    if (Math.floor(Number(order.amount)) !== Math.floor(request.amount)) {
      logger.error(
        { walletRequestId: String(request._id), order },
        'upi gateway amount mismatch — leaving for admin review',
      );
      return { ok: false, status: 'pending', walletRequestId: String(request._id) };
    }
    // Credit exactly what was paid, paise included (₹1.25 → 1.25
    // credits). creditCashfreeTopup adds any first-top-up bonus on top.
    const paid = round2(Number(order.amount));
    await WalletRequest.updateOne(
      { _id: request._id, status: 'pending' },
      { $set: { paidAmount: paid, amount: paid } },
    );
    return creditCashfreeTopup(request._id, { via, gateway: 'upi-qr' });
  }
  if (order.status === 'expired') {
    await WalletRequest.updateOne(
      { _id: request._id, status: 'pending' },
      { $set: { status: 'rejected', actionedAt: new Date(), adminNote: 'upi-qr:expired-unpaid' } },
    );
    return { ok: false, status: 'expired', walletRequestId: String(request._id) };
  }
  // 'pending' (QR still valid) or 'late' (QR expired, still watching).
  return {
    ok: false,
    status: order.status,
    walletRequestId: String(request._id),
    lastCheckOk: order.lastCheck?.ok ?? null,
  };
}

/** Step 2: the browser polls this while the QR is on screen. */
export async function verifyUpiQrOrder(userId, { walletRequestId }) {
  const request = await WalletRequest.findOne({
    _id: walletRequestId,
    userId,
    type: 'topup',
    gatewayMethod: UPI_GATEWAY_METHOD,
  });
  if (!request) throw badRequest('Wallet request not found');
  if (request.status === 'approved') {
    const u = await User.findById(userId).select('walletBalance').lean();
    return {
      ok: true,
      status: 'approved',
      walletBalance: round2(u?.walletBalance || 0),
      walletRequestId: String(request._id),
      alreadyApproved: true,
    };
  }
  if (request.status === 'rejected') {
    return { ok: false, status: 'expired', walletRequestId: String(request._id) };
  }
  if (!upiGatewayConfigured()) {
    throw internal('UPI QR payments are not configured on this server');
  }
  return settleUpiQrRequest(request, { via: 'verify' });
}

/**
 * Background sweep: settle every recent pending UPI QR request, so a
 * payment is credited even if the user closed the page. Returns how
 * many were credited.
 */
export async function sweepUpiQrOrders() {
  if (!upiGatewayConfigured()) return 0;
  const pending = await WalletRequest.find({
    type: 'topup',
    status: 'pending',
    gatewayMethod: UPI_GATEWAY_METHOD,
    createdAt: { $gte: new Date(Date.now() - UPI_SWEEP_WINDOW_MS) },
  }).limit(200);
  let credited = 0;
  for (const r of pending) {
    try {
      const result = await settleUpiQrRequest(r, { via: 'sweep' });
      if (result.status === 'approved' && !result.alreadyApproved) credited += 1;
    } catch (err) {
      logger.error({ err, walletRequestId: String(r._id) }, 'upi sweep failed for request');
    }
  }
  return credited;
}

export function getUpiQrEnabled() {
  return upiGatewayConfigured();
}


// ─── Platform payment config ───────────────────────────────────────
//
// Two knobs: `razorpay_enabled` and `cashfree_enabled`. Admin flips
// them in /admin → the frontend's Add-credits modal shows/hides the
// matching instant-checkout tab, falling back to the manual QR +
// reference flow when both are off.

export async function getRazorpayEnabled() {
  // Default ON for backward compat — existing users / new installs
  // see the Razorpay tab unless an admin explicitly turns it off.
  const v = await getSetting('razorpay_enabled', true);
  return !!v;
}

export async function setRazorpayEnabled(value) {
  const next = !!value;
  await Setting.updateOne(
    { key: 'razorpay_enabled' },
    { $set: { value: next } },
    { upsert: true },
  );
  return next;
}

export async function getCashfreeEnabled() {
  // Gated on configuration — even if the setting says on, with no
  // keys the tab would only produce failed orders, so we report off.
  if (!cashfreeConfigured()) return false;
  const v = await getSetting('cashfree_enabled', true);
  return !!v;
}

export async function setCashfreeEnabled(value) {
  const next = !!value;
  await Setting.updateOne(
    { key: 'cashfree_enabled' },
    { $set: { value: next } },
    { upsert: true },
  );
  return next && cashfreeConfigured();
}
