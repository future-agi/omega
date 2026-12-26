"""Hides the secrets in a text that a person sees and leaves every other word.

The rules are those of packages/core/src/secret-redaction.ts and secret-text-values.ts, in Python, for the errors of a project's
own code: a value is a secret by the name in front of it or by its form, never because somebody sent it.
packages/studio-adapter-bridge/src/python-secret-text.test.ts gives both the same lines and compares what is left.
"""
import bisect
import json
import math
import re
from urllib.parse import unquote

MARK = "[REDACTED]"


def _any(*patterns, flags=re.ASCII):
    compiled = [pattern if isinstance(pattern, re.Pattern) else re.compile(pattern, flags) for pattern in patterns]
    return lambda value: any(pattern.search(value) for pattern in compiled)


def _i(pattern):
    return re.compile(pattern, re.ASCII | re.IGNORECASE)


# ---- what stands behind a secret's name and is none: a variable, a placeholder, a type or a look-up in code

_NAME = r"(?:[A-Z][A-Z_]*|_?[A-Z]?[a-z]+(?:[A-Z][a-z]{2,})*(?:_[a-z]+)*)"
_NAMES = rf"{_NAME}(?:(?:\?\.|\.|::|->){_NAME})*"
_is_variable = _any(
    rf"^\$(?:env:)?(?:{_NAME}|[A-Z_][A-Z0-9_]*|[0-9@*#?!])?[\]}}]*\Z",
    r"^\$\{(?:[A-Za-z_]\w*|[^}\d]*)\}?\Z",
    r"^\$(?:\([a-z./][\w./-]*(?:\)|\Z)|\{\{)",
    r"^%(?:[A-Z_]+%|[a-z]\Z)\Z",
    rf"^\{{\{{?(?:{_NAMES}\}}\}}?)?\Z",
)
_is_placeholder = _any(
    r"^<(?:[a-z][a-z _./|-]*|[A-Z][A-Z _./|-]*|[A-Z]?[a-z]+(?:[A-Z][a-z]{2,})*)>?\Z",
    r"^<[A-Za-z][^<>\d]{0,40}>\Z",
    r"^\[(?:[a-z][a-z _-]*|[A-Z][A-Z _-]*)\]?\Z",
    _i(r"^\[redacted[^\]]*(?:\][^A-Za-z0-9]*)?\Z"),
    _i(r"^your[-_.][A-Za-z._-]*\Z"),
    _i(r"^change[-_]?(?:me|it)\Z"),
    _i(r"^(?:example|placeholder|dummy|value|redacted)\Z"),
    r"^[A-Za-z_-]{0,12}(?:\.{3}|…)\Z",
    r"^[*xX•.…_-]{2,}\Z",
    r"^(?:\\[nrt])+\Z",
)
_is_code = _any(
    _i(r"^(?:string|str|number|boolean|bool|bytes|int|object|any|unknown|never|void|undefined|unset|null|nil|none|true|false|on|off"
       r"|lambda|await|new|bearer|basic)(?:\[\]|\|[A-Za-z|]*)?\Z"),
    r"^-(?:[a-z]|-[a-z][a-z-]*)\Z",
    rf"^(?=[A-Za-z_.]{{4}}){_NAMES}[\[(](?:[\w.$,?:]*[)\]][^\d]*)?\Z",
    r"^(?:(?:process|import\.meta|Deno)\.env|os\.environ|env|self|this|cfg|config|settings|options|opts|props|args|params|ctx|context"
    r"|request|req|response|res|input|secrets|credentials|session|user|state|data|body)" + rf"(?:\??\.{_NAME})+\Z",
    rf"^{_NAME}(?:\??\.{_NAME})*\??\.[a-z_]*(?:[Tt]oken|[Ss]ecret|[Pp]assword|[Kk]ey|TOKEN|SECRET|PASSWORD|KEY)\Z",
    r"^\((?:[a-z]+|\.[*+]\??\).*|[A-Za-z_,]*\)=>.*)\Z",
    r"^\[\^(?:[^\]]{1,4}\][*+]?\W*)?\Z",
    _i(r"^(?:[A-Za-z]+_)*(?:passw(?:or)?d|passwd|pwd|secret|tokens?|api_?keys?|key|credentials?)\Z"),
    r"^[a-z]+(?:[A-Z][a-z]+)*(?:Password|Secret|Token|Key|Credentials?)\Z",
)
_is_assignment = _any(r"=(?![>=]|\Z)")


def _is_stand_in(value):
    start = 1 if value[:1] in ("'", '"') else 0
    end = len(value)
    while end > start and (value[end - 1] in ",;:)`\\" or (value[end - 1] == "." and value[end - 2:end - 1] != ".")):
        end -= 1
    word = value[start:end]
    return word == "" or (len(word) <= 200 and not _is_assignment(word)
                          and (_is_variable(word) or _is_placeholder(word) or _is_code(word)))


_LAST_WORD = re.compile(r"\S+\Z", re.ASCII)
_DONE = _i(r"^\[redacted[^\]]*\]")
_AFTER_CODE = re.compile(r"^([^`]+)(`[^`\w]*(?:-[a-z]+)?)\Z", re.ASCII)


