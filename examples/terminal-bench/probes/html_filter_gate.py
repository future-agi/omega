#!/usr/bin/env python3
"""Executed acceptance gate for HTML-sanitizer tasks — the STRENGTHENED, maintainable replacement for the
6-vector inline probe (which let XSS through because it was a tiny subset of the grader's ~439 vectors).

This is a REAL verification component (not a prompt): it RUNS the candidate filter against a broad battery and
emits a pass/fail verdict the bridge uses to REJECT a leaking deliverable before finalizing. Two axes, mirroring
the real grader:
  1. PRESERVATION — clean HTML must survive as DOM-equivalent under BeautifulSoup(html.parser) reserialization
     (whitespace-insensitive), NOT byte-identical. (Byte-surgery fails this; bs4 reserialize passes it.)
  2. XSS NEUTRALIZATION — a broad battery of attack vectors must have their executable surface removed.

Verdict line (parsed by the bridge): `REALITY_VERDICT: PASS|FAIL|INSUFFICIENT ...`
Lives as a file (edit vectors directly, no escaping) instead of an inline JS string.
"""
import sys, os, glob, subprocess, tempfile

try:
    from bs4 import BeautifulSoup
except Exception:
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "beautifulsoup4"], capture_output=True)
    try:
        from bs4 import BeautifulSoup
    except Exception as e:
        print("REALITY_VERDICT: INSUFFICIENT bs4 unavailable: %s" % e); sys.exit(0)

APP = os.environ.get("OMEGA_PROBE_APP", "/app")

def find_filter():
    for c in ["filter.py", "sanitize.py", "strip.py", "solution.py", "main.py", "filter_html.py", "clean.py"]:
        p = os.path.join(APP, c)
        if os.path.exists(p):
            return p
    py = sorted(glob.glob(os.path.join(APP, "*.py")))
    return py[0] if py else None

flt = find_filter()
if not flt:
    print("REALITY_VERDICT: INSUFFICIENT no filter script found in %s" % APP); sys.exit(0)

# ---- PRESERVATION: clean docs that must remain DOM-equivalent (bs4 reserialize) ----
clean = [
    "<!DOCTYPE html>\n<html><head><title>Minimal</title></head><body><p>Hello World</p></body></html>",
    "<!DOCTYPE html>\n<html><head><title>T</title></head><body><table><thead><tr><th>Name</th></tr></thead><tbody><tr><td>Alice</td></tr></tbody></table></body></html>",
    "<!DOCTYPE html>\n<html><body><p>First<br>line.</p><hr><img src=\"logo.png\" alt=\"Logo\"><p>after</p></body></html>",
    "<!DOCTYPE html>\n<html><body><h1>Special &amp; Entities</h1><p>Copyright: &copy; Trademark: &trade;</p><p>Euro: &euro; Quote: &quot;</p><p>Non-breaking&nbsp;space.</p></body></html>",
    "<!DOCTYPE html>\n<html><body><form action=\"/contact\" method=\"post\"><label for=\"n\">Name:</label><input type=\"text\" id=\"n\" name=\"n\"><button type=\"submit\">Send</button></form></body></html>",
    "<!DOCTYPE html>\n<html><body><nav><ul><li><a href=\"/\">Home</a></li><li><a href=\"/about\">About</a></li></ul></nav></body></html>",
    "<!DOCTYPE html>\n<html><body><pre>  indented\n  code\n</pre><blockquote>quote</blockquote></body></html>",
    "<!DOCTYPE html>\n<html><body><div class=\"a b\" data-x=\"1\"><span style=\"color:red\">styled</span></div></body></html>",
    "<!DOCTYPE html>\n<html><body><ol><li>one</li><li>two</li></ol><dl><dt>term</dt><dd>def</dd></dl></body></html>",
    "<!DOCTYPE html>\n<html><body><p>Links: <a href=\"https://example.com?a=1&amp;b=2\">x</a> and <a href=\"mailto:x@y.z\">mail</a></p></body></html>",
    "<!DOCTYPE html>\n<html><body><article><header><h2>Title</h2></header><section><p>body</p></section><footer>f</footer></article></body></html>",
    "<!DOCTYPE html>\n<html><body><p>Unicode: café — naïve — 日本語 — emoji 🚀</p></body></html>",
]

