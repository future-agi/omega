"""The lines of packages/core/src/secret-text-values.test.ts, and what a caller sends or an environment holds."""
import base64
import json
import random
import re
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from omega_bridge._secret_text import MARK, hide_secrets, hide_sent, hide_values, is_generated_key, secrets_of_environment, secrets_sent, texts_sent

SMALL = "abcdefghijklmnopqrstuvwxyz"
CHARS = SMALL + SMALL.upper() + "0123456789"
seed = 20_261_225


def made(length):
    """A made-up value, the same ones in every run, with small and large letters and two digits."""
    global seed
    while True:
        value = ""
        for _ in range(length):
            seed = seed * 48_271 % 2_147_483_647
            value += CHARS[seed % len(CHARS)]
        if re.search("[a-z]", value) and re.search("[A-Z]", value) and re.search(r"\d.*[A-Za-z].*\d|\d\d.*[A-Za-z]", value):
            return value


# A line with a secret at the sign, and how long the shortest one is that is hidden there.
WITH_A_SECRET = (
    ("MISTRAL_API_KEY=§ node a.mjs", 6), ("export MY_TOKEN=§", 6), ("MY_SECRET=§", 6), ("DB_PASSWORD=§", 6),
    ("mysql --password=§ db", 6), ("mysql --password § db", 6), ("tool --api-key § --verbose", 6), ("tool --client-secret '§'", 6),
    ("curl -u me:§ https://h.test", 6), ("curl -s 'https://h.test/a?b=1&c=2' --user 'me:§'", 6), ("curl https://h.test \\\n  -u me:§", 6),
    ("curl https://api.h.test/v1 -u §:", 20), ("sshpass -p '§' ssh me@h.test", 6), ("mysql -u root -p§ db", 6),
    ("psql postgres://me:§@db.test/x", 6), ("redis-cli -u redis://:§@db.test", 6), ("psql 'postgres://me:$§@db.test/x'", 6),
    ("psql 'postgres://me:<§>@db.test/x'", 6), ("AccountName=me;AccountKey=§==;EndpointSuffix=core.test", 20),
    ("curl -H 'x-api-key: §' https://h.test", 6), ("curl -H 'Authorization: §' https://h.test", 10),
    ('curl -H "Authorization: Bearer §" https://h.test', 10), ("curl 'https://h.test/v1?api_key=§&x=1'", 6),
    ('{"apiKey":"§","name":"a"}', 6), ('{\\"client_secret\\":\\"§\\"}', 6), ("password: §", 6), ("  token: § # of the build", 6),
    ("//registry.npmjs.org/:_authToken=§", 6),
)
ORDINARY = (
    "export TOKEN=$MY_TOKEN && echo $OPENAI_API_KEY", "OPENAI_API_KEY=${KEY} node a.mjs", "PASSWORD=${DB_PASSWORD:-postgres} docker compose up",
    "TOKEN=$(gcloud auth print-access-token) make", "set TOKEN=%MY_TOKEN%", "token=${{ secrets.NPM_TOKEN }}", "API_KEY=your-key-here",
    "API_KEY=<your key>", "password=changeme", "OPENAI_API_KEY=sk-... node a.mjs", "`token=...`-style values, and `password=$PASS`, too",
    "password: string;", "readonly apiKey?: string;", "client(token=token, password=self.password, api_key=os.environ['X'])",
    "const token = await getToken(); const password = process.env.PASSWORD;", "sessionToken: process.env.S3_SESSION_TOKEN ?? '',",
    "const url = `${base}?key=${apiKey}`;", "api_key=os.getenv('API_KEY')", "password: z.string().min(8)",
    "secret: sha256, token: uint256, tokens: 1200, max_tokens=4096", 'curl -u "$USER:$PASS" https://h.test',
    'curl -H "Authorization: Bearer $TOKEN" https://h.test', "printf 'Authorization: Bearer %s\\n' \"$(cat token)\" | curl -H @- https://h.test",
    'send(401, { error: "Send Authorization: Bearer <token>." })', "docker run -u 1000:1000 app && curl https://h.test",
    "curl https://h.test\ndocker run --user 1000:1000 app", "psql postgres://$USER:$PASS@db.test/x or postgres://me:<password>@db.test/x",
    "git clone ssh://git@github.com/a/b.git && psql postgres://postgres@localhost/db", "mysql -p -u root db; mkdir -p a/b1",
    "mycli --password-file ./keys/1.txt --token ./t1 --token-limit 4096", "AccountKey=<key>;EndpointSuffix=core.test",
    "* token: the token to use, Authorization: required",
    "RuntimeError: no policy found for claim C-307, order 4711, ticket ABC-123, invoice INV-2026-0042",
    '{"claimId":"C-307","order":"4711","customer":"C-10442"}',
    "run workflow_run_0a1b2c3d-1111-4222-8333-444455556666 in session thread_0a1b2c3d-1111-4222-8333-444455556666 failed",
    "password reset for customer C-10442, token usage for run run_01HZX8J7Q4K9",
)


