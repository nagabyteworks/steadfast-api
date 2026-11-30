import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const apiDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");

