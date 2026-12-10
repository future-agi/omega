// Local command oracle workload. Fixed inputs only; no providers or network.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
const [request,effectPath,mode]=process.argv.slice(2);
const r=JSON.parse(fs.readFileSync(request,'utf8'));
const e=JSON.parse(fs.readFileSync(effectPath,'utf8'));
const digest=createHash('sha256').update(e.payload).digest('hex');
process.exit(mode==='pass'&&e.task_id===r.id&&digest===r.payload_sha256&&e.payload===r.payload?0:3);
