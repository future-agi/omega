
import { load } from '../runs/finance-adapter.mjs';
const tasks = load();
console.log(JSON.stringify(tasks.map(t => ({id: t.id, question: t.question.slice(0, 50), gold: t._gold})), null, 2));
