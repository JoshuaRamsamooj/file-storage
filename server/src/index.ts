import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createServices, startMaintenance } from './container.js';
import { createLogger } from './logger.js';

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.logLevel, { service: 'file-storage' });
  const services = await createServices(config, logger);
  const app = createApp(services);
  const stopMaintenance = startMaintenance(services);

  const server = app.listen(config.port, config.host, () => {
    logger.info('server.started', { host: config.host, port: config.port, dataDir: config.dataDir });
  });
  // Large chunks over slow links can take a while; Node's 5-minute default is too tight.
  server.requestTimeout = 30 * 60 * 1000;
  server.keepAliveTimeout = 65_000;

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('server.stopping', { signal });
    stopMaintenance();
    server.close(() => {
      services.close();
      logger.info('server.stopped');
      process.exit(0);
    });
    // Keep-alive connections become idle as in-flight requests finish; close
    // them as they do so shutdown isn't held up by idle browser sockets.
    server.closeIdleConnections();
    const sweeper = setInterval(() => server.closeIdleConnections(), 250);
    sweeper.unref();
    // Give in-flight transfers a bounded grace period.
    setTimeout(() => {
      logger.warn('server.forced_shutdown');
      server.closeAllConnections();
    }, 15_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
