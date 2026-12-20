// Only the reviewed upstream files packaged with this SDK are loaded.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let native;
export function getNeonBinary() {
  return native ??= require(`./${process.platform}-${process.arch}.node`);
}
