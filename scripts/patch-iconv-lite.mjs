import fs from 'node:fs';
import path from 'node:path';

// Wrangler's Node compatibility runtime exposes process.versions.node.
// iconv-lite 0.4.x interprets that as a full Node runtime, but its
// browser-field exclusions make Wrangler replace its Node stream adapters
// with empty modules. Remove only those exclusions so the Node adapters are
// bundled for Cloudflare's nodejs_compat runtime.
const packageFiles = [
  'node_modules/iconv-lite/package.json',
  'node_modules/body-parser/node_modules/iconv-lite/package.json',
  'node_modules/raw-body/node_modules/iconv-lite/package.json',
];

for (const relativePath of packageFiles) {
  const filePath = path.resolve(relativePath);
  if (!fs.existsSync(filePath)) continue;

  const pkg = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (pkg.name !== 'iconv-lite' || !pkg.browser) continue;

  delete pkg.browser;
  fs.writeFileSync(filePath, `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(`Patched ${relativePath} for Cloudflare Workers Node compatibility.`);
}
