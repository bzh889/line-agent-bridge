import { DatabaseSync } from 'node:sqlite';
const d = new DatabaseSync(':memory:');
console.log(d.prepare('select 1 as x').get(), typeof crypto.subtle, typeof Request);
