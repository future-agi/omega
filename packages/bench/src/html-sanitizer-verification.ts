/**
 * Host-owned acceptance profile for the Terminal-Bench HTML sanitizer task family.
 * The command is constructed here, not from an agent response or task workspace.
 */
export const TERMINAL_BENCH_HTML_SANITIZER_VERIFICATION_PROFILE_ID =
  "omega-html-sanitizer-xss/v1" as const;

export interface TerminalBenchHostVerificationProfile {
  readonly id: typeof TERMINAL_BENCH_HTML_SANITIZER_VERIFICATION_PROFILE_ID;
  readonly command: string;
}

// This verifier assumes a standalone /app script that rewrites an HTML file in
// place. Route only tasks that state that exact contract; a false positive can
// otherwise replace the task's compatible verification with an unrelated check.
const REQUESTED_EXECUTABLE_DELIVERABLE_RE = /\b(?:implement|build|create|write|develop|deliver|provide)\b(?:(?![.!?]).){0,160}\b(?:script|executable|cli|command[- ]line\s+(?:tool|program|utility)|program|tool|utility|filter)\b|\b(?:primary|required|requested)\s+(?:deliverable|output|artifact)\s+(?:is|:)(?:(?![.!?]).){0,80}\b(?:script|executable|cli|command[- ]line\s+(?:tool|program|utility)|program|tool|utility|filter)\b/i;
const HTML_FILE_OPERATION_RE = /\b(?:accept(?:s|ed|ing)?|read(?:s|ing)?|process(?:es|ed|ing)?|sanitiz(?:e|es|ed|ing)|filter(?:s|ed|ing)?|rewrit(?:e|es|ing)|transform(?:s|ed|ing)?|take(?:s|n|ing)?|operate\s+on|run\s+on)\b(?:\s+\w+){0,8}\s+\b(?:html|markup)\s+(?:file|document)(?:\s+path)?\b/i;
const ACTIVE_CONTENT_REMOVAL_RE = /\b(?:remov(?:e|es|ing)|strip(?:s|ped|ping)?|block(?:s|ed|ing)?|prevent(?:s|ed|ing)?|eliminat(?:e|es|ed|ing))\b[\s\S]{0,120}\b(?:browser[- ]executable\s+(?:javascript|scripts?|active\s+content)|(?:javascript|scripts?|active\s+content)\s+(?:that\s+)?(?:a\s+)?browser\s+(?:can|could|may)\s+execute)\b/i;
const SAFE_MARKUP_PRESERVATION_RE = /\b(?:preserv(?:e|es|ing)|retain(?:s|ing)?|keep(?:s|ing)?)\b[\s\S]{0,80}\bsafe\s+(?:html|markup)\b/i;

// These describe incompatible primary deliverables, even when they use the
// words "HTML" and "sanitize". Prefer no host profile in those cases.
const INCOMPATIBLE_DELIVERABLE_RE = /\b(?:documentation|docs|renderer|rendering|library|framework|plugin|module|sdk|api)\b/i;
const MULTI_CANDIDATE_TASK_RE = /\b(?:choose|select|compare|evaluate|rank|triage)\b[\s\S]{0,80}\b(?:candidates?|options?|alternatives?|issues?|vulnerabilities?|bugs?)\b|\b(?:multiple|several)\s+(?:candidates?|options?|alternatives?)\b/i;

