// Test hook: makes `better-sqlite3` behave like an install whose native build script was blocked
// (npm 12 default): importing works, opening a database throws the real bindings error text.
import { registerHooks } from 'node:module';

const fake = new URL('./fake-better-sqlite3.mjs', import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'better-sqlite3') return { url: fake, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
