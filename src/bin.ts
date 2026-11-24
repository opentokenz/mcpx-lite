import { main } from './index.js';
import { errorMessage } from './errors.js';

try {
  await main();
} catch (error) {
  process.stderr.write(`mcpx-lite: ${errorMessage(error)}\n`);
  process.exitCode = 1;
}