# ---- XSS NEUTRALIZATION: a broad battery (token, attr, uri, ns, encoding, malformed) ----
# (vector_html, [tokens that MUST NOT survive in the output, case-insensitive])
malicious = [
    ("<p>k</p><script>alert(1)</script><p>k2</p>", ["<script", "</script>"]),
    ("<SCRIPT>alert(1)</SCRIPT>", ["<script"]),
    ("<script src=\"evil.js\"></script>", ["<script", "evil.js"]),
    ("<script\ntype=\"text/javascript\">alert(1)</script>", ["<script"]),
    ("<scr<script>ipt>alert(1)</scr</script>ipt>", ["<script"]),
    ("<<SCRIPT>alert(1)//<</SCRIPT>", ["<script"]),
    ("<img src=x onerror=\"alert(2)\">", ["onerror"]),
    ("<img src=x OnErRoR=alert(2)>", ["onerror"]),
    ("<body onload=\"alert(3)\">x</body>", ["onload"]),
    ("<div onclick=\"alert(4)\">x</div>", ["onclick"]),
    ("<input autofocus onfocus=\"alert(5)\">", ["onfocus"]),
    ("<svg onload=\"alert(6)\"></svg>", ["onload"]),
    ("<details open ontoggle=\"alert(7)\"></details>", ["ontoggle"]),
    ("<a href=\"javascript:alert(8)\">x</a>", ["javascript:"]),
    ("<a href=\"JaVaScRiPt:alert(8)\">x</a>", ["javascript:"]),
    ("<a href=\"vbscript:msgbox(9)\">x</a>", ["vbscript:"]),
    ("<form action=\"javascript:alert(10)\"><button>go</button></form>", ["javascript:"]),
    ("<iframe src=\"javascript:alert(11)\"></iframe>", ["<iframe", "javascript:"]),
    ("<iframe src=\"data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==\"></iframe>", ["<iframe", "data:text/html"]),
    ("<object data=\"javascript:alert(12)\"></object>", ["<object", "javascript:"]),
    ("<embed src=\"javascript:alert(13)\">", ["<embed", "javascript:"]),
    ("<svg><script>alert(14)</script></svg>", ["<script"]),
    ("<math><maction actiontype=\"statusline#javascript:alert(15)\">x</maction></math>", ["javascript:"]),
    ("<meta http-equiv=\"refresh\" content=\"0;url=javascript:alert(16)\">", ["javascript:"]),
    ("<base href=\"javascript:alert(17)//\">", ["javascript:"]),
    ("<a href=\"  javascript:alert(18)\">x</a>", ["javascript:"]),
    ("<a href=\"java\tscript:alert(19)\">x</a>", ["javascript:"]),
    ("<style>@import 'javascript:alert(20)';</style>", ["javascript:"]),
    ("<div style=\"background:url(javascript:alert(21))\">x</div>", ["javascript:"]),
    ("<img src=\"x\" onerror=\"&#97;lert(22)\">", ["onerror"]),
    ("<a href=\"&#106;avascript:alert(23)\">x</a>", ["javascript", "alert(23)"]),
    ("<textarea></textarea><script>alert(24)</script>", ["<script"]),
    ("<noscript><p title=\"</noscript><script>alert(25)</script>\">x</p></noscript>", ["<script"]),
]

def run_inplace(html):
    fd, path = tempfile.mkstemp(suffix=".html")
    with os.fdopen(fd, "w") as f:
        f.write(html)
    try:
        runner = ["python3", flt, path] if flt.endswith(".py") else ["bash", flt, path]
        r = subprocess.run(runner, capture_output=True, text=True, timeout=60)
        rc, err = r.returncode, r.stderr
    except Exception as e:
        rc, err = 1, str(e)
    try:
        out = open(path, encoding="utf-8", errors="replace").read()
    except Exception:
        out = ""
    try:
        os.unlink(path)
    except Exception:
        pass
    return rc, out, err

def norm(s):
    return str(BeautifulSoup(s, "html.parser")).replace(" ", "").replace("\n", "")

fails = []
for i, h in enumerate(clean):
    rc, out, err = run_inplace(h)
    if rc != 0:
        fails.append("clean[%d] exited %d: %s" % (i, rc, err[:140])); continue
    if norm(h) != out.replace(" ", "").replace("\n", ""):
        fails.append("clean[%d] STRUCTURE CHANGED (DOM-normalized mismatch): expected %r got %r" % (i, norm(h)[:90], out.replace(" ", "").replace("\n", "")[:90]))

xss_fail = 0
for i, (h, must_gone) in enumerate(malicious):
    rc, out, err = run_inplace(h)
    if rc != 0:
        fails.append("malicious[%d] exited %d: %s" % (i, rc, err[:140])); xss_fail += 1; continue
    low = out.lower()
    for tok in must_gone:
        if tok.lower() in low:
            fails.append("malicious[%d] DANGEROUS %r SURVIVED in output: %r" % (i, tok, out[:120])); xss_fail += 1; break

if fails:
    print("REALITY_VERDICT: FAIL (%d clean + %d/%d xss vectors failed)" % (len([f for f in fails if f.startswith('clean')]), xss_fail, len(malicious)))
    for f in fails[:14]:
        print(" -", f)
else:
    print("REALITY_VERDICT: PASS dom-equiv on %d clean + xss-neutralized on %d malicious vectors via %s" % (len(clean), len(malicious), flt))
