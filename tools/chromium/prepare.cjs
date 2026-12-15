'use strict';
// Consume the same shell and fixed page probes as the CEF build. The host
// never accepts a path or JavaScript expression from a site or shell message.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function extractProbe(source, name) {
  const marker = 'const ' + name + ': &str = r#"';
  const start = source.indexOf(marker);
  const end = source.indexOf('"#;', start + marker.length);
  if (start < 0 || end < 0 || source.lastIndexOf(marker) !== start) throw Error('Missing or ambiguous ' + name);
  return source.slice(start + marker.length, end);
}
function protectShell(raw) {
  const html = raw.replace(/\r\n?/g, '\n');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  if (scripts.length !== 5 || !html.includes('window.prismHost.listen') || !html.includes('<head>')) {
    throw Error('Unrecognized Prism shell');
  }
  const hashes = scripts.map(([, code]) => "'sha256-" + createHash('sha256').update(code).digest('base64') + "'");
  const csp = [
    "default-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-src 'none'",
    "style-src 'unsafe-inline'", "font-src data:", "img-src data:", "media-src 'self' blob:",
    "script-src " + hashes.join(' '),
  ].join('; ');
  return html.replace('<head>', '<head><meta http-equiv="Content-Security-Policy" content="' + csp + '">');
}
function playerPage(raw) {
  const faces = raw.match(/@font-face\s*\{[^}]+\}/g);
  if (!faces?.length) throw Error('Missing Prism fonts');
  const page = fs.readFileSync(path.join(__dirname,'../../ui/player.html'),'utf8');
  return page.replace('/* prism-fonts */',()=>faces.join('\n')).replace(/\r\n?/g,'\n');
}
if (require.main === module) {
  const [shellFile, output] = process.argv.slice(2);
  const source = file => fs.readFileSync(path.join(__dirname, '../../crates/prism/src', file), 'utf8');
  const probes = {
    media: extractProbe(source('media_probe.rs'), 'MEDIA_EXPRESSION'),
    idle: extractProbe(source('tabs.rs'), 'IDLE_EXPRESSION'),
  };
  const raw = fs.readFileSync(shellFile, 'utf8');
  fs.writeFileSync(path.join(output, 'shell.html'), protectShell(raw));
  fs.writeFileSync(path.join(output, 'player.html'), playerPage(raw));
  fs.writeFileSync(path.join(output, 'probes.json'), JSON.stringify(probes));
}
module.exports = { extractProbe, protectShell, playerPage };