def _named(match):
    """The mask for a rule that reads a name and then a value without a space: the value goes, a stand-in stays."""
    text = match.group(0)
    start = len(_LAST_WORD.sub("", text)) or text.find("=") + 1
    code = _AFTER_CODE.match(text[start:])
    value, after = code.groups() if code else (text[start:], "")
    done = _DONE.match(value)
    done = done.group(0) if done else ""
    return text if _is_stand_in(value[len(done):]) else text[:start] + done + MARK + after


# ---- a value that looks generated

_has_letter, _has_digit, _has_lower, _has_upper = _any(r"[A-Za-z]"), _any(r"\d"), _any(r"[a-z]"), _any(r"[A-Z]")
_has_symbol, _has_bracket = _any(r"[^A-Za-z0-9]"), _any(r"[(){}]")
_is_number = _any(r"^[\d.]+\Z")
_is_member = _any(r"^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+\Z")
_is_member_access = _any(r"^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+\Z")
_is_short_word = _any(r"^[A-Za-z]{1,10}\Z")
_is_word_chain = _any(_i(r"^[a-z]+(?:[-_.][a-z]+)+\Z"))
_starts_as_placeholder = _any(_i(
    r"^(?:changeme|change[-_]me|example|your[-_.]|<|\$|process\.|env\.|null|none|true|false|string|undefined|xxxx|\*{4}|redacted)"))
_is_password_name = _any(_i(r"passw|pwd"))
_is_plain_value = _any(
    r"^v?\d+(?:\.\d+)+(?:[-+][\w.-]+)?\Z",
    r"^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-][\d:]+)?)?\Z",
    r"^(?:\.{1,2}|~)?/",
    _i(r"^[a-z][a-z0-9+.-]*://"),
    _i(r"^0x[\da-f_]{1,12}\Z"),
)
_is_numbered_word = _any(
    _i(r"^\d+(?:ms|[smhdwkb]|[kmg]i?b)\Z"),
    r"^[A-Za-z]+\d{1,3}\Z",
    r"^[A-Za-z]+(?:[-_.:][A-Za-z]+)*(?:[-_.:]\d{1,4})?\Z",
    _i(r"^[a-z]+(?:[-_.][a-z]+)+[-_.]?\d{1,4}\Z"),
)


def _entropy(value):
    return -sum(share * math.log2(share) for share in (value.count(char) / len(value) for char in set(value)))


def _is_generated(value, password_name):
    """A digit and mixed kinds of characters with enough entropy; never a plain word, a phrase, a call or a look-up."""
    words = [word for word in re.split(r"[-_.]", value) if word]
    if _is_member(value) or (len(words) >= 3 and sum(map(_is_short_word, words)) * 3 >= len(words) * 2):
        return False
    if _starts_as_placeholder(value) or _has_bracket(value) or _is_word_chain(value) or not _has_digit(value):
        return False
    kinds = sum(has(value) for has in (_has_lower, _has_upper, _has_digit, _has_symbol))
    if len(value) >= 20:
        return _entropy(value) >= 3.3 and kinds >= 2
    if len(value) >= 12:
        return _entropy(value) >= 3.0 and kinds >= 2
    return password_name and kinds >= 3 and _entropy(value) >= 2.8


def _is_short_secret(name, value, quoted):
    if not _has_letter(value) or not _has_digit(value) or _is_stand_in(value) or _is_plain_value(value):
        return False
    return (quoted or not _is_member_access(value)) and (_is_password_name(name) or not _is_numbered_word(value))


# ---- the rules, in core's order

_ACCOUNT_SCHEME = _any(_i(r"^(?:ssh|sftp|(?:git|svn|hg)\+ssh|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?)\Z"))
_is_account = _any(_i(r"^[a-z][a-z_-]{0,31}\Z"))
_USERINFO = _i(r"(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,40})://([^/@\s]+)@")


def _userinfo(match):
    scheme, userinfo = match.groups()
    user, colon, password = userinfo.partition(":")
    plain = (_is_variable(password) or _is_placeholder(password)) if colon else (
        (_ACCOUNT_SCHEME(scheme) and _is_account(user)) or user == "git" or _is_variable(user) or _is_placeholder(user))
    return match.group(0) if plain else f"{scheme}://{MARK}@"


