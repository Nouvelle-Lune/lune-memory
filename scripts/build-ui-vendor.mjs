import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outFile = resolve(packageRoot, "dist/ui/vendor/d3-force.js");

mkdirSync(dirname(outFile), { recursive: true });

await build({
    stdin: {
        contents: 'export * from "d3-force";\n',
        resolveDir: packageRoot,
        loader: "js",
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    minify: true,
    outfile: outFile,
});
