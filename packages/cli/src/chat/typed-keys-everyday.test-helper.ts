/** 200 lines as people type them into a chat about code, with everything in them that is long or looks random and is no key. */
export function everydayLines(): readonly string[] {
  return LINES.split("\n").filter((line) => line.length > 0);
}

const LINES = `
hi
hello, what can you do?
fix the login page
why does this fail: npm ERR! code ELIFECYCLE
run the tests and tell me which ones are red
make a snake game in one html file
go on
yes
no, use the other one
stop
what did you change?
undo the last change
write a README for this project
explain src/index.ts to me
add a dark mode
the button on the start page does nothing
translate this to German: good morning
summarize https://example.com/blog/2025/11/how-we-built-it
look at commit 85ddc353d73453d537231b160902adcfc311e1ae
revert 4f1e2d3c
git show 96a88f889882b3e9931285257d5b059dc515db73 --stat
compare 6a19279adbc41c8c81b70fe3f0f71bac995de1be with b2881f8a6969157e9b176594afe53e4d9cc26f7a
what is in HEAD~3?
cherry-pick a1b2c3d onto main
the sha256 is e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
md5 d41d8cd98f00b204e9800998ecf8427e does not match
sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg== in the lock file
integrity sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=
the id is 550e8400-e29b-41d4-a716-446655440000
open ticket 7c9e6679-7425-40de-944b-e07fc1f90ae7
user 01ARZ3NDEKTSV4RRFFQ69G5FAV can not log in
order_id 6592008029c8c3e4dc76256c is missing
trace id 4bf92f3577b34da6a3ce929d0e0e4736 has no parent
span 00f067aa0ba902b7 took 3 seconds
request req_7f3a9c1b2d is slow
the session is sess_01hq3k5m7n9p
container 3f4e8b2a1c9d exited with 137
docker pull ghcr.io/example/app@sha256:9b2a28eb47540823042a2ba401386845089bb7b62a9637d55816132c4c3c36eb
image tag 2025-12-26T07-33-02Z-85ddc353
restart pod web-7d4b9c6f5d-x2k8p
kubectl logs api-server-6b8f9d7c5-qwz4t -n production
sk-learn is not installed
pip install scikit-learn
use sk-learn for the clustering
import sk-image and show me the edges
what does the sk- prefix mean?
an OpenAI key starts with sk- and an Anthropic key with sk-ant-
where do I put my API key?
put the key in .env as ANTHROPIC_API_KEY=your-key-here
OPENAI_API_KEY=sk-your-openai-api-key-goes-right-here
export ANTHROPIC_API_KEY=sk-ant-your-api-key-goes-here
set GITHUB_TOKEN to <your token>
the token is in the vault
read process.env.STRIPE_SECRET_KEY instead of the constant
GITHUB_TOKEN=\${{ secrets.GITHUB_TOKEN }}
the header is Authorization: Bearer <token>
ghp_ tokens are the classic ones
AKIA is the prefix of an access key id
hf_transfer makes downloads faster
use hf_hub_download for the weights
gsk_client is undefined
the variable is called xai_client_with_retries_and_backoff
task-skeleton-loading-animation-component is broken
rename desk-lamp-with-usb-charging-port.png
risk-assessment-for-the-new-payment-flow.docx is out of date
disk-usage-by-folder-and-owner-2025-12.csv has no header
ask-the-user-before-you-delete-anything-important
mask-the-email-address-in-the-log-output please
open packages/cli/src/chat/tui/components/use-question-keys.ts
delete packages/studio/dist/assets/index-BkQ3xZ7a.js
why is node_modules/.pnpm/@babel+core@7.26.0/node_modules/@babel/core so big?
read ./docs/2025/q4/meeting-notes-product-and-engineering-2025-12-18.md
the file is /var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T/omega-1a2b3c/out.json
C:\\Users\\user\\AppData\\Local\\Temp\\tmp3F2A9C1B\\report.txt is empty
~/Library/Application Support/Code/User/settings.json has a comment in it
chunk-vendors.4e8b1a2c9d3f7a6b.js returns 404
main.7f3c2b1a.chunk.css is not loaded
fonts/Inter-roman.var-Regular-DiVDrmQJ.woff2 is too large
screenshots/IMG_20251226_073302_HDR_edited-2-final-FINAL.jpg
move Untitled_document_final_v3_reviewed_2025-12-20.pdf
make the class name SettingsPageHeaderWithBreadcrumbsAndActions shorter
rename getServerSidePropsForAuthenticatedUserWithRedirect
the constant MAX_NUMBER_OF_CONCURRENT_BACKGROUND_TASKS_PER_WORKSPACE is 4
what does AbstractSingletonProxyFactoryBean do?
the function is called handleOnClickSubmitButtonInCheckoutFormV2
explain this regex: /^[A-Za-z0-9+/]{43}=$/
regex ^sk-[a-zA-Z0-9]{48}$ matches nothing
match /ghp_[A-Za-z0-9]{36}/ in the log
decode aGVsbG8gd29ybGQ=
what is SGVsbG8sIHRoaXMgaXMgYSB0ZXN0IG9mIGJhc2U2NA== in plain text?
encode "hello world" as base64
data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk
convert 0x7fffffffe4d0 to decimal
segfault at 0000000000000018 rip 000055d0c0a4b1f2
the address 0x742d35Cc6634C0532925a3b844Bc454e4438f44e is a contract
transaction 0x5c504ed432cb51138bcf09aa5e8a410dd4a1e204ef84bfed1be16dfba1b22060 failed
the public key is ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl sam@laptop
fingerprint SHA256:uNiVztksCsDhcc0u9e8BrJrXVm+f0eVdLb1MkbRPxMs
gpg key 3AA5C34371567BD2
connect to 192.168.1.17:8080
ping 2001:0db8:85a3:0000:0000:8a2e:0370:7334
the mac is 00:1A:2B:3C:4D:5E
curl -s http://localhost:3000/api/v1/users?page=2&limit=50&sort=created_at
open http://127.0.0.1:4100/chat/6f9619ff-8b86-d011-b42d-00cf4fc964ff
https://github.com/example/app/pull/1234/files#diff-5b1cdb0c5a7e
https://github.com/example/app/blob/85ddc353d73453d537231b160902adcfc311e1ae/README.md#L106
https://www.youtube.com/watch?v=dQw4w9WgXcQ
https://example.com/document/d/1A2b3C4d5E6f7G8h9I0jKlMnOpQrStUvWxYz/edit
https://example.com/reset?step=2&lang=en-US&utm_source=newsletter
https://figma.com/file/AbCdEfGhIjKlMnOpQrSt/Design-System
write to sam.taylor+newsletter@example.com
call +49 30 901820
the price is 1,299.00 EUR
IBAN DE89370400440532013000 is the example of the bank
invoice 2025-000123-ACME is not paid
ISBN 978-3-16-148410-0
the version is 1.13.2-rc.4+build.20251226
upgrade react from 18.3.1 to 19.2.0
npm install @types/node@24.10.1 --save-dev
npx create-vite@latest shop --template react-ts
pip install torch==2.9.1+cu128
pnpm --filter @omega/cli test
yarn add lodash.debounce@4.0.8
brew install postgresql@17
apt-get install -y libnss3 libatk-bridge2.0-0
claude-opus-4-8-20251101 or claude-sonnet-4-6?
switch to gpt-6.3-astra
meta-llama/Llama-3.3-70B-Instruct-Turbo is too slow
use accounts/fireworks/models/deepseek-v3p1
fw_scanner_needs_a_longer_timeout_value
Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8
bge-large-en-v1.5 for the embeddings
text-embedding-3-large has 3072 numbers
gemini-3.1-pro-preview-customtools
arn:aws:iam::123456789012:role/service-role/lambda-basic-execution
s3://my-company-data-lake-production-eu-central-1/raw/2025/12/26/
i-0abcd1234efgh5678 is stopped
ami-0c55b159cbfafe1f0 is too old
subnet-0bb1c79de3EXAMPLE has no route
projects/my-project-123456/locations/europe-west3/clusters/main
gs://training-runs-2025/checkpoint-00012000/model.safetensors
postgres://localhost:5432/shop_development
redis://127.0.0.1:6379/0
SELECT * FROM users WHERE created_at > '2025-12-01' ORDER BY id DESC LIMIT 100;
ALTER TABLE orders ADD COLUMN shipped_at timestamptz;
index idx_orders_customer_id_created_at_desc is not used
the migration 20251226073302_add_shipping_address_to_orders fails
model_hub/migrations/0149_auto_20251221_0712.py has two parents
error TS2345: Argument of type 'string | undefined' is not assignable
TypeError: Cannot read properties of undefined (reading 'map')
at Object.<anonymous> (/home/user/app/src/index.test.ts:12:34)
error[E0502]: cannot borrow \`x\` as mutable
panic: runtime error: index out of range [5] with length 5
java.lang.NullPointerException: Cannot invoke "String.length()"
ModuleNotFoundError: No module named 'sklearn'
HTTP 429 Too Many Requests, retry-after: 30
x-request-id: 8b6f1f2e-0c1d-4a36-9a5c-1c2e5b6d7f80
etag: W/"5e3-18c9f0d2b80"
set-cookie: theme=dark; Path=/; Max-Age=31536000
content-security-policy: default-src 'self'
grid-template-columns: repeat(auto-fill, minmax(240px, 1fr))
color #1a2b3c4d is too dark
linear-gradient(135deg, #667eea 0%, #764ba2 100%)
<div class="flex items-center justify-between px-4 py-2">
bg-gradient-to-r from-indigo-500 via-purple-500 to-pink-500
a password field with a show button
the password is wrong every time, why?
secret santa: draw names for 12 people
is the token count shown anywhere?
how many tokens did this cost?
the csrf token is missing in the form
count the tokens in prompts/system.md
a key press on Enter should send the form
which keys does the game use? arrow keys and space
keyboard-shortcut-overlay-does-not-close-on-escape
primary key (tenant_id, id)
foreign key orders_customer_id_fkey is violated
sort by key, then by value
Schlüssel für die Übersetzung fehlen
\u65e5\u672c\u8a9e\u306e\u30c6\u30b9\u30c8\u3092\u8ffd\u52a0\u3057\u3066\u304f\u3060\u3055\u3044
corrige el error en la página de inicio
pourquoi le bouton « Envoyer » ne marche pas ?
donaudampfschifffahrtsgesellschaftskapitaen is one word
supercalifragilisticexpialidocious
aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
1234567890123456789012345678901234567890
qwertyuiopasdfghjklzxcvbnm1234567890
----------------------------------------
the build number is 20251226.4.85ddc353
v2025.12.26-nightly+sha.85ddc353d734
E2E_BASE_URL=http://localhost:4173 pnpm e2e
NODE_OPTIONS=--max-old-space-size=8192 pnpm build
DATABASE_URL is not set
crontab: 0 3 * * 1-5 /usr/local/bin/backup.sh
chmod 600 ~/.ssh/config
ffmpeg -i in.mp4 -vf scale=1280:-2 -crf 23 out.mp4
awk -F, '{print $3}' report.csv | sort | uniq -c
grep -rn "TODO" src --include=*.ts
find . -name "*.log" -mtime +7
tar -xzf backup-2025-12-25T23-59-59Z.tar.gz
licence number ABCDE-12345-FGHIJ-67890 is only an example in the manual
seed 8675309 gives the same picture
flight LH2034 lands at 18:05
the lottery numbers are 4 8 15 16 23 42
measure p50 and p95 for /api/search
what is the difference between let and const?
write a haiku about autumn
thanks, that works
`;
