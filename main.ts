// Entrypoint for agent-fun/replay/v2 (Node 22 native TypeScript, zero external dependencies).
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
