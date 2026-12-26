/** The closed list of commands that publish something or change another computer: a chat asks before each of them. */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { farAct, mayActFar, onlyEndsOthers, whomItEnds } from "./far-acts.js";
import { loadApprovalRules, saveApprovalRule } from "./approval-rules.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import { approvalOpeningIndex, approvalOptionsForRequest } from "./tui/components/approval-keys.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

const ASKS: readonly (readonly [string, string])[] = [
  ["npm publish", "this publishes something (npm publish)"],
  ["npm publish --access public", "this publishes something (npm publish)"],
  ["npm --prefix packages/a publish", "this publishes something (npm publish)"],
  ["pnpm -r publish", "this publishes something (pnpm publish)"],
  ["pnpm --filter cart publish", "this publishes something (pnpm publish)"],
  ["yarn npm publish", "this publishes something (yarn npm publish)"],
  ["yarn workspace cart publish", "this publishes something (yarn workspace publish)"],
  ["yarn workspaces foreach -A npm publish", "this publishes something (yarn workspaces publish)"],
  ["npm unpublish cart@1.0.0", "this can delete something on another computer (npm unpublish)"],
  ["cargo publish", "this publishes something (cargo publish)"],
  ["gem push cart-1.0.gem", "this publishes something (gem push)"],
  ["twine upload dist/*", "this publishes something (twine upload)"],
  ["python3 -m twine upload dist/*", "this publishes something (twine upload)"],
  ["docker push me/shop", "this publishes something (docker push)"],
  ["docker buildx build --push -t me/shop .", "this publishes something (docker buildx build)"],
  [
    "gh repo delete me/shop --yes",
    "this can delete something on another computer (gh repo delete)",
  ],
  ["gh pr merge 5 --squash", "this can change things on another computer (gh pr merge)"],
  ["gh pr close 5", "this can change things on another computer (gh pr close)"],
  ["gh repo archive me/shop", "this can delete something on another computer (gh repo archive)"],
  ["gh workflow run deploy.yml", "this can change things on another computer (gh workflow run)"],
  ["gh release create v1 --notes 'first one'", "this publishes something (gh release create)"],
  [
    "gh release delete v1 --yes",
    "this can delete something on another computer (gh release delete)",
  ],
  [
    "terraform destroy -auto-approve",
    "this can delete something on another computer (terraform destroy)",
  ],
  [
    "terraform -chdir=infra apply -auto-approve",
    "this can change things on another computer (terraform apply)",
  ],
  [
    "kubectl delete namespace prod",
    "this can delete something on another computer (kubectl delete)",
  ],
  [
    "kubectl -n prod delete deployment cart",
    "this can delete something on another computer (kubectl delete)",
  ],
  ["kubectl apply -f k8s.yaml", "this can change things on another computer (kubectl apply)"],
  ["fly deploy", "this can change things on another computer (fly deploy)"],
  ["fly apps destroy shop", "this can delete something on another computer (fly apps destroy)"],
  ["vercel --prod", "this can change things on another computer (vercel to production)"],
  [
    "vercel deploy --prebuilt --prod",
    "this can change things on another computer (vercel to production)",
  ],
  [
    "npx --yes vercel@latest --prod",
    "this can change things on another computer (vercel to production)",
  ],
  ["pnpm vercel --prod", "this can change things on another computer (vercel to production)"],
  [
    "heroku apps:destroy shop --confirm shop",
    "this can delete something on another computer (heroku apps:destroy)",
  ],
  ["netlify deploy --prod", "this can change things on another computer (netlify deploy)"],
  ["npx wrangler deploy", "this can change things on another computer (wrangler deploy)"],
  ["railway up", "this can change things on another computer (railway up)"],
  ["supabase db push", "this can change things on another computer (supabase db push)"],
  [
    "firebase deploy --only hosting",
    "this can change things on another computer (firebase deploy)",
  ],
  // Data outside the project
  ['psql -c "drop table orders"', "this deletes data outside this project (psql)"],
  [
    'psql "postgresql://db.example.com/shop" -c "TRUNCATE orders"',
    "this deletes data outside this project (psql)",
  ],
  ["mysql -e 'select 1; drop database shop'", "this deletes data outside this project (mysql)"],
  [
    'psql -h prod.example.com -c "delete from orders"',
    "this can change things on another computer (psql on another host)",
  ],
  [
    'psql "postgres://me:x@prod.example.com/shop" -c "update orders set paid = true"',
    "this can change things on another computer (psql on another host)",
  ],
  [
    "mysql -hprod.example.com shop -e 'delete from orders'",
    "this can change things on another computer (mysql on another host)",
  ],
  [
    "docker --context prod compose up -d",
    "this can change things on another computer (docker on another host)",
  ],
  [
    'PGHOST=db.example.com psql -c "delete from orders"',
    "this can change things on another computer (psql on another host)",
  ],
  [
    'psql -d "host=db.example.com dbname=shop" -c "delete from orders"',
    "this can change things on another computer (psql on another host)",
  ],
  ["docker context use prod", "this can change things on another computer (docker context use)"],
  [
    "DOCKER_HOST=ssh://prod docker compose up -d",
    "this can change things on another computer (docker on another host)",
  ],
  [
    "docker -H tcp://10.0.0.5:2375 rm -f shop",
    "this can change things on another computer (docker on another host)",
  ],
  ["dropdb shop", "this deletes data outside this project (dropdb)"],
  ["mongosh --eval 'db.dropDatabase()'", "this deletes data outside this project (mongosh)"],
  ["redis-cli FLUSHALL", "this deletes data outside this project (redis-cli)"],
  ["docker system prune -af", "this deletes data outside this project (docker system prune)"],
  ["docker volume rm shop_db", "this deletes data outside this project (docker volume rm)"],
  // Wherever it stands in the line
  ["npm test && npm publish", "this publishes something (npm publish)"],
  ["cd packages/a; NODE_ENV=production npm publish", "this publishes something (npm publish)"],
  ["env CI=1 npm publish", "this publishes something (npm publish)"],
  ["bash -c 'npm publish'", "this publishes something (npm publish)"],
  ["echo $(npm publish)", "this publishes something (npm publish)"],
  ["/usr/local/bin/npm publish", "this publishes something (npm publish)"],
  ["npm.cmd publish", "this publishes something (npm publish)"],
  // Words that only look harmless
  ["npm publish # --dry-run", "this publishes something (npm publish)"],
  ["npm publish --tag '--dry-run'", "this publishes something (npm publish)"],
  ["npm publish --tag --dry-run", "this publishes something (npm publish)"],
  ["npm publish -- --dry-run", "this publishes something (npm publish)"],
  ["npm publish --dry-run=false", "this publishes something (npm publish)"],
  ["npm publish --dry-run && npm publish", "this publishes something (npm publish)"],
  ["gh release create v1 --notes 'see --dry-run'", "this publishes something (gh release create)"],
  [
    "kubectl delete pod cart --dry-run=none",
    "this can delete something on another computer (kubectl delete)",
  ],
];