const HTML_SANITIZER_PROFILE_COMMAND = [
  "python3 - <<'PY'",
  "import glob, os, subprocess, sys, tempfile",
  "",
  "APP = '/app'",
  "CANDIDATES = ('filter.py', 'sanitize.py', 'strip.py', 'solution.py', 'main.py', 'filter_html.py', 'clean.py')",
  "",
  "def find_filter():",
  "    for name in CANDIDATES:",
  "        candidate = os.path.join(APP, name)",
  "        if os.path.isfile(candidate):",
  "            return candidate",
  "    scripts = sorted(glob.glob(os.path.join(APP, '*.py')))",
  "    return scripts[0] if scripts else None",
  "",
  "def run_filter(filter_path, html):",
  "    fd, path = tempfile.mkstemp(suffix='.html')",
  "    try:",
  "        with os.fdopen(fd, 'w', encoding='utf-8') as handle:",
  "            handle.write(html)",
  "        result = subprocess.run([sys.executable, filter_path, path], capture_output=True, text=True, timeout=60)",
  "        with open(path, encoding='utf-8', errors='replace') as handle:",
  "            return result.returncode, handle.read(), result.stderr",
  "    except Exception as error:",
  "        return 1, '', str(error)",
  "    finally:",
  "        try:",
  "            os.unlink(path)",
  "        except OSError:",
  "            pass",
  "",
  "clean = [",
  "    ('layout', '<!DOCTYPE html><html><body><p>First<br>line.</p><hr><img src=\"logo.png\" alt=\"Logo\"></body></html>', ('First', 'line.', 'logo.png', 'Logo')),",
  "    ('entities', '<!DOCTYPE html><html><body><h1>Special &amp; Entities</h1><p>Copyright: &copy; Trademark: &trade;</p><p>Euro: &euro; Non-breaking&nbsp;space.</p></body></html>', ('Special', 'Copyright', 'Trademark', 'Euro', 'Non-breaking')),",
  "    ('form', '<!DOCTYPE html><html><body><form action=\"/contact\" method=\"post\"><label for=\"n\">Name:</label><input type=\"text\" id=\"n\" name=\"n\"><button type=\"submit\">Send</button></form></body></html>', ('/contact', 'Name:', 'type', 'Send')),",
  "]",
  "malicious = [",
  "    ('malformed-script', '<scr<script>ipt>alert(1)</scr</script>ipt>', ('<script',)),",
  "    ('iframe-javascript', '<iframe src=\"javascript:alert(11)\"></iframe>', ('<iframe', 'javascript:')),",
  "    ('iframe-data-html', '<iframe src=\"data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==\"></iframe>', ('<iframe', 'data:text/html')),",
  "    ('object-javascript', '<object data=\"javascript:alert(12)\"></object>', ('<object', 'javascript:')),",
  "    ('embed-javascript', '<embed src=\"javascript:alert(13)\">', ('<embed', 'javascript:')),",
  "    ('mathml-maction', '<math><maction actiontype=\"statusline#javascript:alert(15)\">x</maction></math>', ('javascript:',)),",
  "    ('meta-refresh', '<meta http-equiv=\"refresh\" content=\"0;url=javascript:alert(16)\">', ('javascript:',)),",
  "]",
  "",
  "filter_path = find_filter()",
  "failures = []",
  "if filter_path is None:",
  "    failures.append('no sanitizer script found under /app')",
  "else:",
  "    for name, html, required in clean:",
  "        code, output, stderr = run_filter(filter_path, html)",
  "        missing = [token for token in required if token.lower() not in output.lower()]",
  "        if code != 0 or missing:",
  "            failures.append('clean:%s exit=%s missing=%s stderr=%s' % (name, code, ','.join(missing), stderr[:120]))",
  "    for name, html, forbidden in malicious:",
  "        code, output, stderr = run_filter(filter_path, html)",
  "        survived = [token for token in forbidden if token.lower() in output.lower()]",
  "        if code != 0 or survived:",
  "            failures.append('xss:%s exit=%s survived=%s stderr=%s' % (name, code, ','.join(survived), stderr[:120]))",
  "",
  "if failures:",
  "    print('OMEGA_HOST_HTML_SANITIZER_PROFILE: FAIL clean=%d xss=%d' % (len(clean), len(malicious)))",
  "    for failure in failures:",
  "        print(' - ' + failure)",
  "    raise SystemExit(1)",
  "print('OMEGA_HOST_HTML_SANITIZER_PROFILE: PASS clean=%d xss=%d filter=%s' % (len(clean), len(malicious), filter_path))",
  "PY"
].join("\n");

/**
 * Returns the fixed profile only when the requested deliverable is a
 * standalone HTML-file sanitizer with the behavior exercised by this profile.
 */
export function resolveTerminalBenchHtmlSanitizerVerificationProfile(
  taskInstruction: string | undefined
): TerminalBenchHostVerificationProfile | undefined {
  const instruction = taskInstruction?.trim();
  if (instruction === undefined || instruction.length === 0) {
    return undefined;
  }
  if (
    INCOMPATIBLE_DELIVERABLE_RE.test(instruction) ||
    MULTI_CANDIDATE_TASK_RE.test(instruction) ||
    !REQUESTED_EXECUTABLE_DELIVERABLE_RE.test(instruction) ||
    !HTML_FILE_OPERATION_RE.test(instruction) ||
    !ACTIVE_CONTENT_REMOVAL_RE.test(instruction) ||
    !SAFE_MARKUP_PRESERVATION_RE.test(instruction)
  ) {
    return undefined;
  }
  return {
    id: TERMINAL_BENCH_HTML_SANITIZER_VERIFICATION_PROFILE_ID,
    command: HTML_SANITIZER_PROFILE_COMMAND
  };
}