_NAMED_RULES = (
    _i(r"(?:Authorization:\s*)(?:Bearer|Basic)\s+[\"']?[^\s\"'`\\]+"),
    re.compile(r"\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*", re.ASCII),
    _i(r"(?:api[_-]?key|secret|token|password|passwd|access[_-]?key)=[^&\s\"']+"),
    _i(r"[?&]key=[^&\s\"'#]+"),
)
# Without `Authorization:` in front only a value with a digit, so that "basic understanding" stays.
_SCHEME = _i(r"(\b(?:Bearer|Basic)\s+)([A-Za-z0-9._~+/=-]{8,})")
_PRIVATE_KEY = re.compile(r"-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----.*?(?:-----END (?:[A-Z ]+ )?PRIVATE KEY-----|\Z)", re.DOTALL)
_SHAPES = tuple(re.compile(pattern, re.ASCII) for pattern in (
    r"\bAIza[0-9A-Za-z_-]{35}(?:\b|(?![A-Za-z0-9]))", r"\bhf_[A-Za-z0-9]{16,}\b", r"\bsk-[A-Za-z0-9][A-Za-z0-9_-]{16,}\b", r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
    r"\b(?:[sr]k_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,})\b", r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{40,})\b",
    r"\bxox[abposr]-[A-Za-z0-9-]{10,}\b", r"\bgsk_[A-Za-z0-9]{40,}\b", r"\bxai-[A-Za-z0-9]{40,}\b", r"\bfw_(?=[a-z]*[A-Z0-9])[A-Za-z0-9]{20,}\b",
    r"\btgp_v1_[A-Za-z0-9_-]{20,}", r"\bABSK[A-Za-z0-9+/]{40,}={0,2}", r"\btvly-[A-Za-z0-9-]{20,}", r"\bpcsk_[A-Za-z0-9_]{20,}",
    r"\be2b_[a-f0-9]{20,}\b", r"\bdtn_[a-f0-9]{20,}\b", r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}",
))
# Keys that are known by their beginning: a piece that every one of the row has, and the form. The rows of packages/core/src/secret-key-starts.ts.
_KEY_STARTS = (
    ("sk-ant-", r"\bsk-ant-(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_-]{20,}"),
    ("sk-proj-", r"\bsk-proj-(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_-]{20,}"),
    ("sk-svcacct-", r"\bsk-svcacct-(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_-]{20,}"),
    ("sk-admin-", r"\bsk-admin-(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_-]{20,}"),
    ("sk-or-", r"\bsk-or-(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_-]{20,}"),
    ("sk-lf-", r"\bsk-lf-(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_-]{20,}"),
    ("lsv2_", r"\blsv2_(?:pt|sk)_[0-9a-f]{32}_[0-9a-f]{10}(?![A-Za-z0-9])"),
    ("pplx-", r"\bpplx-[A-Za-z0-9]{48}(?![A-Za-z0-9])"),
    ("nvapi-", r"\bnvapi-[A-Za-z0-9_-]{60,}"),
    ("csk-", r"\bcsk-[a-z0-9]{48}(?![A-Za-z0-9])"),
    ("r8_", r"\br8_[A-Za-z0-9]{37}(?![A-Za-z0-9])"),
    ("fc-", r"\bfc-[0-9a-f]{32}(?![A-Za-z0-9])"),
    ("sk_", r"\bsk_[0-9a-f]{48}(?![A-Za-z0-9])"),
    ("ls__", r"\bls__[0-9a-f]{32}(?![A-Za-z0-9])"),
    ("jina_", r"\bjina_[A-Za-z0-9_-]{60,}"),
    ("llx-", r"\bllx-[A-Za-z0-9]{48}(?![A-Za-z0-9])"),
    ("m0-", r"\bm0-[A-Za-z0-9]{40}(?![A-Za-z0-9])"),
    ("glpat-", r"\bglpat-(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_-]{20,}"),
    ("gldt-", r"\bgldt-(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_-]{20,}"),
    ("glrt-", r"\bglrt-(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_-]{20,}"),
    ("glptt-", r"\bglptt-[0-9a-f]{40}(?![A-Za-z0-9])"),
    ("glcbt-", r"\bglcbt-[A-Za-z0-9]{1,5}_[A-Za-z0-9_-]{20}(?![A-Za-z0-9])"),
    ("gloas-", r"\bgloas-[A-Za-z0-9_-]{64}(?![A-Za-z0-9])"),
    ("npm_", r"\bnpm_[A-Za-z0-9]{36}(?![A-Za-z0-9])"),
    ("pypi-AgEIcHlwaS5vcmc", r"\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}"),
    ("pypi-AgENdGVzdC5weXBpLm9yZw", r"\bpypi-AgENdGVzdC5weXBpLm9yZw[A-Za-z0-9_-]{50,}"),
    ("dckr_", r"\bdckr_(?:pat|oat)_(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_-]{27,}"),
    (".atlasv1.", r"[A-Za-z0-9]{14}\.atlasv1\.[A-Za-z0-9_-]{60,}"),
    ("HRKU-AA", r"\bHRKU-AA[A-Za-z0-9_-]{58,}"),
    ("fo1_", r"\bfo1_(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_-]{43,}"),
    ("fm1a_", r"\bfm1a_[A-Za-z0-9+/]{100,}={0,3}"),
    ("fm1r_", r"\bfm1r_[A-Za-z0-9+/]{100,}={0,3}"),
    ("fm2_", r"\bfm2_[A-Za-z0-9+/]{100,}={0,3}"),
    ("dop_v1_", r"\bdop_v1_[0-9a-f]{64}(?![A-Za-z0-9])"),
    ("doo_v1_", r"\bdoo_v1_[0-9a-f]{64}(?![A-Za-z0-9])"),
    ("dor_v1_", r"\bdor_v1_[0-9a-f]{64}(?![A-Za-z0-9])"),
    ("hvs.", r"\bhvs\.(?:[A-Za-z0-9]{24}(?![A-Za-z0-9_(-])|[A-Za-z0-9_-]{90,})"),
    ("hvb.", r"\bhvb\.[A-Za-z0-9_-]{130,}"),
    ("dp.", r"\bdp\.(?:pt|ct|sa|scim|audit|st(?:\.[a-z0-9_-]{2,35})?)\.[A-Za-z0-9]{40,}(?![A-Za-z0-9])"),
    ("tskey-", r"\btskey-[a-z]+-[A-Za-z0-9]{10,}-[A-Za-z0-9]{20,}(?![A-Za-z0-9])"),
    ("AGE-SECRET-KEY-1", r"\bAGE-SECRET-KEY-1[0-9A-Z]{58}(?![A-Za-z0-9])"),
    ("ops_eyJ", r"\bops_eyJ[A-Za-z0-9+/]{100,}={0,2}"),
    ("GOCSPX-", r"\bGOCSPX-[A-Za-z0-9_-]{28}(?![A-Za-z0-9])"),
    ("ya29.", r"\bya29\.(?:[a-z]\.)?[A-Za-z0-9_-]{60,}"),
    ("1//0", r"\b1//0[A-Za-z0-9_-]{80,}"),
    ("AQ.", r"\bAQ\.(?=[A-Za-z_-]{0,40}[0-9])[A-Za-z0-9_-]{40,}"),
    ("lin_", r"\blin_(?:api|oauth)_[A-Za-z0-9]{40,}(?![A-Za-z0-9])"),
    ("secret_", r"\bsecret_[A-Za-z0-9]{43}(?![A-Za-z0-9])"),
    ("ntn_", r"\bntn_[A-Za-z0-9]{46}(?![A-Za-z0-9])"),
    ("pat", r"\bpat[A-Za-z0-9]{14}\.[0-9a-f]{64}(?![A-Za-z0-9])"),
    ("ATATT3", r"\bATATT3[A-Za-z0-9_-]{100,}(?:=[0-9A-F]{8})?"),
    ("ATCTT3", r"\bATCTT3[A-Za-z0-9_-]{60,}(?:=[0-9A-F]{8})?"),
    ("apify_api_", r"\bapify_api_[A-Za-z0-9]{36}(?![A-Za-z0-9])"),
    ("xoxe-", r"\bxoxe-[0-9]-[A-Za-z0-9-]{100,}"),
    ("xapp-", r"\bxapp-[0-9]-[A-Z0-9]{9,}-[0-9]{9,}-[0-9a-f]{64}(?![A-Za-z0-9])"),
    (":AA", r"(?<![0-9])[0-9]{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])"),
    ("figd_", r"\bfigd_[A-Za-z0-9_-]{40,}"),
    ("PMAK-", r"\bPMAK-[0-9a-f]{24}-[0-9a-f]{34}(?![A-Za-z0-9])"),
    ("shp", r"\bshp(?:at|ca|pa|ss|ua)_[0-9a-f]{32}(?![A-Za-z0-9])"),
    ("sq0csp-", r"\bsq0csp-[A-Za-z0-9_-]{43,}"),
    ("SG.", r"\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9])"),
    ("re_", r"\bre_(?=[a-z0-9_]{0,32}[A-Z])[A-Za-z0-9]{8}_[A-Za-z0-9]{24}(?![A-Za-z0-9])"),
    ("sbp_", r"\bsbp_[0-9a-f]{40}(?![A-Za-z0-9])"),
    ("sb_secret_", r"\bsb_secret_(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_-]{28,}"),
    ("dapi", r"\bdapi[0-9a-f]{32}(?:-[0-9])?(?![A-Za-z0-9])"),
    ("phx_", r"\bphx_[A-Za-z0-9]{43,}(?![A-Za-z0-9])"),
    ("sntrys_eyJ", r"\bsntrys_eyJ[A-Za-z0-9+/=_-]{60,}"),
    ("sntryu_", r"\bsntryu_[0-9a-f]{64}(?![A-Za-z0-9])"),
    ("glsa_", r"\bglsa_[A-Za-z0-9]{32}_[0-9a-f]{8}(?![A-Za-z0-9])"),
    ("glc_eyJ", r"\bglc_eyJ[A-Za-z0-9+/]{40,}={0,2}"),
    ("fw_", r"\bfw_(?=[a-z]*[A-Z0-9])[A-Za-z0-9]{20,}(?![A-Za-z0-9_])"),
    ("tgp_v1_", r"\btgp_v1_(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_-]{20,}"),
    ("ABSKQmVkcm9ja0FQSUtleS", r"\bABSKQmVkcm9ja0FQSUtleS[A-Za-z0-9+/]{40,}={0,2}"),
    ("ABSK", r"\bABSK[A-Za-z0-9+/]{40,}={0,2}"),
    ("tvly-", r"\btvly-(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9-]{20,}"),
    ("pcsk_", r"\bpcsk_(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_]{20,}"),
    ("e2b_", r"\be2b_[0-9a-f]{20,}(?![A-Za-z0-9])"),
    ("dtn_", r"\bdtn_[0-9a-f]{20,}(?![A-Za-z0-9])"),
    ("ghs_", r"\bghs_[0-9]{1,20}_eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}"),
    ("bedrock-api-key-", r"\bbedrock-api-key-[A-Za-z0-9+/]{100,}={0,2}"),
    ("cfk_", r"\bcfk_(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_-]{40,}"),
    ("cfut_", r"\bcfut_(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_-]{40,}"),
    ("cfat_", r"\bcfat_(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9_-]{40,}"),
    ("vcp_", r"\bvcp_(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9]{24,}(?![A-Za-z0-9])"),
    ("vci_", r"\bvci_(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9]{24,}(?![A-Za-z0-9])"),
    ("vca_", r"\bvca_(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9]{24,}(?![A-Za-z0-9])"),
    ("vcr_", r"\bvcr_(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9]{24,}(?![A-Za-z0-9])"),
    ("vck_", r"\bvck_(?=[a-z_-]{0,40}[A-Z0-9])[A-Za-z0-9]{24,}(?![A-Za-z0-9])"),
)
_KEY_FORMS = tuple((start, re.compile(pattern, re.ASCII)) for start, pattern in _KEY_STARTS)
# A sign that is written with letters and stands right before a key: a written line break, `%3D`, the end of a colour code.
_WRITTEN_SIGN = re.compile(
    r"(?:\\[nrtbfv]|\\u[0-9A-Fa-f]{4}|%[0-9A-Fa-f]{2}|\[[0-9;]{0,16}m)"
    r"(?=(?:sk-|gh[pousr]_|github_pat_|[sr]k_live_|whsec_|AKIA|ASIA|hf_|xox[abposr]-|AIza|gsk_|xai-|fw_|tgp_v1_|ABSK|tvly-|pcsk_|e2b_|dtn_|eyJ|" + "|".join(re.escape(start) for start, _ in _KEY_STARTS) + r")(?=[A-Za-z0-9_+/.-]{12}))", re.ASCII)
