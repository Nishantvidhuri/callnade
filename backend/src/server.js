import { createServer } from 'node:http';
import { app } from './app.js';
import { env } from './config/env.js';
import { connectDb, disconnectDb } from './config/db.js';
import { logger } from './config/logger.js';
import { disconnectRedis } from './config/redis.js';
import { closeQueues } from './queues/queues.js';
import { scheduleRecurring } from './queues/schedule.js';
import { attachSocketServer } from './realtime/socket.js';
import { sweepUpiQrOrders } from './services/wallet.service.js';

async function start() {
  await connectDb();
  await scheduleRecurring();

  const httpServer = createServer(app);
  attachSocketServer(httpServer);

  httpServer.listen(env.PORT, () => {
    logger.info(`API + socket listening on :${env.PORT} (${env.NODE_ENV})`);
  });

  // Credit UPI QR top-ups even when the payer closed the page.
  let upiSweep = null;
  if (env.UPI_GATEWAY_URL) {
    let sweeping = false;
    upiSweep = setInterval(async () => {
      if (sweeping) return;
      sweeping = true;
      try {
        const n = await sweepUpiQrOrders();
        if (n) logger.info({ credited: n }, 'upi sweep credited top-ups');
      } catch (err) {
        logger.error({ err }, 'upi sweep failed');
      } finally {
        sweeping = false;
      }
    }, 30_000);
    upiSweep.unref();
    logger.info(`UPI QR gateway: ${env.UPI_GATEWAY_URL}`);
  }

  const shutdown = async (signal) => {
    logger.info({ signal }, 'shutting down');
    if (upiSweep) clearInterval(upiSweep);
    httpServer.close(async () => {
      await closeQueues().catch(() => {});
      await disconnectRedis().catch(() => {});
      await disconnectDb().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

start().catch((err) => {
  logger.error({ err }, 'failed to start');
  process.exit(1);
});
