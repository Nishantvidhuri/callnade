import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(4000),
  MONGO_URI: z.string().min(1),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  LOG_LEVEL: z.string().default('info'),

  JWT_ACCESS_SECRET: z.string().min(16),
  JWT_REFRESH_SECRET: z.string().min(16),
  JWT_ACCESS_TTL: z.string().default('15m'),
  // Effectively forever. With rolling refresh (a new refresh token
  // is minted on every /auth/refresh call), a user is never logged
  // out as long as they open the app at least once every 10 years.
  // Bump higher if you ever need to.
  JWT_REFRESH_TTL: z.string().default('3650d'),

  REDIS_URL: z.string().default('redis://127.0.0.1:6379'),

  S3_BUCKET: z.string().default(''),
  S3_REGION: z.string().default('us-east-1'),
  S3_ACCESS_KEY_ID: z.string().default(''),
  S3_SECRET_ACCESS_KEY: z.string().default(''),
  S3_ENDPOINT: z.string().default(''),
  CDN_BASE_URL: z.string().default(''),

  TURN_SECRET: z.string().default(''),
  TURN_HOST: z.string().default(''),
  TURN_TTL_SEC: z.coerce.number().default(600),

  // Razorpay payment-gateway credentials. Empty in dev / when wallet
  // top-ups are admin-mediated; required for the live /wallet/order
  // and /wallet/verify endpoints to work. The KEY_SECRET MUST never
  // ship to the frontend — only KEY_ID is exposed there.
  RAZORPAY_KEY_ID: z.string().default(''),
  RAZORPAY_KEY_SECRET: z.string().default(''),
  // Webhook secret you set in the Razorpay dashboard
  // (Settings → Webhooks). Verifies the `x-razorpay-signature`
  // header on incoming webhooks so a random caller can't fake a
  // "payment captured" event and credit a wallet.
  RAZORPAY_WEBHOOK_SECRET: z.string().default(''),

  // Cashfree payment-gateway credentials. APP_ID + SECRET_KEY come
  // from the Cashfree dashboard (Developers → API Keys). SECRET_KEY
  // MUST stay backend-only — the frontend only ever receives a
  // short-lived `payment_session_id`. MODE is 'production' or
  // 'sandbox'. Empty in dev / when Cashfree isn't used.
  CASHFREE_APP_ID: z.string().default(''),
  CASHFREE_SECRET_KEY: z.string().default(''),
  CASHFREE_MODE: z.enum(['production', 'sandbox']).default('production'),

  // Self-hosted UPI QR gateway (the upi-payment-page server). It makes
  // a QR for our own UPI ID with unique paise and marks the order paid
  // when the bank's credit alert arrives. Base URL only, e.g.
  // http://localhost:4242. Empty = the UPI QR tab is hidden. Keep this
  // server private (localhost / internal network): callnade trusts
  // its "paid" status.
  UPI_GATEWAY_URL: z.string().default(''),

  // Public base URL of the site — used to build the Cashfree
  // return_url the user lands on after paying.
  APP_BASE_URL: z.string().default('https://callnade.site'),

  // Google OAuth client ID for Sign-in-with-Google. Public (also
  // exposed to the frontend as VITE_GOOGLE_CLIENT_ID), no secret
  // needed for the ID-token verification flow we're using.
  GOOGLE_CLIENT_ID: z.string().default(''),

  // ZegoCloud RTC. App ID is public (frontend reads it via
  // VITE_ZEGO_APP_ID); Server Secret is used to mint per-user
  // tokens via token04 and MUST stay backend-only.
  ZEGO_APP_ID: z.coerce.number().default(0),
  ZEGO_SERVER_SECRET: z.string().default(''),
  ZEGO_TOKEN_TTL_SEC: z.coerce.number().default(3 * 60 * 60), // 3h, longer than any call

  // Agora RTC. App ID is public (the frontend embeds it via
  // VITE_AGORA_APP_ID). The App Certificate signs RTC tokens and
  // must stay backend-only. New /agora-test sandbox route uses
  // these; once we cut over for real calls we'll just keep using
  // the same envs.
  AGORA_APP_ID: z.string().default(''),
  AGORA_APP_CERT: z.string().default(''),
  AGORA_TOKEN_TTL_SEC: z.coerce.number().default(3 * 60 * 60), // 3h
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid env:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