_SECRET_NAME = (r"[A-Za-z0-9_.-]{0,128}(?:secret|passw(?:or)?d|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key"
                r"|credential|tokens?(?![a-z])|_tokens?)[A-Za-z0-9_.-]{0,128}")
_ASSIGNED = _i(rf"(?<![A-Za-z0-9_.-])({_SECRET_NAME})([\"']?\s*[:=]\s*[\"']?)([A-Za-z0-9+/_.~!@#$%^&*-]{{8,}}={{0,2}})")
_COMMAND_LINE = _i(rf"(?<![A-Za-z0-9_.-])(-{{0,2}}{_SECRET_NAME})([ \t]+[\"']?)([A-Za-z0-9+/_.~!@#$%^&*-]{{8,}}={{0,2}})(?![A-Za-z0-9+/_.~!@#$%^&*=-])")
_ends_as_reference = _any(_i(r"(?:name|id|path|file|ref|arn|url|limit)\Z"))
_ends_as_secret = _any(_i(r"(?:secret|token|key|password)\Z"))


def _assigned(match):
    name, between, value = match.groups()
    if (_ends_as_reference(name) and not _ends_as_secret(name)) or match.string[match.end():match.end() + 1] == "(" \
            or not _is_generated(value, _is_password_name(name)):
        return match.group(0)
    return name + between + MARK