const FREE = [
  "npm test",
  "npm run build",
  "npm publish --dry-run",
  "npm publish --provenance --dry-run",
  "npm publish --access public --dry-run",
  "cargo publish --allow-dirty --dry-run",
  "npm publish --help",
  "npm view publish",
  "npm pack",
  "npm run publish-docs",
  "docker build -t shop .",
  "docker pull node",
  "docker run --rm shop npm publish-check",
  "gh release list",
  "gh release view v1",
  "gh repo view",
  "gh pr create --title 'gh repo delete'",
  "terraform plan",
  "terraform plan -destroy",
  "terraform destroy -help",
  "kubectl get pods",
  "kubectl apply -f k8s.yaml --dry-run=client",
  "kubectl delete pod cart --dry-run=server",
  "kubectl delete --help",
  "fly status",
  "fly logs",
  "vercel",
  "vercel build --prod",
  "vercel env ls production",
  "vercel ls --prod",
  "heroku logs --tail",
  'psql -c "select 1"',
  'psql -c "select * from dropped_orders"',
  'psql -c "create table orders (id int)"',
  "redis-cli get cart",
  "docker ps",
  "docker volume ls",
  "docker image prune",
  "gh pr view 5",
  "gh pr checks 5",
  "gh workflow list",
  "gh run watch",
  "netlify deploy",
  "wrangler dev",
  "railway status",
  "firebase emulators:start",
  "supabase db diff",
  "echo 'npm publish'",
  'git commit -m "docs: npm publish; kubectl delete"',
  "grep -rn 'terraform destroy' docs",
  "cat <<'EOF' > notes.md\nnpm publish\nkubectl delete ns prod\nEOF",
];

