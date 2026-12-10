"""INERT SELF-TEST SEED (scripts/ci/security/selftest): SQL built by string concatenation
from request input. Never imported or run; it exists so Semgrep
(and CodeQL on the public repository) prove they fire. The real scan drops this path only."""
import sqlite3

from flask import Flask, request

app = Flask(__name__)


@app.route("/seed/users")
def seed_users():
    user_id = request.args.get("id")
    conn = sqlite3.connect(":memory:")
    query = "SELECT name FROM users WHERE id = '" + user_id + "'"
    return str(conn.execute(query).fetchall())