_NAMED_VALUE = _i(r"(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,128}(?:secret|passw(?:or)?d|passwd|pwd|(?:api|access|private|auth|secret)[_-]?key|token)\d?)"
                  r"((?:\\?[\"'])?[ \t]*[:=][ \t]*(?:\\?[\"'])?)([^\s\"'`\\,;()\[\]{}<>&|]{6,})(?=[\"'`\\\s,;)\]}<>&|]|\Z)")
_OPTION_VALUE = _i(r"(?<![\w-])(--?(?:[a-z]+[-_])*(?:passwords?|passwd|passphrase|(?:api|access|secret|auth)[-_]?key|secret|token)[ \t]+[\"']?)"
                   r"(?![-{~/]|[\w.-]+=[^=\s\"'])([^\s\"'`]{6,})")
_AUTHORIZATION = _i(r"(\bauthorization(?:\\?[\"'])?[ \t]*[:=][ \t]*(?:\\?[\"'])?(?:(?:Bearer|Basic|Token|ApiKey)[ \t]+)?)(?!AWS4-)([\w.~+/-]{8,}=*)")
_ACCOUNT_KEY = _i(r"(\bAccountKey=)([^\s\"'`;&]+)")
_USER_OPTION = re.compile(r"((?<=\s)(?:-[a-zA-Z]*u|--user|--proxy-user)(?:[ \t]+|=)?[\"']?)([^\s\"'`:/]*):([^\s\"'`]*)", re.ASCII)
_is_fetch = _any(r"^(?:[\s;|&(/])?(?:curl|wget)(?:\.exe)?\s")
_PASSWORD_OPTION = re.compile(
    r"((?:\bsshpass[ \t]+-p[ \t]*|\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n;|]{0,200}?[ \t]-p)[\"']?)([^\s\"'`]+)", re.ASCII)
_PASSPHRASE = _i(r"passphrase=[^&\s\"';,]+")


def _is_real(value):
    return _has_digit(value) and not _is_number(value) and not _is_stand_in(value)


def _behind(is_secret):
    return lambda match: match.group(1) + MARK if is_secret(match.group(2)) else match.group(0)


def _user_option(match):
    option, user, password = match.groups()
    key = password == "" and len(user) >= 16 and _is_real(user)  # With no password the key stands as the name: `curl -u KEY:`.
    if not key and _is_stand_in(password):
        return match.group(0)
    command = match.string[max(0, match.start() - 1000):match.start()]
    command = re.split(r"(?<!\\)\n", command)[-1]
    name = max(command.rfind("curl"), command.rfind("wget"))
    if name == -1 or not _is_fetch(command[max(0, name - 1):name + 10]):
        return match.group(0)
    return f"{option}{MARK}:" if key else f"{option}{user}:{MARK}"


def _hide_keys(text):
    for start, form in _KEY_FORMS:  # First: the general form of `sk-` would take the beginning of some away.
        if start in text:
            text = form.sub(MARK, text)
    for shape in _SHAPES:
        text = shape.sub(MARK, text)
    return text