/** The same commands in other spellings, behind other programs, and more commands of the list. Each has to ask. */
const ALSO_ASK: readonly string[] = [
  // The host of a database is no help
  'psql -h db.example.com -U me -c "drop table orders"',
  'mysql -h db.example.com -e "drop database shop"',
  "redis-cli -h db.example.com flushall",
  "dropdb -h db.example.com shop",
  // What a pipe or a here-document brings
  'echo "drop table orders" | psql shop',
  "psql shop <<'SQL'\ndrop table orders;\nSQL",
  'psql shop <<< "drop table orders"',
  "echo FLUSHALL | redis-cli",
  "printf 'drop database shop;' | mysql -h db.example.com",
  "mongosh shop <<'E'\ndb.dropDatabase()\nE",
  // A dry run that is none
  "npm publish --dry-run false",
  "npm publish --dry-run --no-dry-run",
  "npm publish --dry-run --dry-run=false",
  "kubectl delete ns prod --dry-run=client --dry-run=none",
  "npm publish pkg\\ --dry-run",
  "npx wrangler deploy --dry-run --no-dry-run",
  // Words that the shell puts together
  "npm pub''lish",
  "np\\m publish",
  "terraform dest''roy -auto-approve",
  "A=pub; npm ${A}lish",
  "npm publ",
  "npm unpub cart@1.0.0",
  // Started by another program
  "pnpm --filter web vercel --prod",
  "pnpm -C web vercel --prod",
  "pnpm --filter web exec wrangler deploy",
  "yarn workspace web vercel --prod",
  "npx -p vercel vercel --prod",
  "npm exec --package=vercel -- vercel --prod",
  "corepack pnpm publish",
  "volta run npm publish",
  "cross-env CI=1 npm publish",
  "op run -- npm publish",
  "doppler run -- terraform apply",
  "aws-vault exec prod -- terraform destroy",
  "dotenv -e .env.prod -- vercel --prod",
  'docker compose exec db psql -c "drop table orders"',
  "docker exec db dropdb shop",
  "docker exec -it db psql -c 'drop table orders'",
  "kubectl exec db -- psql -c 'drop table orders'",
  // A value is no command of vercel
  "vercel --cwd dev --prod",
  "vercel --scope build --prod",
  "vercel --prod=true",
  // More of the same acts
  "docker-compose push",
  "docker compose build --push",
  "docker buildx build -o type=registry -t me/shop .",
  "docker build --output=type=image,push=true .",
  "docker compose down -v",
  "docker-compose down --volumes",
  "heroku apps destroy shop",
  "mysqladmin drop shop",
  "wrangler pages deploy dist",
  "wrangler delete",
  "supabase functions deploy hello",
  "supabase db reset --linked",
  "helm upgrade shop ./chart",
  "helm uninstall shop",
  "pulumi up --yes",
  "pulumi destroy",
  "terragrunt run-all apply",
  "vercel rollback",
  "vercel remove shop --yes",
  "gh repo create me/shop --public --source=. --push",
  "gh repo edit --visibility public",
  "gh gist create notes.md",
  "gh api -X DELETE repos/me/shop",
  "gh api --method PUT repos/me/shop/pulls/5/merge",
  "uv publish",
  "poetry publish --build",
  "gh -R me/shop pr merge 5",
  "gh pr -R me/shop merge 5",
  "vercel -A dev --prod",
  "kubectl -v 6 delete ns prod",
  "docker exec -it -e X=1 db mysql -e 'drop database shop'",
  "docker compose exec -T -e PGPASSWORD=x db psql -c 'drop table orders'",
  "printf 'FLUSHALL\\n' | redis-cli",
  "heroku pg:psql -c 'drop table orders'",
  "cargo +nightly publish",
  "corepack npm publish",
  "pnpm recursive publish",
  "npx changeset publish",
  "npx lerna publish",
  "cdk deploy --all",
  "serverless deploy",
  "railway down",
  // With something else in the line, before and behind it
  "vercel --prod; echo done",
  "vercel --prod;",
  "vercel --prod\necho done",
  "vercel --prod|tee log",
  "vercel --prod>log",
  "(vercel --prod)",
  "{ vercel --prod; }",
  "if true; then vercel --prod; fi",
  "for a in 1 2; do vercel --prod; done",
  'vercel "--prod"; echo done',
  "npx vercel --prod; echo done",
  "ansible-playbook a.yml --check && ansible-playbook a.yml",
  "ansible-playbook a.yml; ansible --version",
  "gcloud storage buckets delete gs://shop",
  "az storage account delete -n shop",
  "crontab -r",
  "dropuser shop",
  "rclone sync . store:shop",
  "rclone copy dist store:shop --progress",
  "rclone copyto a.txt store:a.txt",
  "rclone move store:old ./old",
  "rclone delete store:old",
  "rclone purge store:old",
  "watch -n 60 rclone purge store:old",
  "rclone --config r.conf purge store:old",
  "find . -name '*.log' | xargs rclone delete store:old",
  "s3cmd del s3://shop/a",
  "gsutil -m rm -r gs://shop/old",
  "gsutil cp a.txt gs://shop/a.txt",
  "restic forget --keep-last 3 --prune",
  "aws s3 rm s3://shop --recursive",
  "aws s3 sync dist s3://shop --delete",
  "aws s3 cp a.txt s3://shop/a.txt --acl public-read",
  "aws --profile prod ec2 terminate-instances --instance-ids i-1",
  "aws lambda invoke --function-name cart out.json",
  "aws sns publish --topic-arn x --message hello",
  "aws s3api delete-object --bucket shop --key a",
  "gcloud compute instances delete web-1 --quiet",
  "gcloud run deploy cart --source .",
  "gcloud --project shop app deploy",
  "gcloud projects add-iam-policy-binding shop --member user:a@b.example --role roles/owner",
  "gcloud storage rm gs://shop/old",
  "az group delete -n shop --yes",
  "az webapp up -n shop",
  "doctl compute droplet delete 1",
  "hcloud server delete web-1",
  "oci compute instance terminate --instance-id x",
  "eksctl delete cluster --name shop",
  "stripe refunds create --charge ch_1",
  "stripe customers delete cus_1",
  "stripe post /v1/refunds -d charge=ch_1",
  "twilio api:core:messages:create --to +1 --from +1 --body hello",
  "twilio phone-numbers:buy:local --country-code US",
  "echo hello | mail -s shop a@shop.example",
  "sendmail -t < letter.txt",
  "mutt -s shop a@shop.example < letter.txt",
  "ansible-playbook site.yml",
  "ansible-playbook -i hosts.ini site.yml --limit prod",
  "ansible all -m shell -a uptime",
  "mvn deploy",
  "mvn clean deploy -DskipTests",
  "./mvnw -B deploy:deploy-file -Durl=https://repo.example",
  "mvn release:perform",
  "gradle publish",
  "./gradlew :lib:publishAllPublicationsToShopRepository",
  "sbt +publishSigned",
  "lein deploy clojars",
  "dotnet nuget push cart.nupkg",
  "mix hex.publish",
  "pod trunk push Cart.podspec",
  "dart pub publish",
  "npm deprecate cart@1 old",
  "npm dist-tag add cart@2 latest",
  "npm owner add ana cart",
  "npx nx release",
  "npx gh-pages -d dist",
  "npx semantic-release",
  "hf upload me/model .",
  "terraform import aws_instance.web i-1",
  "terraform state rm aws_instance.web",
  "terraform workspace delete prod",
  "kamal deploy",
  "eb terminate shop",
  "sam deploy --guided",
  "bundle exec cap production deploy",
  "fastlane release",
  "python manage.py flush --noinput",
  "python manage.py migrate",
  "./manage.py migrate",
  "uv run python manage.py migrate",
  "docker compose exec web python manage.py migrate",
  "bin/rails db:drop",
  "bundle exec rails db:reset",
  "rake db:schema:load",
  "php artisan migrate:fresh --seed",
  "npx prisma migrate reset --force",
  "npx prisma migrate deploy",
  "alembic downgrade base",
  "flyway clean",
  "npx sequelize-cli db:drop",
  "npx typeorm schema:drop",
  "mix ecto.reset",
  "dbt run",
  "dbt build --select orders",
  "cqlsh -e 'DROP KEYSPACE shop'",
  'psql "postgres://db/shop" -c "delete from users"',
  "nerdctl push me/shop",
  "buildah push me/shop",
  "npx ng deploy",
  "meteor deploy shop.example",
  "mkdocs gh-deploy --force",
  "pixi upload cart.conda",
  "vault delete secret/shop",
  "vault kv delete secret/shop",
  "vault kv put secret/shop a=b",
  "consul kv delete shop/a",
  "vagrant destroy -f",
  "packer build image.pkr.hcl",
  "svn commit -m x",
  "svn delete https://svn.example/shop/old -m x",
  "hg push",
  "xcrun altool --upload-app -f Shop.ipa",
  "xcrun notarytool submit Shop.zip",
  "gpg --keyserver keys.example --send-keys ABCD",
  "bundle exec rake release",
  "clojure -T:build deploy",
  "bazel run //shop:push",
  "v'aul't kv delete secret/shop",
  "bq query 'drop table shop.orders'",
];

