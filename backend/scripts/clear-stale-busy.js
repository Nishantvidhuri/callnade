#!/usr/bin/env node
/**
 * One-off cleanup for stranded `busy:{userId}` Redis keys.
 *
 * Before the disconnect-driven teardown was added to call.handlers.js,
 * closing the browser mid-call never ran endCall(), so the busy flag
 * sat in Redis for its full 6h TTL — leaving creators stuck showing
 * "busy" long after the call was over. This wipes every busy key so
 * presence recomputes cleanly. Any genuinely-active call will re-clear
 * its own key on hangup as usual (del is idempotent).
 *
 *   cd backend
 *   node scripts/clear-stale-busy.js          # dry-run preview
 *   node scripts/clear-stale-busy.js --apply  # commit
 */
import 'dotenv/config';
import { Redis } from 'ioredis';
import { env } from '../src/config/env.js';

const APPLY = process.argv.includes('--apply');

async function main() {
  const redis = new Redis(env.REDIS_URL);

  // SCAN (not KEYS) so we never block Redis on a large keyspace.
  const found = [];
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', 'busy:*', 'COUNT', 200);
    cursor = next;
    found.push(...batch);
  } while (cursor !== '0');

  if (!found.length) {
    console.log('No busy:* keys present — nothing to clear.');
    await redis.quit();
    return;
  }

  console.log(`Found ${found.length} busy key(s):`);
  for (const k of found) console.log(`  ${k}`);

  if (!APPLY) {
    console.log('\nDRY RUN — re-run with --apply to delete them.');
    await redis.quit();
    return;
  }

  await redis.del(...found);
  console.log(`\nCleared ${found.length} busy key(s).`);
  await redis.quit();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