def hide_secrets(text):
    """``text`` with every secret in it replaced by [REDACTED]; ordinary words, numbers and names of things stay."""
    text = _USERINFO.sub(_userinfo, text)
    for rule in _NAMED_RULES:
        text = rule.sub(_named, text)
    text = _SCHEME.sub(_behind(_is_real), text)
    text = _PRIVATE_KEY.sub(MARK, text)
    text = _hide_keys(text)
    read, start = [], 0
    for sign in _WRITTEN_SIGN.finditer(text):  # Once more from each key on: there it stands at the beginning of a word.
        read.append(_hide_keys(text[start:sign.end()]))
        start = sign.end()
    text = "".join([*read, _hide_keys(text[start:])]) if read else text
    text = _COMMAND_LINE.sub(_assigned, _ASSIGNED.sub(_assigned, text))
    text = _NAMED_VALUE.sub(lambda match: match.group(1) + match.group(2) + MARK
                            if _is_short_secret(match.group(1), match.group(3), match.group(2)[-1:] in ("'", '"')) else match.group(0), text)
    text = _OPTION_VALUE.sub(_behind(_is_real), text)
    text = _AUTHORIZATION.sub(_behind(_is_real), text)
    text = _ACCOUNT_KEY.sub(_behind(lambda value: not _is_stand_in(value)), text)
    text = _USER_OPTION.sub(_user_option, text)
    text = _PASSWORD_OPTION.sub(_behind(lambda value: not _is_stand_in(value)), text)
    return _PASSPHRASE.sub(_named, text)


# ---- the secrets among the values that a caller sent or that the environment holds

