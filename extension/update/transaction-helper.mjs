// No standalone install mode or command-line trust decisions.
import { runHelper } from './transaction.mjs';

if (process.connected && process.argv.length === 2) {
  const timeout = setTimeout(() => process.exit(1), 20000);
  process.once('message', async message => {
    clearTimeout(timeout);
    try {
      const result = await runHelper(message);
      process.exitCode = result === 'committed' ? 0 : 1;
    } catch { process.exitCode = 1; }
    finally { if (process.connected) process.disconnect(); }
  });
} else process.exitCode = 1;