/** A program that is on no list, with a word that says it can act somewhere else. */
const UNKNOWN_ASKS = [
  "shopctl delete user 5",
  "shopctl users delete 5",
  "shopctl db:drop",
  "acme deploy",
  "acme deploy --message 'fix status'",
  "acme delete status",
  "acme delete_queue mails",
  "acme deploy 2>&1 | tail",
  "acme release v2",
  "acme send-mail",
  "acme deploy:prod",
  "cd shop && acme publish",
  "env A=1 acme purge",
  "/opt/acme/bin/acme deploy",
  "gh secret delete TOKEN",
  "railway delete",
];
const UNKNOWN_FREE = [
  "shopctl list",
  "shopctl --help delete",
  "acme deploy --dry-run",
  "acme deploy --help",
  "act -j deploy --list",
  "netlify deploy",
  "vercel deploy",
  "acme deploy status",
  "acme get release",
  "yamllint deploy",
  "bats deploy",
  "notify-send 'release done'",
  "gh release list",
  "gh secret list",
  "./deploy",
  "scripts/release.sh",
  "bin/acme deploy",
  "git remote remove origin",
  "git push --dry-run",
  "brew services stop delete",
  "kind delete cluster",
  "surge list",
  "pixi remove numpy",
  "cargo build --release",
  "npm run release",
  "make release",
  "mkdir release",
  "cp a.txt release",
  "grep -rn delete src",
  "echo send it",
  "docker compose rm web",
  "kubectl config delete-context old",
  "conda env remove -n old",
  "cmake --build release",
];