_KEY_MATERIAL = _any(r"(?:private|signing|encryption|decryption|access|session|master|hmac)keys?(?:pem|der|hex|b64|base64|bytes|jwk|value|data|material)?\Z")
_KIND_CHANGE = re.compile(r"(?<=[a-z])(?=[A-Z0-9])|(?<=[A-Z])(?=[a-z0-9])|(?<=[0-9])(?=[A-Za-z])")
_ID = _any(_i(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"))


_WORDS = re.compile(r"[A-Z]+(?![a-z])|[A-Z]?[a-z]+", re.ASCII)
_PASSWORD_WORDS = frozenset(("pwd", "passwd", "pass", "passcode", "pin", "auth", "bearer"))
_ENVIRONMENT_WORDS = _PASSWORD_WORDS | {"pepper", "salt", "signing", "license"}
_ABOUT_WORDS = frozenset(("user", "username", "name", "id", "type", "kind", "url", "uri", "host", "method", "mode", "provider", "scheme", "status", "count",
                          "rate", "ref", "path", "file", "at", "required", "enabled"))


def _is_password_word_name(name, words):
    """A name with one of `words` as a whole word (`db_pass`, `userPin`, not `author` or `compass`) that says nothing about it (`auth_type`)."""
    parts = [part.lower() for part in _WORDS.findall(str(name))]
    return bool(parts) and parts[-1] not in _ABOUT_WORDS and not words.isdisjoint(parts)


def is_secret_name(name):
    """A field that carries a secret (core's isSensitiveSecretFieldName): `api_key`, `pushToken`, `Authorization`; not `secretRef`."""
    name = re.sub(r"[-_\s]", "", str(name)).lower()
    if name.endswith(("ref", "refs")) or name in ("secretresolution", "secretresolutionevidence"):
        return False
    return (any(word in name for word in ("secret", "password", "passphrase", "token", "apikey", "credentialvalue"))
            or name in ("credentials", "authorization", "proxyauthorization", "cookie", "setcookie", "cookies") or _KEY_MATERIAL(name))


def is_generated_key(value):
    """One word of 20 or more characters with small and large letters, digits and the entropy of a key; not an id, a path or an address."""
    return (20 <= len(value) <= 4096 and not re.search(r"\s", value) and _has_lower(value) and _has_upper(value) and _is_generated(value, False)
            and _entropy(value) >= 3.8 and not _is_plain_value(value) and not _ID(value)
            and 3 * (len(_KIND_CHANGE.findall(value)) + 1) >= len(value))  # Words in one, `InvoiceNumber2026Final`, change seldom.


_WINDOW = 10  # An error of pydantic shows the beginning and the end of a long value.
_PIECE = re.compile(r"[^\s/?&=#:;,@\"'`<>()\[\]{}|\\]{20,4096}")
_ADDRESS = _i(r"[a-z][a-z0-9+.-]{0,40}://[^\s/?#\"'<>]*([/?#][^\s\"'<>]*)")
# An address from its `://` on, and `password=...` as the settings of one connection say it.
_AUTHORITY = _i(r"://([^\s/?#]{0,300})(?=(\S{0,300}))")
_IN_ADDRESS = re.compile(r"[/?#@:\\]")
_PAIR = _i(r"(?<![a-z0-9_.-])([a-z][a-z0-9_.-]{0,40}) {0,3}= {0,3}('[^'\n]{1,1000}'|\{[^}\n]{1,1000}\}|\"[^\"\n]{1,1000}\"|[^\s;&,'\"]{1,1000})")


def _keys_in(value, shown=None, deployed=False):
    """The pieces of a text that look generated: a key in an address, in a list of values or in a sentence.

    Only a piece that begins or ends in `shown`, the text to hide them in, is looked at: a picture that was sent holds 100,000 others.

    An address that the environment holds is a deployed one, so in its path and its query a piece without large letters counts too,
    as the key of a webhook; an id stays.
    """
    def pieces(text):
        return (piece for piece in _PIECE.findall(text) if shown is None or piece[:_WINDOW] in shown or piece[-_WINDOW:] in shown)

    found = {piece for piece in pieces(value) if is_generated_key(piece)}
    if deployed:
        for address in _ADDRESS.finditer(value):
            found.update(piece for piece in pieces(address.group(1)) if _is_generated(piece, False) and not _ID(piece))
    return found


def secrets_sent(*values, shown=None):
    """The secrets among the values a caller sent: a text under a secret's name (4 characters or more), and a piece that looks like a key."""
    found, stack, visited = set(), [(value, False) for value in values], 0
    while stack and visited < _VALUES:
        value, named = stack.pop()
        visited += 1
        if isinstance(value, str):
            if (named and len(value) >= 4 and not _is_stand_in(value)) or is_generated_key(value):
                found.add(value)
            else:
                found |= _keys_in(value, shown)
        elif isinstance(value, dict):
            for key, item in value.items():
                # A word such as `auth` names a text or a list of them; what stands in a dict under it has names of its own.
                word = not isinstance(item, dict) and _is_password_word_name(key, _PASSWORD_WORDS)
                stack.append((item, named or word or is_secret_name(key)))
        elif isinstance(value, (list, tuple)):
            stack.extend((item, named) for item in value)
    return found


# A setting of one connection that says its user, its database or its server.
_BESIDE = frozenset(("user", "username", "uid", "db", "dbname", "database", "host", "server", "name"))
# What people name a password on their own computer. Alone in a text it is a word like any other.
_COMMON = frozenset(("admin", "database", "default", "demo", "docker", "file", "guest", "local", "mongo", "mysql", "password", "postgres",
                     "production", "rabbitmq", "redis", "root", "secret", "test", "token", "user"))
_ABOUT_SETTING = _ABOUT_WORDS | {"endpoint", "header", "field", "ttl", "limit", "size", "length", "expiry", "prefix", "bucket"}


def _is_secret_setting(field, word):
    """Whether ``field=word`` in a value names a secret: not `token_url=https://...`, `ssl.key.password=/run/secrets/x` or `max_tokens=4096`."""
    parts = [part.lower() for part in _WORDS.findall(field)]
    if not parts or parts[-1] in _ABOUT_SETTING or word.startswith("/") or "://" in word or word.endswith("_id") or _is_stand_in(word):
        return False
    if word.isdigit() and len(word) < 8 and parts[-1] in ("token", "tokens"):
        return False
    return is_secret_name(field) or _is_password_word_name(field, _PASSWORD_WORDS)


def _passwords_in(value):
    """The passwords in the addresses and the settings of ``value``: as they are written, as they read, and what a library names of one.

    A common word, and one that is also the user, the database or the host beside it (``postgres:postgres``), gives nothing away
    alone, and a text would lose words. It is hidden in its place only: ``postgres:postgres@``.
    """
    found, beside, placed = set(), set(), {}

    def add(user, password):
        for form in {password, unquote(password)}:
            cuts = [cut.start() for cut in _IN_ADDRESS.finditer(form)][:8]
            found.update((form, *(piece for at in cuts for piece in (form[:at], form[at + 1:]))))
            placed.setdefault(form, set()).add(f"{user}:{form}@")

    for match in _USERINFO.finditer(value):
        if _userinfo(match) != match.group(0):
            user, _, password = match.group(2).partition(":")
            add(user, password)
    for match in _AUTHORITY.finditer(value):
        authority, rest = match.groups()
        port = authority.partition(":")[2]
        if "@" in authority:
            said, after = authority, rest
        elif port and not port.isdigit() and authority[0] != "[" and "," not in authority:  # A `/`, `?` or `#` in the password that is not escaped.
            said, after = authority + rest, ""
        else:
            continue
        userinfo, _, host = said.rpartition("@")
        user, _, password = userinfo.partition(":")
        beside.update((user, *re.split(r"[/:?#,]", host + after, maxsplit=8)))
        if password and not _is_variable(password) and not _is_placeholder(password):
            add(user, password)
    for match in _PAIR.finditer(value[:32_768]):
        field, word = match.group(1), match.group(2).strip("'\"{}")
        if field.lower() in _BESIDE:
            beside.add(word)
        elif _is_secret_setting(field, word):
            found.update((word, unquote(word)))
    if value[0] in "{[":  # Credentials as JSON: by the names of its fields, as in what a caller sends.
        try:
            found |= secrets_sent(json.loads(value))
        except (ValueError, RecursionError):
            pass
    alone = {word for word in found if len(word) >= 4 and word.lower() not in _COMMON and word not in beside}
    return alone.union(*(places for word, places in placed.items() if word and word not in alone))


def secrets_of_environment(environment, shown=None):
    """The secrets among the values of the environment: by a short word in the name, by their form, a key and a password in an address.

    The longer names (`..._KEY`, `..._SECRET`) are judged by the caller (_without_environment of bootstrap.py).
    """
    found = set()
    for name, value in environment.items():
        if not value:
            continue
        # PWD is the folder that the process runs in.
        named = name not in ("PWD", "OLDPWD") and _is_password_word_name(name, _ENVIRONMENT_WORDS) and len(value) >= 4
        if (named and not _is_stand_in(value) and not value.startswith("/")) or is_generated_key(value):
            found.add(value)
        found |= _keys_in(value, shown, deployed=True)
        found |= _passwords_in(value)
    return found


_is_hex = _any(r"^[0-9a-f]{20,}\Z")


def hide_values(text, values):
    """``text`` without ``values``, also where one stands escaped, or cut short as an error of pydantic shows a long one."""
    forms = {form for value in values for form in (value, repr(value)[1:-1], json.dumps(value)[1:-1])}
    for form in sorted(forms, key=len, reverse=True):
        text = text.replace(form, MARK)
    for value in values:
        if len(value) < 2 * _WINDOW or not (is_generated_key(value) or _is_hex(value)):
            continue
        for part, pattern in ((value[:_WINDOW], r"[^\s'\"]*"), (value[-_WINDOW:], None)):
            at = text.find(part)
            while at != -1:
                start, end = at, at + _WINDOW
                if pattern is None:
                    while start > 0 and not re.match(r"[\s'\"]", text[start - 1]):
                        start -= 1
                else:
                    end = re.compile(pattern).match(text, end).end()
                text = text[:start] + MARK + text[end:]
                at = text.find(part, start + len(MARK))
    return text


_READ = 8_192  # The most of an error's text that is looked at: far more than is shown.
_VALUES = 100_000  # The most values of a request that are looked at. Of a larger one no error's text is shown at all.
_CUT = re.compile(r"\.\.\.|…")


def _values_in(values):
    """Every value among ``values``, however deep; None at the end when there are more than are looked at."""
    stack, visited = list(values), 0
    while stack:
        if visited == _VALUES:
            yield None
            return
        value = stack.pop()
        visited += 1
        if isinstance(value, dict):
            stack.extend(value.values())
        elif isinstance(value, (list, tuple)):
            stack.extend(value)
        else:
            yield False if value is None else value


def texts_sent(*values):
    """The texts (4 characters or more) among the values that a caller sent."""
    return {value for value in _values_in(values) if isinstance(value, str) and len(value) >= 4}


def _forms(value):
    """``value`` as it is, and as repr and JSON write it."""
    if value.isascii() and value.isprintable() and not re.search(r"[\"'\\]", value):
        return [value]
    return list(dict.fromkeys((value, repr(value)[1:-1], json.dumps(value)[1:-1], json.dumps(value, ensure_ascii=False)[1:-1])))


def _longest(text, forms):
    """For every place in ``text``, how much of the beginning of one of ``forms`` stands there at most."""
    forms = sorted(form[:_READ] for form in forms)
    for at in range(len(text)):
        rest, longest = text[at:], 0
        place = bisect.bisect_left(forms, rest)
        for form in forms[max(place - 1, 0):place + 1]:  # What begins most alike stands beside it in the order.
            low, high = 0, min(len(form), len(rest))
            while low < high:
                middle = (low + high + 1) // 2
                low, high = (middle, high) if form[low:middle] == rest[low:middle] else (low, middle - 1)
            longest = max(longest, low)
        yield longest


def _without(text, forms):
    """``text`` without ``forms``, and without their beginnings and ends: an error of pydantic shows no more of a long value.

    Ten characters are enough to know a beginning; where the text says that it was cut, three. The forms are looked up at the
    places of the text and not one after another in it: a request can hold 100,000 of them, and no other run goes on meanwhile.
    """
    whole = {form for form in forms if len(form) < 2 * _WINDOW}  # Of a longer one the beginning is enough.
    sizes = {len(form) for form in whole}
    places = [(at, at + size) for size in sizes for at in range(len(text) - size + 1) if text[at:at + size] in whole]
    for step in (1, -1):  # An end is a beginning when everything is read backwards.
        shown, words = text[::step], [form[:_READ] if step == 1 else form[-_READ:][::-1] for form in forms]
        cuts = [cut.start() for cut in _CUT.finditer(shown)]
        of_long = _longest(shown, [word for word in words if len(word) >= 2 * _WINDOW])
        of_short = _longest(shown, [word for word in words if len(word) < 2 * _WINDOW])
        for at, (long, short) in enumerate(zip(of_long, of_short)):
            size, cut = max(long, short), bisect.bisect_left(cuts, at + 3)
            if cut == len(cuts) or cuts[cut] > at + size:
                size = long if long >= _WINDOW else 0
            if size:
                places.append((at, at + size) if step == 1 else (len(text) - at - size, len(text) - at))
    kept, done = [], 0
    for start, end in sorted(places):
        if start > done or not kept:  # Two that touch or overlap become one.
            kept += [text[done:start], MARK]
        done = max(done, end)
    return "".join(kept) + text[done:]


def hide_sent(text, sent, environment, contents):
    """The text of an error without what must not come back through it; "" when that cannot be told.

    With ``contents`` only secrets go: those among ``sent``, the values that a caller sent, and those of the environment, also one
    that is a part of a value, as the password in an address. Without, every text of 4 or more characters that was sent goes too,
    and every value of 8 or more of the environment, because a deployed variable cannot be told apart by its name here. A text
    that stands there cut short, at its beginning or its end, goes too.
    """
    if any(value is None for value in _values_in(sent)):
        return ""
    if len(text) > _READ:  # The last word may be cut, so it goes.
        text = text[:_READ].rpartition(" ")[0] or text[:_READ - 400]
    values = secrets_sent(*sent, shown=text) | secrets_of_environment(environment, text)
    if contents:
        text = hide_values(text, values)
    else:  # All at once: of an address without its password the server would stay.
        values |= texts_sent(*sent) | {value for value in environment.values() if len(value) >= 8}
    return _without(text, [form for value in values for form in _forms(value)])
