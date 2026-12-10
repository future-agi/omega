// INERT SELF-TEST SEED (scripts/ci/security/selftest): SQL built by string concatenation from
// request input. Never imported, built or run; it exists so the SAST tools prove
// they fire (Semgrep; CodeQL on the public repository). The real scan drops this path only.
const express = require("express");
const { Pool } = require("pg");

const app = express();
const pool = new Pool();

app.get("/seed/users", async function seedUsers(req, res) {
  const rows = await pool.query("SELECT name FROM users WHERE id = '" + req.query.id + "'");
  res.json(rows.rows);
});

module.exports = app;