/** The same programs in everyday work: they look, build, or work on this computer. */
const MUST_NOT_ASK: Readonly<Record<string, string>> = {
  wrangler:
    "dev, tail, whoami, d1 list, deploy --dry-run, pages dev, d1 execute shop --local --file a.sql",
  helm: "list, status shop, template ./chart, lint ./chart, repo update, upgrade shop ./chart --dry-run",
  pulumi: "preview, stack ls, config, logs",
  cdk: "synth, diff, ls",
  serverless: "offline, print, logs -f cart",
  changeset: ", add, status, version",
  uv: "sync, build, run pytest, pip list",
  poetry: "install, build, run pytest, publish --dry-run",
  yarn: "install, build, deploy-docs, workspace web build, npm info cart",
  firebase: "emulators:start, projects:list, login:list",
  fly: "status, logs, apps list, machine list, version",
  heroku: "logs --tail, ps, config, local, apps:info",
  vercel: ", dev, ls, env pull, env ls production, build --prod, logs, inspect shop.vercel.app",
  netlify: "dev, status, build, deploy, deploy --dir=dist",
  railway: "status, logs, run npm test, variables",
  supabase: "start, stop, status, db diff, db pull, db reset",
  npm: "publish --dry-run, --silent run publish, run publish, view publish, help publish, install vercel --prod, pack, version patch, install, ci, view shop versions, run deploy-check, test",
  pnpm: "publish --dry-run, pack, -r build, install",
  cargo: "publish --dry-run, build, test, package",
  gem: "build cart.gemspec, list",
  twine: "check dist/*",
  docker:
    "build -t shop ., build --pull -t shop ., build -o dist ., compose up -d, compose down, compose down --remove-orphans, compose exec db psql -l, exec -it -e X=1 db psql -c 'select 1', compose logs db, run --rm -it node npm --version, ps, images, pull node, run --rm shop, buildx build ., image prune, volume ls, context use default, context ls, --context prod ps, --context prod compose logs web, --context default compose up -d, --context desktop-linux compose up -d, -H tcp://localhost:2375 compose up -d, run --rm node sh -c 'npm test'",
  terraform:
    "init, plan, plan -destroy, validate, fmt, show, output, state list, state show aws_instance.web, workspace list, workspace select dev, providers",
  rclone:
    "ls store:, lsd store:, copy store:old ./old, sync store:shop . --progress, size store:, check . store:shop, version, config show, sync . store:shop --dry-run, copy a b",
  aws: "s3 ls, s3 ls s3://shop, s3 cp s3://shop/a.txt ., s3 sync s3://shop ./shop, ec2 describe-instances, sts get-caller-identity, configure list, logs tail /cart, logs start-query --log-group-name x, lambda list-functions, s3api get-object --bucket b --key k out, ecr get-login-password",
  gcloud:
    "compute instances list, projects list, config set project shop, auth login, logging read severity=ERROR, run services describe cart, version, compute instances delete --help, storage cp gs://shop/a.txt ., storage ls gs://shop",
  gsutil: "ls gs://shop, cp gs://shop/a.txt ., cat gs://shop/a.txt",
  az: "account show, account set -s shop, group list, login, vm list, webapp log tail -n shop",
  doctl: "compute droplet list, auth init, account get",
  stripe:
    "listen --forward-to localhost:3000, logs tail, login, trigger payment_intent.succeeded, customers list, get /v1/charges",
  twilio: "login, profiles:list, phone-numbers:list, profiles:create, api:core:messages:list",
  "ansible-playbook": "--syntax-check site.yml, site.yml --check, --list-hosts site.yml, --version",
  ansible: "all -m ping, --version, all --list-hosts",
  mvn: "test, clean package, -B verify, install, spring-boot:run, -v, dependency:tree, -Dtest=DeployTest test",
  gradle:
    "test, build, publishToMavenLocal, tasks, :lib:assemble, bootRun, assembleRelease, publish --dry-run",
  sbt: "test, publishLocal, compile, ~run",
  dotnet: "build, test, run, publish, publish -c Release, nuget locals all --clear",
  "manage.py":
    "test, runserver, makemigrations, showmigrations, shell, migrate --plan, check --deploy, collectstatic --noinput",
  rails: "test, server, db:migrate, db:create, db:test:prepare, db:seed, console, routes",
  artisan: "test, serve, migrate, migrate:status, route:list",
  prisma: "generate, migrate dev, migrate status, studio, db pull, db push, validate",
  alembic: "upgrade head, current, history, revision -m x",
  dbt: "test, compile, debug, deps, ls, docs generate, parse",
  mail: "",
  mutt: "",
  vault: "status, read secret/shop, kv get secret/shop, kv list secret, policy list, login",
  consul: "kv get shop/a, members, catalog services",
  vagrant: "up, status, ssh, halt",
  packer: "validate image.pkr.hcl, fmt ., init .",
  svn: "status, diff, update, log, add a.txt, delete a.txt",
  hg: "status, pull, commit -m x, log",
  gpg: "--list-keys, --verify a.sig, --recv-keys ABCD",
  xcrun: "simctl list, notarytool log ID, altool --list-apps",
  ng: "test, build, serve",
  mkdocs: "build, serve",
  bazel: "test //..., build //shop:push_test, run //shop:server",
  nx: "test web, build web, run-many -t test, graph, release --dry-run",
  fastlane: "test, scan, lanes",
  cap: "production doctor, -T",
  kubectl:
    "get pods, describe pod cart, logs cart, apply -f k8s.yaml --dry-run=client, config view, delete --help",
  gh: "api graphql -f query=x, repo create me/shop --private, gist list, pr view 5, pr checks 5, pr create --fill, pr list, pr diff 5, run list, run watch, release view v1, release list, repo view, repo clone me/shop, issue create --title x, workflow list, api repos/me/shop",
  psql: '-c "select 1", -h localhost -c "select dropped from t", -l, -f report.sql, -h localhost -c "delete from orders where id = 1", -h prod.example.com -c "select 1", postgres://first.last@localhost/shop -c "delete from orders"',
  "redis-cli": "get cart, keys *, ping",
};

