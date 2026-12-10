// INERT SELF-TEST SEED (scripts/ci/security/selftest): the TypeScript form of the SQL
// string-building seed. Never imported, built or run.
import express, { Request, Response } from "express";
import { Pool } from "pg";

const app = express();
const pool = new Pool();

app.get("/seed/users", async function seedUsers(req: Request, res: Response) {
  const rows = await pool.query(`SELECT name FROM users WHERE id = '${req.query.id}'`);
  res.json(rows.rows);
});

export default app;
