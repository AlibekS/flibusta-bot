// Подменяет платформенный модуль 'sdk' (вне Telegram его нет) фейком.
import { registerHooks } from 'node:module';

const fake = new URL('./fake-sdk.js', import.meta.url).href;
registerHooks({
  resolve: (name, ctx, next) => (name === 'sdk' ? { url: fake, shortCircuit: true } : next(name, ctx)),
});
