// Builds the server bundle (dist/server.js) and the web app (dist/public).
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dist = "dist";
rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, "public", "assets"), { recursive: true });

await build({
  entryPoints: ["server/index.ts"],
  outfile: join(dist, "server.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  packages: "external",
  sourcemap: true,
  logLevel: "warning",
});

const result = await build({
  entryPoints: { app: "client/src/main.ts", style: "client/src/style.css" },
  outdir: join(dist, "public", "assets"),
  entryNames: "[name]-[hash]",
  bundle: true,
  minify: true,
  format: "esm",
  target: ["es2022", "safari16"],
  metafile: true,
  sourcemap: false,
  legalComments: "none",
  logLevel: "warning",
});

const outputs = Object.keys(result.metafile.outputs).map((p) => p.replace(join(dist, "public"), "").replace(/\\/g, "/"));
const js = outputs.find((p) => /\/app-.*\.js$/.test(p));
const css = outputs.find((p) => /\/style-.*\.css$/.test(p));

// Static files (icons, manifest)
cpSync("client/public", join(dist, "public"), { recursive: true });

// Subresource Integrity: the browser refuses to run the script if its bytes differ from this hash.
const sri = (p) => "sha384-" + createHash("sha384").update(readFileSync(join(dist, "public", p))).digest("base64");
const html = readFileSync("client/index.html", "utf8")
  .replace("%APP_JS%", js).replace("%APP_JS_SRI%", sri(js))
  .replace("%APP_CSS%", css).replace("%APP_CSS_SRI%", sri(css));
writeFileSync(join(dist, "public", "index.html"), html);

// Service worker: caches the app shell so the installed app opens fast and uses a known copy of the code.
const shell = ["/", js, css, "/manifest.webmanifest", ...readdirSync("client/public/icons").map((f) => `/icons/${f}`)];
const version = createHash("sha256").update(shell.join("|") + html).digest("hex").slice(0, 12);
const sw = readFileSync("client/sw.js", "utf8").replace("%VERSION%", version).replace("%SHELL%", JSON.stringify(shell));
writeFileSync(join(dist, "public", "sw.js"), sw);

console.log(`Built server and web app (${version}).`);
