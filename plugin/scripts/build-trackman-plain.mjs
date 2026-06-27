import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(root, "src/code.trackman.plain.js");
const dist = resolve(root, "dist/code.js");
const deployPath = process.env.FIGMA_PLUGIN_DEPLOY_PATH?.trim();

mkdirSync(resolve(root, "dist"), { recursive: true });
copyFileSync(source, dist);

const targets = [dist];
if (deployPath) {
  copyFileSync(source, deployPath);
  targets.push(deployPath);
}

console.log("TrackMan plain plugin copied to:\n- " + targets.join("\n- "));