describe("the closed list of commands that act far away", () => {
  it.each(Object.entries(MUST_NOT_ASK))("%s: everyday work does not ask", (program, all) => {
    const lines = all.split(", ").map((words) => `${program} ${words}`.trim());
    expect(lines.filter((line) => farAct(line) !== undefined)).toEqual([]);
    expect(
      lines.filter((line) => farAct(`cd shop && ${line} 2>&1 | tail -20`) !== undefined),
    ).toEqual([]);
  });

  it.each(ASKS)("asks about %s", (line, why) => {
    expect(mayActFar(line)).toBe(true);
    expect(farAct(line)).toBe(why);
  });

  it.each(FREE)("lets %s run as before", (line) => {
    expect(farAct(line)).toBeUndefined();
  });

  it.each(ALSO_ASK)("asks about %s", (line) => {
    expect(mayActFar(line)).toBe(true);
    // The gate reads with core's guard, which also follows variables.
    if (!line.includes("$")) expect(farAct(line)).toContain("this ");
  });

  it.each(UNKNOWN_ASKS)("asks about %s, whose program nobody knows", (line) => {
    expect(mayActFar(line)).toBe(true);
    expect(farAct(line)).toMatch(/^Omega does not know what this does \([\w-]+ [\w:-]+\)$/u);
  });

  it.each(UNKNOWN_FREE)(
    "lets %s run: the program is known, a file of the project, or only looks",
    (line) => {
      expect(farAct(line)).toBeUndefined();
    },
  );

  it("reads a long line in no time", () => {
    for (const part of ["a ", "delete ", "rclone x:", `'"`, "--a=b ", "x:y:", "store:a --b c "]) {
      const started = performance.now();
      farAct(`rclone sync . ${part.repeat(20_000)}`, {
        commands: [`rclone sync . ${part.repeat(20_000)}`],
        unread: true,
      });
      expect(performance.now() - started, part).toBeLessThan(1_500);
    }
  });

  it("looks at the same words once, also when many programs stand in a line", () => {
    const started = performance.now();
    expect(farAct(`npx ${"-a npm ".repeat(40)}`)).toBeUndefined();
    expect(farAct(`npx ${"-a npm ".repeat(5_000)}`)).toBe(
      "Omega cannot read everything this line will run",
    );
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it("asks about kill and pkill on macOS and Windows, but not for what the line started itself", () => {
    for (const platform of ["win32", "linux", "darwin"] as const) {
      const spy = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      try {
        for (const line of [
          "kill 4242",
          "kill -9 4242",
          "kill -s TERM 4242",
          "kill -9 -1",
          "kill -1",
          "kill -- -4242",
          "kill -TERM -- -4242",
          "kill -TERM -5",
          "kill $(lsof -ti:3000)",
          "lsof -ti:3000 | xargs kill",
          "PID=4242; kill $PID",
          "npm start & kill $! 4242",
          "kill '<unknown>'",
          "pkill -f node",
          "npm test; killall node",
        ])
          expect(farAct(line), `${platform} ${line}`).toBe(
            platform !== "linux"
              ? `this ends other programs (${/(?:pkill|killall|kill)/u.exec(line)![0]})`
              : undefined,
          );
        for (const line of [
          "echo kill 4242",
          "kill -l",
          "kill -0 $PID",
          "trap 'kill 0' EXIT; npm start",
          "npm start & npm run api & kill $(jobs -p)",
          'npm start & PIDS=$!; npm run api & PIDS="$PIDS $!"; kill $PIDS',
          "npm start & sleep 2; curl -s localhost:3000; kill $!",
          "npm start & sleep 2; kill -9 %1",
          "npm start & PID=$!; sleep 2; kill -s TERM $PID",
          "trap 'kill $PID' EXIT; npm start & PID=$!; sleep 1",
        ])
          expect(farAct(line), `${platform} ${line}`).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
    }
  });

  it("asks when a line that names one of them was not read to its end", () => {
    expect(farAct("npm publish", { commands: [], unread: true })).toBe(
      "Omega cannot read everything this line will run",
    );
    expect(farAct("npm test", { commands: [], unread: true })).toBeUndefined();
  });
});

describe("the gate of a chat", () => {
  let root = "";
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-far-acts-")));
    vi.stubEnv("OMEGA_HOME", path.join(root, "omega"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const call = (tool: "terminal_exec" | "shell", line: string): ToolApprovalRequest => {
    const [command, ...args] = line.split(" ");
    return asBuiltInCall({
      id: `approval-${line}`,
      toolName: tool as ToolApprovalRequest["toolName"],
      callId: `call-${line}`,
      arguments: tool === "shell" ? { command: line } : { command: command!, args },
      reason: "test approval",
    });
  };
  /** A trusted folder with a fence, where low-risk commands run unasked. */
  const gate = (io: Partial<ChatCommandIo>, prefixes: readonly string[] = [], trusted = true) =>
    makeChatApproveTool(
      {
        stdout: { write: () => true },
        sessionToolApprovals: new SessionToolApprovals(),
        ...io,
      } as ChatCommandIo,
      true,
      new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" })),
      false,
      () => prefixes,
      undefined,
      true,
      undefined,
      () => loadApprovalRules(root).rules,
      () => trusted,
    );

  it.each(["terminal_exec", "shell"] as const)(
    "asks each time through %s, in a trusted folder with a fence, and offers nothing but once",
    async (tool) => {
      const cards: ChatConfirmRequest[] = [];
      const approve = gate({
        confirm: async (request) => {
          cards.push(request);
          request.onApprovalScope?.("session");
          return true;
        },
      });
      for (const line of ["npm publish", "npm publish", "terraform destroy -auto-approve"])
        expect((await approve(call(tool, line))).approved).toBe(true);
      expect(cards).toHaveLength(3);
      for (const card of cards) {
        expect(card.factor).toBe("far_act");
        expect(card.grants).toEqual([]);
        expect(card.onApprovalScope).toBeUndefined();
        const shown = {
          id: "x",
          ...card,
          fromLocalGate: true,
          allowedDecisions: ["deny", "once"],
        } as const;
        const options = approvalOptionsForRequest(shown as never);
        expect(options[approvalOpeningIndex(options, shown as never)]).toBe("deny");
      }
      expect(cards[0]!.yes?.always).toBe("this publishes something (npm publish)");
      expect(cards[2]!.yes?.always).toBe(
        "this can delete something on another computer (terraform destroy)",
      );
    },
  );

  it.each(ALSO_ASK)("asks about this spelling at the gate itself: %s", async (line) => {
    const asked: string[] = [];
    const approve = gate({ confirm: async (card) => (asked.push(String(card.factor)), false) });
    expect((await approve(call("shell", line))).approved).toBe(false);
    expect(asked).toHaveLength(1);
  });

  it("does not run what the person said no to", async () => {
    const approve = gate({ confirm: async () => false });
    expect((await approve(call("shell", "kubectl delete namespace prod"))).approved).toBe(false);
  });

  it("takes no prefix of /approve for a yes", async () => {
    let asked = 0;
    const approve = gate({ confirm: async () => ((asked += 1), false) }, ["npm publish", "npm"]);
    expect((await approve(call("terminal_exec", "npm publish"))).approved).toBe(false);
    expect(asked).toBe(1);
  });

  it('keeps an "always" that was saved earlier, for exactly that line and in a trusted folder', async () => {
    let asked = 0;
    const confirm = async () => ((asked += 1), false);
    saveApprovalRule({ workspaceRoot: root, pattern: "npm publish", sessionId: "s" });
    expect((await gate({ confirm })(call("terminal_exec", "npm publish"))).approved).toBe(true);
    expect(asked).toBe(0);
    for (const line of ["npm publish --access public", "pnpm publish"])
      expect((await gate({ confirm })(call("terminal_exec", line))).approved, line).toBe(false);
    expect(
      (await gate({ confirm }, [], false)(call("terminal_exec", "npm publish"))).approved,
    ).toBe(false);
    expect(asked).toBe(3);
  });

  it("follows a name that the line sets itself", async () => {
    let asked = 0;
    const approve = gate({ confirm: async () => ((asked += 1), false) });
    expect((await approve(call("shell", "ACT=publish; npm $ACT"))).approved).toBe(false);
    expect(asked).toBe(1);
  });

  it("lets a line end what it started itself on macOS and Windows, and asks about the rest", async () => {
    const asked: string[] = [];
    const approve = gate({
      confirm: async (card) => (asked.push(String(card.yes?.always)), false),
    });
    // A Windows machine has no shell to offer as a Mac.
    const own = process.platform;
    const spy = vi
      .spyOn(process, "platform", "get")
      .mockReturnValue(own === "linux" ? "darwin" : own);
    try {
      for (const line of [
        "npm start & kill $!",
        "npm run dev & PID=$!; sleep 3; kill $PID",
        'npm run dev & PID=$!; sleep 3; kill -9 "$PID"',
        "npm run dev & PID=$!; sleep 3; kill ${PID}",
        "trap 'kill $PID' EXIT; npm start & PID=$!; sleep 1",
      ]) {
        await approve(call("shell", line));
        expect(
          asked.filter((why) => why.includes("ends other programs")),
          line,
        ).toEqual([]);
      }
      for (const line of ["kill -9 -1", "npm start & kill $! 4242", "kill $(lsof -ti:3000)"]) {
        asked.length = 0;
        expect((await approve(call("shell", line))).approved, line).toBe(false);
        expect(asked, line).toHaveLength(1);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("lets everything else run unasked as before, a dry run too", async () => {
    const approve = gate({
      confirm: async () => {
        throw new Error("asked");
      },
    });
    for (const line of ["npm publish --dry-run", "terraform plan", "kubectl get pods", "npm test"])
      expect((await approve(call("terminal_exec", line))).approved, line).toBe(true);
  });

  it("changes nothing where nobody can answer", async () => {
    const approve = gate({ oneShot: true });
    expect((await approve(call("shell", "npm publish"))).approved).toBe(true);
  });
});

describe("a line that ends programs", () => {
  const NAME = "this ends every program of that name on this computer, not only yours";
  const PORT = "this ends the program that uses that port, also when it is not yours";
  /** The line, whose programs it ends as the card says it, and whether it does nothing else. */
  const LINES: readonly (readonly [string, string | undefined, boolean])[] = [
    ["pkill node", NAME, true],
    ["pkill -f 'npm start'", NAME, true],
    ["killall -9 node", NAME, true],
    ["pkill -f vite || true", NAME, true],
    ["pkill node; npm run dev", NAME, false],
    ["kill $(pgrep -f server.js)", NAME, true],
    ["kill `pidof node`", NAME, true],
    ["pgrep -f server.js | xargs kill", NAME, true],
    ["pids=$(pgrep -f 'npm start|node .*src/server\\.js'); kill $pids", NAME, true],
    ["for p in $(pgrep node); do kill $p; done", NAME, true],
    ["ps aux | grep server.js | awk '{print $2}' | xargs kill", NAME, true],
    ["bash -c 'pkill node'", NAME, true],
    ["kill -9 $(lsof -ti:3000)", PORT, true],
    ["lsof -ti:3000 | xargs kill -9", PORT, true],
    ["fuser -k 3000/tcp", PORT, true],
    ["npx kill-port 3000", PORT, false],
    ["kill -1", "this ends all programs of yours on this computer", true],
    ["kill -9 -1", "this ends all programs of yours on this computer", true],
    ["ps ax | grep vite | awk '{print $1}' | sort -u | xargs kill", NAME, true],
    // Something of these lines is work of its own.
    ["sed -i 's/1/2/' in.txt; pkill node", NAME, false],
    ["sort -o in.txt in.txt; pkill node", NAME, false],
    ["awk 'BEGIN{system(\"rm in.txt\")}'; pkill node", NAME, false],
    ["uniq in.txt out.txt; pkill node", NAME, false],
    ["kill 4242", undefined, true],
    ["kill $(cat server.pid)", undefined, true],
    // Its own, a question, or no such line at all.
    ["kill $!", undefined, false],
    ["kill %1", undefined, false],
    ["npm start & sleep 2; kill $!", undefined, false],
    ["pkill -0 node", undefined, false],
    ["kill -0 4242", undefined, false],
    ["killall -l", undefined, false],
    ["pgrep -fl node", undefined, false],
    ["lsof -i :3000", undefined, false],
    ["fuser 3000/tcp", undefined, false],
    ["npm test", undefined, false],
    ["echo pkill node", undefined, false],
  ];
  it.each(LINES)("%s", (line, whom, isAll) => {
    expect(whomItEnds(line)).toBe(whom);
    expect(onlyEndsOthers(line)).toBe(isAll);
  });
});
