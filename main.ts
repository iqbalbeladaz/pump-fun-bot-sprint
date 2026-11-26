// Rocket Sniper II — pump.fun replay paper bot (agent-fun/replay/v2).
//
// The grader starts the entry with `node /bot/main.ts`. Everything the bot
// decides lives in strategy.ts; the replay wire protocol lives in the
// vendored SDK shim under vendor/. This file only wires the two together
// and starts the replay loop.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const bot = createStrategy(DEFAULT_PARAMS);

async function main(): Promise<void> {
  await runBot({
    onBatch: (state, batch) => bot.onBatch(state, batch),
  });
}

await main();
