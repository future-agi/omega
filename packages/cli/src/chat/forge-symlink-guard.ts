/**
 * Forge confinement, symlink half. Node's `--permission --allow-fs-read=<root>` follows a symlink that sits
 * inside the allowed directory even when it points outside it, so a link planted in the root (by a shell tool;
 * the forged tool itself cannot write or spawn) would hand the tool any file the host can read.
 *
 * The guard runs as its OWN confined `node -e` spawn that finishes before the tool's spawn starts, so model-written
 * code is never parsed into the scope the guard runs in (a hoisted `function require` cannot shadow it). It walks the root with
 * lstat/readlink only (all inside the allowed directory), resolves each link component by component, and
 * refuses the run when any link leaves the root, cannot be resolved, loops, or the tree is too large to verify.
 * It fails closed: an error while checking is a refusal. Hard links cannot be told apart from files and need
 * write access to plant; a link planted after the check by a concurrent tool is the remaining window.
 * Every directory is walked, `node_modules` and `.git` included (a shell tool could plant a link there). A link
 * whose absolute target is under a prefix in the allow list (e.g. a uv python dir for a `.venv`) is accepted.
 * A link planted between the check and the tool's spawn is the remaining window.
 */

import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * Directories a link inside the root may point into: the `node_modules/.pnpm` store of the root or any ancestor
 * (a pnpm workspace), plus `OMEGA_FORGE_LINK_ALLOW` (path-delimited, e.g. a uv python dir for a `.venv`).
 * Decided by the link's TARGET, never by the name of the directory holding the link.
 *
 * This runs on the host, unconfined, so a store counts only when `node_modules` and `.pnpm` are real directories
 * (not links) and the store's real path is its own: a shell tool that planted `node_modules/.pnpm -> /` must not
 * put `/` on the list.
 */
export function forgeLinkAllowList(root: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const out = new Set<string>();
  for (let dir = root; ; dir = path.dirname(dir)) {
    const store = realPnpmStore(dir);
    if (store !== undefined) out.add(store);
    if (path.dirname(dir) === dir) break;
  }
  for (const extra of (env.OMEGA_FORGE_LINK_ALLOW ?? "").split(path.delimiter)) if (path.isAbsolute(extra)) out.add(path.normalize(extra));
  return [...out];
}

/** `<dir>/node_modules/.pnpm` as a real path, when both are real directories and no link leads there; else undefined. */
function realPnpmStore(dir: string): string | undefined {
  try {
    const modules = path.join(dir, "node_modules");
    const store = path.join(modules, ".pnpm");
    if (!lstatSync(modules).isDirectory() || !lstatSync(store).isDirectory()) return undefined;
    const real = realpathSync(store);
    return real === path.join(realpathSync(dir), "node_modules", ".pnpm") ? real : undefined;
  } catch {
    return undefined; // missing or unreadable: not allowed
  }
}

/** Exit status the prelude uses, so a refusal is told apart from a tool's own exit codes (3: threw, 4: no run()). */
export const FORGE_LINK_REFUSED_EXIT = 5;
/** Entries the walk may visit before the root counts as too large to verify. */
export const FORGE_LINK_WALK_LIMIT = 100_000;

/** The prelude source for a walk limit (a parameter so a test can reach the limit cheaply). */
// Plain ES5-ish source (not Function#toString of TS) so a transpiler's helpers can never leak into the child.
// `closed` folders are not walked: the tool cannot read them (team-tool-closed-files.ts), and the host may hide them from this process too.
export const forgeLinkGuardPrelude = (walkLimit: number = FORGE_LINK_WALK_LIMIT, allowTargets: readonly string[] = [], closed: readonly string[] = []): string => `;(function(){try{
var fs=require('fs'),path=require('path'),root=fs.realpathSync(process.cwd()),limit=${walkLimit},allow=${JSON.stringify(allowTargets)},closed=${JSON.stringify(closed)};
function inside(p){return p===root||p.indexOf(root+path.sep)===0;}
function ok(n){return allow.some(function(a){return n===a||n.indexOf(a+path.sep)===0;});}
function refuse(m){process.stderr.write('forged tool refused: '+m);process.exit(${FORGE_LINK_REFUSED_EXIT});}
function real(start,rest){
  var cur=start,queue=rest.split(path.sep).filter(Boolean),hops=0;
  while(queue.length){
    var part=queue.shift();
    if(part==='.')continue;
    if(part==='..'){if(cur===root)return null;cur=path.dirname(cur);continue;}
    var next=path.join(cur,part),st;
    try{st=fs.lstatSync(next);}catch(e){if(e&&e.code==='ENOENT'){cur=next;continue;}return null;}
    if(st.isSymbolicLink()){
      if(++hops>40)return null;
      var t=fs.readlinkSync(next);
      if(path.isAbsolute(t)){
        var n=path.normalize(t);
        // macOS spells /var, /tmp and /etc through /private (fs.realpath is not allowed outside the root here)
        if(!inside(n)&&process.platform==='darwin'&&['/var','/tmp','/etc'].some(function(q){return n===q||n.indexOf(q+'/')===0;})&&inside('/private'+n))n='/private'+n;
        if(!inside(n)){if(ok(n))return n;return null;}
        cur=root;t=path.relative(root,n);
      }
      queue=t.split(path.sep).filter(Boolean).concat(queue);
    }else cur=next;
  }
  return cur;
}
var stack=[root],seen=0;
while(stack.length){
  var dir=stack.pop(),ents=fs.readdirSync(dir,{withFileTypes:true});
  for(var j=0;j<ents.length;j++){
    if(++seen>limit)refuse('the sandbox root has more than '+limit+' entries, too many to check for links that leave it');
    var full=path.join(dir,ents[j].name);
    if(ents[j].isSymbolicLink()){if(real(root,path.relative(root,full))===null)refuse('the link '+path.relative(root,full)+' leaves the sandbox root');}
    else if(ents[j].isDirectory()&&!ents[j].isSymbolicLink()&&closed.indexOf(full)<0)stack.push(full);
  }
}
}catch(e){process.stderr.write('forged tool refused: could not verify the sandbox root has no links out of it ('+String(e&&e.message||e)+')');process.exit(${FORGE_LINK_REFUSED_EXIT});}})();
`;

export const FORGE_LINK_GUARD_PRELUDE = forgeLinkGuardPrelude();
