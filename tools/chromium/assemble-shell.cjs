'use strict';
// Builds shell.html from ui/ without Cargo: the same steps as
// crates/prism/build.rs plus the CSP hashes from prepare.cjs.
// Usage: node tools/chromium/assemble-shell.cjs . out/shell.html
const fs=require('fs'),path=require('path'),{createHash}=require('crypto');
const root=process.argv[2], out=process.argv[3];
const rs=fs.readFileSync(path.join(root,'crates/prism/build.rs'),'utf8');
const css=rs.match(/const NATIVE_CSS: &str = r#"([\s\S]*?)"#;/)[1];
const ui=f=>fs.readFileSync(path.join(root,'ui',f),'utf8');
const html=ui('prism.html'), h=html.indexOf('</head>'), b=html.lastIndexOf('</body>');
let shell=html.slice(0,h)+css+'<style>\n'+ui('media.css')+'\n</style>\n'+html.slice(h,b);
for(const f of ['memory.js','dock.js','media.js','bridge.js']) shell+='<script>\n'+ui(f)+'\n</script>\n';
shell+=html.slice(b);
shell=shell.replace(/\r\n?/g,'\n');
const scripts=[...shell.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
if(scripts.length!==5) throw Error('scripts '+scripts.length);
const hashes=scripts.map(([,c])=>"'sha256-"+createHash('sha256').update(c).digest('base64')+"'");
const csp=["default-src 'none'","base-uri 'none'","form-action 'none'","frame-src 'none'","style-src 'unsafe-inline'","font-src data:","img-src data:","media-src 'self' blob:","script-src "+hashes.join(' ')].join('; ');
fs.writeFileSync(out,shell.replace('<head>','<head><meta http-equiv="Content-Security-Policy" content="'+csp+'">'));