class SecretText(unittest.TestCase):
    def test_hides_the_secret_of_every_line_a_short_one_too(self):
        for form, shortest in WITH_A_SECRET:
            for length in (shortest, 12, 24, 40):
                for _ in range(40 if length >= shortest else 0):
                    secret = made(length)
                    line = form.replace("§", secret)
                    hidden = hide_secrets(line)
                    self.assertNotIn(secret, hidden, line)
                    self.assertIn(MARK, hidden, line)
                    self.assertEqual(hide_secrets(hidden), hidden, line)

    def test_leaves_a_line_without_one_as_it_is(self):
        for line in ORDINARY:
            self.assertEqual(hide_secrets(line), line)

    def test_a_sent_value_is_a_secret_by_its_field_or_by_its_form(self):
        key, private = made(40), made(6)
        sent = {"claim": "C-307", "mode": "production", "note": "the customer asks for a refund", "thread": "0a1b2c3d-1111-4222-8333-444455556666",
                "max_tokens": 4096, "auth": {"api_key": private, "secretRef": "vault/first"}, "rows": [{"password": "correct horse"}, key],
                "headers": {"Authorization": "Basic c29tZTp0aGluZw=="}, "page": "https://h.test/orders/2026/C-307"}
        self.assertEqual(secrets_sent(sent, None, ["C-10442", "ann@example.test"]), {private, "correct horse", key, "Basic c29tZTp0aGluZw=="})

    def test_a_short_word_for_a_password_names_one(self):
        for name in ("pwd", "passwd", "pass", "passcode", "pin", "auth", "bearer", "db_pass", "dbPass", "DB_PASS", "userPin", "pin_code", "auth-header"):
            self.assertEqual(secrets_sent({name: "swordfish"}), {"swordfish"}, name)
            self.assertEqual(secrets_sent({name: ["swordfish"]}), {"swordfish"}, name)
        for name in ("author", "compass", "spin", "passenger", "auth_type", "authUser", "pin_count", "bypass"):
            self.assertEqual(secrets_sent({name: "swordfish"}), set(), name)
        self.assertEqual(secrets_sent({"auth": {"user": "ann", "pin": "4815"}}), {"4815"})
        for name in ("ADMIN_PIN", "PEPPER", "SESSION_SALT", "JWT_SIGNING", "LICENSE", "DB_PWD", "SMTP_PASS"):
            self.assertEqual(secrets_of_environment({name: "swordfish"}), {"swordfish"}, name)
        self.assertEqual(secrets_of_environment({"PWD": "/srv/app", "OLDPWD": "/srv", "AUTHOR": "Ann Example", "AUTH_TYPE": "basic-auth", "MAX_TOKENS": "4096"}), set())

    def test_a_key_inside_an_address_or_a_sentence_goes_alone(self):
        key, small = made(24), "9f2c4e6a8b0d1f3a5c7e9b1d3f5a7c9e"
        hook = "https://hooks.h.test/services/T0123ABCD/B0123ABCD/"
        for value in (hook + key, f"https://h.test/v1?sig={key}&page=2", f"use the key {key} for C-307, please"):
            self.assertEqual(secrets_sent({"note": value}), {key}, value)
            self.assertEqual(secrets_of_environment({"HOOK": value}), {key}, value)
        error = f"Client error '404 Not Found' for url '{hook}{key}'"
        self.assertEqual(hide_values(error, secrets_of_environment({"SLACK_WEBHOOK_URL": hook + key})), f"Client error '404 Not Found' for url '{hook}{MARK}'")
        self.assertEqual(secrets_of_environment({"TEAMS_WEBHOOK": f"https://h.test/hook/0a1b2c3d-1111-4222-8333-444455556666/{small}"}), {small})
        self.assertEqual(secrets_of_environment({"BASE": "https://my-service-1a2b3c.europe-west1.h.test/api/v1/customers", "BUILD": small}), set())

    def test_a_generated_key_is_no_id_word_or_path(self):
        self.assertTrue(is_generated_key(made(32)))
        for value in ("workflow_run_0a1b2c3d-1111-4222-8333-444455556666", "run_01HZX8J7Q4K9ZZZZZZZZZZZZ", "customer-support-production-2026-01",
                      "/home/ana/Projects/Agent2/run.py", "https://h.test/Q1/Report2026Final", "2026-12-25T16:11:10.000Z", "InvoiceNumber20260042Final"):
            self.assertFalse(is_generated_key(value), value)

    def test_the_environment_gives_generated_values_and_the_password_of_an_address(self):
        key = made(40)
        environment = {"STAGE": "production", "HOME": "/home/ana", "MODE_ID": key, "DATABASE_URL": "postgres://ann:s3cretpw@db.test/x", "REGION": "eu-central-1"}
        self.assertEqual(secrets_of_environment(environment), {key, "s3cretpw"})

    def test_a_value_is_hidden_escaped_and_cut_short(self):
        key = made(48)
        self.assertEqual(hide_values(f"bad key '{key}' for C-307", {key}), f"bad key '{MARK}' for C-307")
        for text in (f"[type=int_type, input_value='{key[:22]}...{key[-20:]}', input_type=str]", f"input_value='{key[:15]}', for C-307"):
            hidden = hide_values(text, {key})
            self.assertFalse(any(key[at:at + 10] in hidden for at in range(len(key) - 9)), hidden)
            self.assertIn("input_value='", hidden)
        self.assertNotIn("dle", hide_values(repr('mid"dle\n1'), {'mid"dle\n1'}))

    def test_a_picture_that_was_sent_does_not_hold_up_the_error(self):
        key, picture = made(40), base64.b64encode(random.Random(4711).randbytes(6_000_000)).decode()
        error = f"no policy for {key}, picture {picture[:14]}...{picture[-14:]}"
        started = time.perf_counter()
        hidden = hide_values(error, secrets_sent({"image": f"data:image/png;base64,{picture}", "note": f"use {key}"}, shown=error))
        self.assertLess(time.perf_counter() - started, 3)
        self.assertNotIn(key, hidden)

    def test_an_error_shows_what_was_sent_but_no_secret_and_without_contents_nothing_of_it(self):
        token, question = "typed-planted-" + "0123456789abcdef", "Why was the invoice of March for Ann Example refused a second time?"
        sent = ({"question": question, "n": 7}, None, {"token": token, "limit": token})
        # pydantic shows the beginning and the end of a long value.
        text = f"1 validation error: got {token!r}; input_value={question[:24]!r}...{question[-24:]!r}, {question}"
        self.assertEqual(hide_sent(text, sent, {}, True), text.replace(token, MARK))
        self.assertEqual(hide_sent(text, sent, {}, False), f"1 validation error: got '{MARK}'; input_value='{MARK}'...'{MARK}', {MARK}")
        self.assertEqual(hide_sent("no claim C-307 in eu-region-7", ({"id": "C-307"},), {"REGION": "eu-region-7"}, False), f"no claim {MARK} in {MARK}")
        self.assertEqual(texts_sent({"changeme": "hi"}, None, {"a": token, "b": [token, "four"]}), {token, "four"})

    def test_a_value_that_stands_there_cut_short_is_hidden_too(self):
        long = "".join(("ab12cd34ef56", "gh78ij90kl12", "mn34op56qr78", "st90uv12wx34", "yz56"))
        cut = f"input_value='{long[:24]}...{long[-24:]}', input_type=str"
        for contents in (True, False):
            self.assertEqual(hide_sent(cut, ({"api_key": long},), {}, contents), f"input_value='{MARK}...{MARK}', input_type=str")
        # An ordinary text stays with contents; without, three characters beside the cut are enough.
        text = "input_value={'diagnosis': 'asthma, se...': 'in March'}, id... vere'"
        sent = ({"diagnosis": "asthma, severe", "note": "id card"},)
        self.assertEqual(hide_sent(text, sent, {}, True), text)
        self.assertEqual(hide_sent(text, sent, {}, False), f"input_value={{'diagnosis': '{MARK}...': 'in March'}}, id... vere'")

    def test_a_part_of_a_value_of_the_environment_is_hidden_with_and_without_contents(self):
        # What libraries write of an address or a setting that they cannot use: the password alone, or a piece of it.
        word, rough, key = "sword-of-ann-4", "quay7/lane#nine@pier", made(24)
        environment = {"DATABASE_URL": f"postgres://desk:{word}@db.h.test/claims", "CACHE_URL": "redis://:s%C3%A9same%2Fopen@cache.h.test/0",
                       "OLD_URL": f"postgresql://desk:{rough}@db.h.test/x", "DSN": "host=db.h.test user=desk password='two words' port=5432",
                       "STORE": "DefaultEndpointsProtocol=https;AccountName=desk;Password=pw-of-the-store;", "MODE": "a=b max_tokens=4096", "PORT": "5432",
                       "PLAIN_URL": "postgres://db.h.test:5432/x?application_name=ann@h.test", "ESCAPED_URL": "https://desk:Bay7%3ALane@h.test", "JSON": '{"db": {"password": "pier 9 east"}}', "BACK_URL": r"https://desk:Harbour\Lane9@h.test"}
        for text, hidden in ((f'invalid integer value "{word}" for connection option "port"', f'invalid integer value "{MARK}" for connection option "port"'),
                             (f"Failed to resolve 'desk:{word}@db.h.test'", f"Failed to resolve 'desk:{MARK}@db.h.test'"),
                             ("WRONGPASS for s\u00e9same/open", f"WRONGPASS for {MARK}"), ("cannot use two words here", f"cannot use {MARK} here"),
                             ("Port could not be cast to integer value as 'quay7'", f"Port could not be cast to integer value as '{MARK}'"),
                             ("nonnumeric port: 'Lane'", f"nonnumeric port: '{MARK}'"), ("no host desk:Harbour", f"no host desk:{MARK}"), ("no pier 9 east", f"no {MARK}"),
                             ("signature of pw-of-the-store is wrong", f"signature of {MARK} is wrong")):
            for contents in (True, False):
                self.assertEqual(hide_sent(text, ({"claim": "C-1"},), environment, contents), hidden)
            self.assertNotRegex(hide_sent('database "lane#nine@pier@db.h.test/x" does not exist', (), environment, contents), "lane|nine|pier")
        # The whole address goes as one without contents, its server too.
        self.assertEqual(hide_sent(f"bad {environment['DATABASE_URL']}!", (), environment, False), f"bad {MARK}!")
        for contents in (True, False):  # So does a key in the middle of a text that was sent.
            self.assertEqual(hide_sent(f"bad key {key}", ({"note": f"use the key {key} for C-307"},), {}, contents), f"bad key {MARK}")
            self.assertEqual(hide_sent("port 5432 of a is b, 4096", (), environment, contents), "port 5432 of a is b, 4096")

    def test_a_password_that_is_an_ordinary_word_leaves_other_words(self):
        for value, text in (("host=localhost dbname=shop user=shop password=shop", "no file /home/alice/shop/list.json"),
                            ("postgres://postgres:postgres@db.h.test/postgres", 'database "postgres" does not exist'),
                            ("postgres://desk:claims-desk-1@claims-desk-1:5432/x", "cannot reach claims-desk-1"), ("token=user", 'relation "users" does not exist'),
                            ("http://[::1]:8080/pkg/@scope/name", "no route to [::1]:8080/pkg/"), ("redis://:%2F%2F@cache/0", "see https://docs.h.test/x")):
            for contents in (True, False):
                self.assertEqual(hide_sent(text, (), {"SETTING": value}, contents), text)
        # A setting that names no secret is none.
        for value, text in (("token_url=https://login.h.test/oauth/token", "no route to https://login.h.test/oauth/token"), ("api_key_header=X-Shop-Key", "no header X-Shop-Key"),
                            ("ssl.key.password=/run/secrets/kafka", "no such file: /run/secrets/kafka"), ("token_ttl=86400 token_limit=8000", "more than 8000 in 86400 s"),
                            ("mongodb://a.h.test:27017,b.h.test:27017/x?user=ann@h.test", "no answer from b.h.test:27017")):
            self.assertEqual(hide_sent(text, (), {"SETTING": value}, True), text)
        # In its place such a word is hidden all the same, also without the scheme in front.
        for contents in (True, False):
            self.assertNotIn("guest", hide_sent("cannot reach desk:guest@db.h.test", (), {"SETTING": "redis://desk:guest@db.h.test/0"}, contents))
        self.assertEqual(hide_secrets("cannot open postgres://desk:shop@db.h.test/x with password=shop"), f"cannot open postgres://{MARK}@db.h.test/x with password={MARK}")

    def test_a_long_value_of_the_environment_does_not_hold_up_an_error(self):
        for piece in ("postgres://a:", "a=", "a='", "password=a@", "a://b:c@", "a ", "redis://:a/@", "x =", "postgres://", "p=\"'", "://a:b/@"):
            began = time.perf_counter()
            secrets_of_environment({"LONG": (piece * 60_000)[:120_000]}, "bad")
            self.assertLess(time.perf_counter() - began, 2, piece)

    def test_a_text_is_hidden_as_json_writes_it(self):
        value = 'Z\u00fcrich: "Ann\'s" invoice\nof M\u00e4rz'
        for written in (value, repr(value), json.dumps(value), json.dumps(value, ensure_ascii=False)):
            self.assertNotIn("rich", hide_sent(f"bad value {written}", ({"note": value},), {}, False), written)

    def test_of_a_request_with_too_many_values_no_text_is_shown(self):
        many = {"first": "secret words here", "m": ["text"] * 100_000}
        self.assertEqual(hide_sent("bad: secret words here", (many,), {}, False), "")
        self.assertEqual(hide_sent("bad: secret words here", (many,), {}, True), "")

    def test_what_was_sent_does_not_hold_up_an_error_without_contents(self):
        picture, words = "iVBOR" * 1_600_000, [f"word number {n} of the list" for n in range(9_000)]
        began = time.perf_counter()
        text = hide_sent("cannot read " + words[17] + ": " + picture[:4_000], (picture, words), {}, False)
        self.assertLess(time.perf_counter() - began, 5)
        self.assertEqual(text, f"cannot read {MARK}: {MARK}")

    def test_of_many_texts_that_begin_alike_the_one_that_stands_there_is_hidden_to_its_last_character(self):
        texts = [f"The word for the door of house {n} is {word} and nobody else knows it" for n, word in enumerate(("amber", "birch", "cedar"))]
        for shown in ("The word for the door of house 1 is bir...", "The word for the door of house 2 is ced", "...rch and nobody else knows it"):
            self.assertEqual(hide_sent(f"bad: {shown}", (texts,), {}, False), "bad: " + ("..." if shown[:3] == "..." else "") + MARK + ("..." if shown[-3:] == "..." else ""))
        # The end of one and the beginning of the next can share characters.
        self.assertEqual(hide_sent("bad: ...secretabcdefg...", ("my secretabc", "abcdefg yours"), {}, False), f"bad: ...{MARK}...")

    def test_many_texts_do_not_hold_up_an_error_that_is_cut_in_many_places(self):
        words = [f"word number {n} of the desk" for n in range(50_000)]
        shown = " ".join(f"{word[:14]}...{word[-9:]}" for word in words[100:400])
        began = time.perf_counter()
        text = hide_sent(shown, (words,), {}, False)
        self.assertLess(time.perf_counter() - began, 10)
        self.assertNotRegex(text, "word|number|desk")

    def test_a_long_text_is_read_in_a_moment(self):
        for piece in ("password=", "password: a1b2c3 ", "--password ", "--a-", "authorization: ", "curl -u a:b1 ", "curl -u ", "mysql ", "://a:b@", "a_token.",
                      "password=${", "token=`,;", "token=a_", "eyJ", "sk-", "a://", "-----BEGIN PRIVATE KEY-----"):
            text = (piece * 4000)[:16_000]
            started = time.perf_counter()
            hide_secrets(text)
            self.assertLess(time.perf_counter() - started, 2, piece)


if __name__ == "__main__":
    unittest.main()
