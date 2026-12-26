/**
 * A closed list of commands that publish something, change another computer or delete data outside the project, where nothing
 * here can take it back. A chat asks a person before each of them, every time, also where a fence holds commands: a fence
 * keeps the files of this computer, not what is sent. The scripts that a line starts are read in far-scripts.ts.
 */
import { commandsWrittenIn, type CommandsForRules } from "@omega/core";
import { ownField, regExpExec, regExpReplace, regExpTest } from "../own-fields.js";

/** The factor of a card that is there because of this list alone. */
export const FAR_ACT_FACTOR = "far_act";

type Act = "publishes" | "deletes" | "changes" | "wipes" | "ends" | "sends" | "data";

interface FarCommand {
  readonly program: string;
  /** The words behind the program, options left out; `a|b` for either and `*` for any one. Empty: the program or `needs` decides. */
  readonly words: string;
  readonly act: Act;
  /** One of the plain words behind the program matches: the act stands behind groups, `gcloud compute instances delete`. */
  readonly verb?: RegExp;
  /** One of the words matches. */
  readonly names?: RegExp;
  /** The last place that the line names matches: what is copied goes there. */
  readonly into?: RegExp;
  /** Its name is an ordinary word too: it counts only in a line that could be read to its end. */
  readonly common?: true;
  /** The arguments have to match as well. */
  readonly needs?: RegExp;
  /** Or the rest of the line, which a pipe or a here-document can bring to the program. */
  readonly alsoInLine?: true;
  /** The first word is one of these: the command does something else. */
  readonly not?: string;
  /** `--dry-run` makes it harmless. */
  readonly dryRun?: true;
  /** Where a fence keeps a command from the processes of other programs, as on Linux, nobody is asked. */
  readonly notWhereApart?: true;
  /** What the card says behind the program, when no word of the line does. */
  readonly shown?: string;
}

const PUSH =
  /(?:^| )(?:--push(?:=true)?(?= |$)|(?:-o|--output)[= ]?\S*(?:push=true|type=registry))/u;
const TO_PRODUCTION = /(?:^| )(?:--prod(?:=true)?|--target[= ]production)(?: |$)/u;
const PUBLIC = /(?:^| )(?:--public|--visibility[= ]public)(?: |$)/u;
const VOLUMES = /(?:^| )(?:-v|--volumes)(?: |$)/u;
const PUT_OR_DELETE = /(?:^| )(?:-X|--method)[= ]?(?:DELETE|PUT)(?: |$)/iu;
const SQL = /(?:^|[\s;"'`(])(?:drop|truncate)\s/iu;
/** Rows are changed or deleted in a database whose host has a full name or an address. */
const SQL_ELSEWHERE =
  /^(?=[\s\S]*(?:(?:^|[\s"';&])(?:-h ?|--host[= ]|host=|PGHOST=|MYSQL_HOST=)|:\/\/(?:[^\s"'/]*@)?(?![^\s"'/]*@))["']?(?!localhost|127\.|0\.0\.0\.0|host\.docker\.)[\w-]+(?:\.[\w-]+)+)(?=[\s\S]*(?:^|[\s;"'`(])(?:delete\s+from|update\s+\S+\s+set)\s)/iu;
/** Another Docker than the one of this computer: its option stands before the command, its variable anywhere in the line. */
const DOCKER_ELSEWHERE =
  /^(?:-\S+ (?:[^-\s]\S* )?)*?(?:(?:--context[= ]|-c )["']?(?!default\b|desktop-|colima|orbstack|rancher-)[\w-]|(?:-H ?|--host[= ])["']?(?:ssh|tcp|https?):\/\/(?!localhost|127\.))(?!.*\bcompose (?:ps|logs|config|images|ls|top|events|port|version)\b)|(?:^|[\s;&])DOCKER_(?:HOST=["']?(?:ssh|tcp|https?):\/\/(?!localhost|127\.)|CONTEXT=["']?(?!default\b|desktop-|colima|orbstack|rancher-)[\w-])/u;
/** `store:folder` of rclone. One letter in front of a slash is a drive of Windows. */
const STORE = /^["']?(?![a-z]:[\\/])[\w.+@:,=-]*[\w)]:(?!\/\/)/iu;
const BUCKET = /^["']?(?:s3|gs|az|b2|oss|cos|r2):\/\//iu;
/** What the programs of the clouds call it when something there is changed. */
const CLOUD_ACT =
  /^(?:delete|create|destroy|terminate|remove|rm|update|deploy|undeploy|submit|import|restore|reset|stop|start|restart|reboot|rebuild|purge|publish|promote|rollback|patch|put|set|add|enable|disable|upload|launch|resize|scale|invoke|execute|cancel|revoke|rotate|up|poweroff|shutdown|attach|detach|assign|unassign|transfer)(?:-(?!query\b)[\w-]+)?$/u;
const AWS_ACT =
  /^(?:(?:delete|create|terminate|put|update|modify|remove|deregister|register|publish|send|deploy|stop|start|reboot|run|attach|detach|associate|disassociate|authorize|revoke|execute|cancel|purge|restore|reset|enable|disable|tag|untag|import|upload|copy|allocate|release|rotate|reject|accept|set|add|change|assign|unassign|promote|failover|batch-write|batch-delete|transact-write|admin)-(?!query\b)[\w-]+|invoke|publish|deploy|scan-delete)$/u;
const ONLY_LOOKS_ANSIBLE =
  "(?:-C|--check|--syntax-check|--list-(?:hosts|tasks|tags)|--version|-h|--help)(?: |$)";
const PLAYS = new RegExp(`^(?!.*(?:^| )${ONLY_LOOKS_ANSIBLE})\\S`, "u");
const ANSIBLE_MODULE = new RegExp(
  `^(?!.*(?:^| )${ONLY_LOOKS_ANSIBLE})(?!.*(?:-m|--module-name)[= ]?(?:ping|setup|debug)(?: |$)).*(?:^| )(?:-m|-a|--args|--module-name)`,
  "u",
);
const ALL_ROWS_ELSEWHERE =
  /^(?=[\s\S]*(?:(?:^|[\s"';&])(?:-h ?|--host[= ]|host=|PGHOST=|MYSQL_HOST=)|:\/\/(?:[^\s"'/]*@)?(?![^\s"'/]*@))["']?(?!localhost|127\.|0\.0\.0\.0|host\.docker\.)[\w-])(?=[\s\S]*(?:^|[\s;"'`(])delete\s+from\s+[\w."]+\s*(?:[;'"]|$))/iu;
const TO_SOMEBODY = /@|(?:^| )(?:-t|-s|--subject|--to)(?:[= ]|$)/u;
const DOCKER_READS =
  "ps|images|logs|inspect|info|version|stats|top|port|diff|events|search|history|context";

const LIST: readonly FarCommand[] = [
  // Packages. npm takes the first letters of a command as well.
  { program: "npm|pnpm|bun|yarn", words: "publish", act: "publishes", dryRun: true },
  { program: "npm", words: "publis|publi|publ|pub", act: "publishes", dryRun: true },
  { program: "yarn", words: "npm publish", act: "publishes", dryRun: true },
  { program: "yarn", words: "workspace * publish", act: "publishes", dryRun: true },
  { program: "yarn", words: "workspace|workspaces * npm publish", act: "publishes", dryRun: true },
  {
    program: "npm|pnpm",
    words: "unpublish|unpublis|unpubli|unpubl|unpub",
    act: "deletes",
    dryRun: true,
  },
  { program: "cargo|uv|poetry|pdm|hatch|deno", words: "publish", act: "publishes", dryRun: true },
  { program: "pnpm", words: "recursive|multi publish", act: "publishes", dryRun: true },
  { program: "lerna|changeset", words: "publish", act: "publishes" },
  { program: "npm|pnpm|yarn", words: "deprecate", act: "changes" },
  { program: "npm|pnpm", words: "dist-tag|dist-tags add|rm|set", act: "changes" },
  { program: "npm|pnpm", words: "owner|access add|rm|set|grant|revoke", act: "changes" },
  { program: "cargo|gem", words: "yank", act: "deletes" },
  {
    program: "mvn|mvnw|mvnd",
    words: "",
    verb: /^(?:deploy|site-deploy|(?:\S*:)?(?:deploy|deploy-file|deploy-staged|release|perform|publish-scm)|release:\S+)$/u,
    act: "publishes",
  },
  {
    program: "gradle|gradlew",
    words: "",
    verb: /^(?::?[\w.-]+:)*(?:publish(?!\w*ToMavenLocal)\w*|uploadArchives|bintrayUpload|artifactoryPublish|closeAndRelease\w*|release|deploy\w*|jib|dockerPush\w*|appengineDeploy\w*)$/u,
    act: "publishes",
    dryRun: true,
  },
  {
    program: "sbt",
    words: "",
    verb: /^["']?\+?(?:[\w-]+\/)*(?:publish|publishSigned|release|ci-release|sonatype\w*Release)["']?$/u,
    act: "publishes",
  },
  { program: "lein", common: true, words: "deploy", act: "publishes" },
  { program: "mix", common: true, words: "hex.publish", act: "publishes", dryRun: true },
  { program: "dotnet", words: "nuget push", act: "publishes" },
  { program: "dotnet", words: "nuget delete", act: "deletes" },
  { program: "nuget", words: "push", act: "publishes" },
  { program: "nuget", words: "delete", act: "deletes" },
  { program: "flutter|dart", words: "pub publish", act: "publishes", dryRun: true },
  { program: "pod", common: true, words: "trunk push", act: "publishes" },
  { program: "pod", common: true, words: "trunk delete|deprecate", act: "deletes" },
  {
    program: "cabal|stack|conan|luarocks|anaconda",
    common: true,
    words: "upload",
    act: "publishes",
  },
  { program: "helm", words: "push", act: "publishes" },
  { program: "vsce|ovsx|jsr", words: "publish", act: "publishes", dryRun: true },
  { program: "snapcraft", words: "upload|release|push", act: "publishes" },
  { program: "nx", common: true, words: "release", act: "publishes", dryRun: true },
  { program: "goreleaser", words: "release", needs: /^(?!.*--snapshot)/u, act: "publishes" },
  {
    program: "semantic-release|release-it|np",
    common: true,
    words: "",
    act: "publishes",
    dryRun: true,
  },
  { program: "nerdctl|buildah|crane|oras", words: "push|copy|cp", act: "publishes" },
  { program: "skopeo", words: "copy|sync", act: "publishes" },
  { program: "ng|meteor", common: true, words: "deploy", act: "publishes" },
  { program: "mkdocs", words: "gh-deploy", act: "publishes" },
  { program: "pixi", words: "upload|publish", act: "publishes" },
  { program: "choco", words: "push", act: "publishes" },
  { program: "opam|rebar3|hex", words: "publish", act: "publishes" },
  { program: "rebar3", words: "hex publish", act: "publishes" },
  { program: "rake", common: true, words: "release", act: "publishes" },
  { program: "swift", common: true, words: "package-registry publish", act: "publishes" },
  { program: "xcrun", words: "altool", needs: /--(?:upload|notarize)/u, act: "publishes" },
  { program: "xcrun", words: "notarytool submit", act: "publishes" },
  { program: "gpg|gpg2", words: "", needs: /(?:^| )--send-keys?(?: |$)/u, act: "publishes" },
  {
    program: "ant|clojure|clj",
    common: true,
    words: "",
    verb: /^(?::\w+)?(?:deploy|publish|release|upload)(?:-[\w-]+)?$/u,
    act: "publishes",
  },
  {
    program: "bazel|bazelisk|buck2",
    words: "run",
    names: /^(?:@\w*)?\/\/\S*[:/._-](?:push|deploy|publish|release)\w*$/u,
    act: "publishes",
  },
  // Version control whose commits or pushes go to a server. git push is rated by the line itself.
  { program: "svn", words: "commit|ci|import|lock|unlock", act: "changes" },
  {
    program: "svn",
    words: "delete|del|rm|copy|cp|move|mv|mkdir",
    names: /^[\w+]+:\/\//u,
    act: "changes",
  },
  { program: "hg|fossil", words: "push|sync", act: "publishes" },
  { program: "jj", words: "git push", act: "publishes" },
  {
    program: "gh-pages|surge",
    common: true,
    words: "",
    not: "list|login|logout|whoami|token|help",
    act: "publishes",
  },
  {
    program: "huggingface-cli|hf",
    common: true,
    words: "upload|upload-large-folder",
    act: "publishes",
  },
  { program: "huggingface-cli|hf", common: true, words: "repo|repos delete", act: "deletes" },
  { program: "gem", words: "push", act: "publishes" },
  { program: "twine", words: "upload", act: "publishes" },
  // Images and volumes
  { program: "docker|podman|docker-compose", words: "push", act: "publishes" },
  { program: "docker|podman", words: "image|compose|manifest push", act: "publishes" },
  { program: "docker|podman|docker-compose", words: "build", needs: PUSH, act: "publishes" },
  { program: "docker|podman", words: "buildx|compose build|bake", needs: PUSH, act: "publishes" },
  { program: "docker|podman", words: "system|volume prune", act: "wipes" },
  { program: "docker|podman", words: "volume rm|remove", act: "wipes" },
  { program: "docker|podman", words: "compose down", needs: VOLUMES, act: "wipes" },
  { program: "docker-compose", words: "down", needs: VOLUMES, act: "wipes" },
  {
    program: "docker",
    words: "context use",
    needs: / use (?!default\b|desktop-|colima|orbstack|rancher-)[\w-]/u,
    act: "changes",
  },
  {
    program: "docker|podman|docker-compose",
    words: "",
    needs: DOCKER_ELSEWHERE,
    alsoInLine: true,
    not: DOCKER_READS,
    act: "changes",
    shown: "on another host",
  },
  // Databases
  {
    program:
      "psql|mysql|mariadb|pgcli|mycli|usql|sqlcmd|cqlsh|clickhouse-client|clickhouse|cockroach|snowsql|snow|bq|trino|presto|beeline",
    words: "",
    needs: SQL,
    alsoInLine: true,
    act: "wipes",
  },
  {
    program: "psql|mysql|mariadb",
    words: "",
    needs: SQL_ELSEWHERE,
    alsoInLine: true,
    act: "changes",
    shown: "on another host",
  },
  { program: "dropdb|dropuser", words: "", act: "wipes" },
  { program: "crontab", words: "", needs: /(?:^| )-r(?: |$)/u, act: "wipes" },
  { program: "mysqladmin", words: "drop", act: "wipes" },
  {
    program: "mongosh|mongo",
    words: "",
    needs: /\.drop(?:Database)?\s*\(/u,
    alsoInLine: true,
    act: "wipes",
  },
  {
    program: "redis-cli|valkey-cli",
    words: "",
    needs: /(?:^|[\s"'])flush(?:all|db)(?![\w-])/iu,
    alsoInLine: true,
    act: "wipes",
  },
  // Every row of a table in a database that is not here. A name without a dot is often a container of the project, so only this asks.
  {
    program: "psql|mysql|mariadb",
    words: "",
    needs: ALL_ROWS_ELSEWHERE,
    alsoInLine: true,
    act: "wipes",
  },
  // The database that the project's own settings name, which can be any.
  {
    program: "manage.py|django-admin",
    words: "flush|migrate|reset_db",
    needs: /^(?!.*(?:^| )--(?:plan|check|help)(?: |$))/u,
    act: "data",
  },
  {
    program: "rails|rake",
    common: true,
    words: "",
    verb: /^db:(?:drop|reset|purge|truncate_all|rollback|(?:schema|structure):load|migrate:(?:reset|down|redo)|seed:replant)(?::\S+)?$/u,
    act: "data",
  },
  {
    program: "artisan",
    words: "migrate:fresh|migrate:reset|migrate:refresh|migrate:rollback|db:wipe",
    act: "data",
  },
  { program: "prisma", words: "migrate reset|deploy", act: "data" },
  {
    program: "prisma",
    words: "db push",
    needs: /(?:^| )--(?:force-reset|accept-data-loss)(?: |$)/u,
    act: "data",
  },
  { program: "alembic", words: "downgrade", act: "data" },
  { program: "flyway", words: "clean|migrate|undo|repair", act: "data" },
  {
    program: "liquibase",
    words: "",
    verb: /^(?:drop-?all|update\S*|rollback\S*)$/iu,
    act: "data",
  },
  {
    program: "sequelize|sequelize-cli|typeorm|knex",
    words: "",
    verb: /^(?:db:drop|db:migrate:undo(?::all)?|schema:drop|migration:revert|migrate:(?:rollback|down))$/u,
    act: "data",
  },
  { program: "mix", common: true, words: "ecto.drop|ecto.reset|ecto.rollback", act: "data" },
  { program: "dbt", words: "run|build|seed|snapshot|retry|clone|run-operation", act: "data" },
  { program: "kill|pkill|killall", words: "", notWhereApart: true, act: "ends" },
  // Cloud stores and backups. To fetch something from there asks nobody.
  {
    program: "rclone",
    words: "sync|copy|copyto",
    into: STORE,
    act: "changes",
    dryRun: true,
  },
  {
    program: "rclone",
    words: "move|moveto|bisync|delete|deletefile|purge|rmdir|rmdirs|cleanup|dedupe|rcat|copyurl",
    names: STORE,
    act: "deletes",
    dryRun: true,
  },
  { program: "s3cmd|s4cmd", words: "del|rm|rb|put|sync|mv|expire|setacl", act: "changes" },
  { program: "gsutil", words: "rm|rb|mv|setmeta|defacl|acl|iam", act: "changes" },
  { program: "gsutil", words: "cp|rsync", into: BUCKET, act: "changes" },
  { program: "azcopy", words: "remove|rm", act: "deletes" },
  { program: "restic", words: "forget|prune", act: "deletes", dryRun: true },
  { program: "borg", words: "delete|prune", act: "deletes", dryRun: true },
  // Secrets, settings and machines of others
  {
    program: "vault",
    words: "delete|write|patch|kv",
    names: /^(?:delete|write|patch|put|destroy|metadata|undelete|rollback)$/u,
    act: "changes",
  },
  {
    program: "vault",
    words: "secrets|auth|policy|token|lease|operator",
    names: /^(?:enable|disable|move|tune|write|delete|revoke|create|seal|step-down)$/u,
    act: "changes",
  },
  { program: "consul", words: "kv", names: /^(?:put|delete|import)$/u, act: "changes" },
  { program: "vagrant", words: "destroy", act: "deletes" },
  { program: "packer", words: "build", act: "changes" },
  // Clouds
  { program: "aws", words: "s3 rm|rb|mv", act: "changes" },
  { program: "aws", words: "s3 cp|sync", into: BUCKET, act: "changes" },
  {
    program: "aws",
    words: "",
    verb: AWS_ACT,
    not: "s3|configure|sso|sts|help|login|logout",
    act: "changes",
  },
  { program: "gcloud", words: "storage rm|mv", act: "changes" },
  { program: "gcloud", words: "storage cp|rsync", into: BUCKET, act: "changes" },
  {
    program: "gcloud|az|doctl|hcloud|oci|ibmcloud|linode-cli|scw|aliyun|exo|civo|eksctl",
    words: "",
    verb: CLOUD_ACT,
    not: "auth|config|configure|init|login|logout|version|help|info|account|completion|context|components|feedback|alias|bicep|extension",
    act: "changes",
  },
  // Money and messages
  {
    program: "stripe",
    words: "",
    verb: /^(?:create|update|delete|cancel|capture|confirm|pay|void_invoice|finalize_invoice|send_invoice|refund|expire|reject|approve|reverse|post)$/u,
    not: "login|logout|listen|logs|status|version|help|open|trigger|samples|config|fixtures|completion|get|community",
    act: "changes",
  },
  {
    program: "twilio",
    words: "",
    verb: /^(?!(?:profiles|plugins):)(?:[\w.-]+:)*(?:create|update|remove|delete|buy|deploy|promote|activate|send)(?::[\w-]+)*$/u,
    act: "sends",
  },
  {
    program: "sendmail|msmtp|ssmtp|swaks|sendemail|mutt|neomutt|mail|mailx|s-nail",
    common: true,
    words: "",
    needs: TO_SOMEBODY,
    act: "sends",
  },
  // GitHub. git push is rated by the line itself.
  { program: "gh", words: "repo delete|archive", act: "deletes" },
  { program: "gh", words: "repo create|edit", needs: PUBLIC, act: "publishes" },
  { program: "gh", words: "pr merge|close", act: "changes" },
  { program: "gh", words: "workflow run", act: "changes" },
  { program: "gh", words: "release delete|delete-asset", act: "deletes" },
  { program: "gh", words: "release create|upload|edit", act: "publishes" },
  { program: "gh", words: "gist create", act: "publishes" },
  { program: "gh", words: "api", needs: PUT_OR_DELETE, act: "changes" },
  // Infrastructure
  { program: "terraform|tofu|terragrunt", words: "destroy", act: "deletes" },
  { program: "terraform|tofu|terragrunt", words: "apply", act: "changes" },
  {
    program: "terraform|tofu|terragrunt",
    words: "import|taint|untaint|force-unlock",
    act: "changes",
  },
  {
    program: "terraform|tofu|terragrunt",
    words: "state rm|mv|push|replace-provider",
    act: "changes",
  },
  { program: "terraform|tofu|terragrunt", words: "workspace delete", act: "deletes" },
  { program: "ansible-playbook|ansible-pull", words: "", needs: PLAYS, act: "changes" },
  { program: "ansible", words: "", needs: ANSIBLE_MODULE, act: "changes" },
  { program: "terragrunt", words: "run-all apply|destroy", act: "changes" },
  { program: "pulumi", words: "destroy", act: "deletes" },
  { program: "pulumi", words: "up|update", act: "changes" },
  { program: "kubectl", words: "delete", act: "deletes", dryRun: true },
  { program: "kubectl", words: "apply", act: "changes", dryRun: true },
  { program: "cdk", words: "destroy", act: "deletes" },
  { program: "cdk", words: "deploy", act: "changes" },
  { program: "serverless|sls", words: "remove", act: "deletes" },
  { program: "serverless|sls", words: "deploy", act: "changes" },
  { program: "helm", words: "uninstall|delete", act: "deletes", dryRun: true },
  { program: "helm", words: "install|upgrade|rollback", act: "changes", dryRun: true },
  // Hosting
  { program: "fly|flyctl", words: "deploy", act: "changes" },
  { program: "fly|flyctl", words: "destroy", act: "deletes" },
  {
    program: "fly|flyctl",
    words: "apps|app|machine|machines|volume|volumes|postgres|redis destroy|delete",
    act: "deletes",
  },
  {
    program: "vercel|vc",
    words: "",
    needs: TO_PRODUCTION,
    not: "build|dev|pull|env|ls|list|inspect|logs|link",
    act: "changes",
    shown: "to production",
  },
  { program: "kamal", words: "deploy|redeploy|rollback|setup|remove", act: "changes" },
  {
    program: "eb",
    common: true,
    words: "deploy|create|terminate|swap|restore|upgrade",
    act: "changes",
  },
  { program: "sam", common: true, words: "deploy|sync|delete", act: "changes" },
  { program: "copilot", common: true, words: "deploy", act: "changes" },
  { program: "amplify", common: true, words: "push|publish|delete", act: "changes" },
  { program: "cf|oc", common: true, words: "push|delete|apply", act: "changes" },
  { program: "eas", common: true, words: "submit|update", act: "publishes" },
  { program: "expo", common: true, words: "publish", act: "publishes" },
  {
    program: "cap|dep|fastlane",
    common: true,
    words: "",
    verb: /^(?:[\w.-]+:)*(?:deploy|rollback|release|beta|deliver|supply|pilot|upload_\w+)$/u,
    act: "changes",
  },
  { program: "vercel|vc", words: "remove|rm", act: "deletes" },
  { program: "vercel|vc", words: "promote|rollback", act: "changes" },
  {
    program: "netlify|ntl",
    words: "deploy",
    needs: /(?:^| )(?:--prod(?:=true)?|-p)(?: |$)/u,
    act: "changes",
  },
  { program: "wrangler", words: "deploy|publish", act: "changes", dryRun: true },
  { program: "wrangler", words: "pages|versions deploy", act: "changes" },
  { program: "wrangler", words: "delete", act: "deletes", dryRun: true },
  { program: "wrangler", words: "d1 delete", act: "deletes" },
  { program: "railway", words: "up|redeploy", act: "changes" },
  { program: "railway", words: "down", act: "deletes" },
  { program: "firebase", words: "deploy", act: "changes", dryRun: true },
  { program: "firebase", words: "firestore:delete|functions:delete", act: "deletes" },
  { program: "supabase", words: "db push", act: "changes", dryRun: true },
  { program: "supabase", words: "functions deploy", act: "changes" },
  {
    program: "supabase",
    words: "db reset",
    needs: /(?:^| )(?:--linked|--db-url)(?:[= ]|$)/u,
    act: "deletes",
  },
  {
    program: "heroku",
    words: "destroy|apps:destroy|addons:destroy|pg:reset|domains:remove",
    act: "deletes",
  },
  { program: "heroku", words: "apps|addons destroy", act: "deletes" },
  { program: "heroku", words: "pg:psql", needs: SQL, alsoInLine: true, act: "deletes" },
  {
    program: "heroku",
    words: "container:release|pipelines:promote|releases:rollback|rollback",
    act: "changes",
  },
];

/** What a person reads behind "Always asks: ". A cluster can also run on this computer, so it says "can". */
const WORDS: Readonly<Record<Act, string>> = {
  publishes: "this publishes something",
  deletes: "this can delete something on another computer",
  changes: "this can change things on another computer",
  wipes: "this deletes data outside this project",
  ends: "this ends other programs",
  sends: "this sends something to other people",
  data: "this can change or delete what is in a database",
};

const PROGRAM_NAMES = LIST.map(({ program }) => program).join("|");
/** Programs that start the command behind them: package runners, containers, and tools that bring secrets or variables. */
const STARTERS =
  "npx|bunx|pnpx|uvx|pipx|pipenv|npm|pnpm|yarn|bun|corepack|volta|poetry|uv|pdm|hatch|bundle|mise|docker|podman|docker-compose|kubectl|heroku|cross-env|dotenv|dotenvx|env-cmd|direnv|op|doppler|aws-vault|infisical|php|ruby|watch|entr|parallel";

/** One of `names` as a word: with a `-` in front it is a part of another one, unless that `-` is a word itself. */
const wordOf = (names: readonly string[]): RegExp =>
  new RegExp(`(?<!\\w|(?<![<>]&\\s*)-)(?:${names.join("|")})(?![\\w-])`, "iu");
const PROGRAMS = wordOf(PROGRAM_NAMES.split("|"));
const LAST_WORDS = wordOf([
  ..."production|PUT".split("|"),
  ...LIST.flatMap(({ words }) => words.split(" ").at(-1)!.split("|")).filter((word) => word !== ""),
]);
/** Whether one of `names` stands in a text as a word of its own. Most are looked up among its words, the ones with a dot or colon in the text. */
function finds(names: readonly string[]): (text: TextWords) => boolean {
  const lower = names.map((name) => name.toLowerCase());
  const plain = lower.filter((name) => regExpTest(/^[\w-]+$/u, name));
  const odd = names.filter((name) => !regExpTest(/^[\w-]+$/u, name));
  const pattern = odd.length === 0 ? undefined : wordOf(odd);
  return ({ words, texts }) =>
    plain.some((name) => words.has(name)) ||
    (pattern !== undefined && texts.some((text) => regExpTest(pattern, text)));
}
interface TextWords {
  readonly texts: readonly string[];
  readonly words: ReadonlySet<string>;
}
const ROWS = LIST.map((row) => ({
  row,
  program: finds(row.program.split("|")),
  last: row.words === "" ? undefined : finds(row.words.split(" ").at(-1)!.split("|")),
}));
/** Whether `line` names the program of a row and what the row looks for: most lines do not and are not read a second time. */
const namesBoth = (line: string, isUnread = false): boolean => {
  const written = [line, withoutQuotes(line)];
  if (!written.some((text) => regExpTest(PROGRAMS, text))) return false;
  // The `-` of a redirect is no part of the name behind it.
  const texts = written.map((text) => regExpReplace(text, /[<>]&\s*-/gu, " "));
  const words = new Set(texts.flatMap((text) => text.toLowerCase().split(/[^\w-]+/u)));
  let apart: readonly string[] | undefined;
  let pieces: readonly string[] | undefined;
  return ROWS.some(({ row, program, last }) => {
    if ((isUnread && row.common === true) || !program({ words, texts })) return false;
    if (last !== undefined) return last({ words, texts });
    if (row.verb !== undefined) {
      apart ??= [...new Set(texts.flatMap((text) => text.split(/[\s'"`;|&()<>{}]+/u)))];
      return apart.some((word) => regExpTest(row.verb!, word));
    }
    // The line is read whenever the program stands in it: what it needs is asked of each command. A line that cannot be read is
    // looked at in its pieces.
    if (row.needs === undefined || !isUnread) return true;
    pieces ??= texts
      .flatMap((text) => text.split(/[;&|\n(){}<>"'`]+/u))
      .map((piece) => piece.trim());
    return pieces.some(
      (piece) =>
        program({ words: new Set(piece.toLowerCase().split(/[^\w-]+/u)), texts: [piece] }) &&
        regExpTest(row.needs!, piece),
    );
  });
};
/** `pub''lish` and `np\m` are the words that the shell makes of them. */
export const withoutQuotes = (line: string): string => regExpReplace(line, /['"\\]/gu, "");

export const UNREAD = "Omega cannot read everything this line will run";
/** The same words as {@link TELLS}, anywhere in a line. */
const MAY_TELL =
  /delete|destroy|purge|wipe|erase|drop|remove|terminate|publish|deploy|release|send|refund|pay/iu;

/** Whether `line` can hold a command of the list at all. A variable can hold the program or the word. */
export const mayActFar = (line: string): boolean =>
  regExpTest(MAY_TELL, withoutQuotes(line)) ||
  namesBoth(line) ||
  (regExpTest(/docker|podman/iu, line) &&
    regExpTest(/--context|--host|-[Hc]|DOCKER_(?:HOST|CONTEXT)=/u, line)) ||
  (regExpTest(/[$`]/u, line) &&
    (regExpTest(PROGRAMS, withoutQuotes(line)) || regExpTest(LAST_WORDS, withoutQuotes(line))));

/**
 * Programs whose words are known: what they do to other computers stands in {@link LIST}, everything else is ordinary work here.
 * Any other program is asked about when one of its first words is one of {@link TELLS}.
 */
const KNOWN: ReadonlySet<string> = new Set(
  (
    "[ test true false echo printf cd chdir pwd pushd popd dirs export unset set shopt setopt read readarray " +
    "mapfile local declare typeset readonly alias unalias source . eval exec trap wait sleep exit return " +
    "break continue shift let type which where whereis command builtin hash ulimit umask time times history " +
    "jobs fg bg kill pkill killall disown ls dir cat bat head tail less more cp copy mv move rm del erase ren " +
    "rd md mkdir rmdir touch ln chmod chown chgrp stat file du df find fd grep egrep fgrep rg ag ack sed awk " +
    "gawk cut sort uniq tr wc tee xargs parallel diff cmp comm patch split csplit join paste fold fmt nl od " +
    "xxd hexdump strings basename dirname realpath readlink mktemp seq yes date cal uname hostname whoami id " +
    "groups who w uptime ps top htop pgrep lsof fuser free vmstat iostat env printenv nproc arch tar gzip " +
    "gunzip zcat zip unzip bzip2 bunzip2 xz unxz zstd 7z ar base64 md5 md5sum sha1sum sha256sum sha512sum " +
    "shasum cksum openssl jq yq xmllint xsltproc tree watch timeout gtimeout nohup nice ionice stdbuf script " +
    "tput clear reset stty bc dc expr factor numfmt column iconv dos2unix unix2dos locate man info apropos " +
    "pbcopy pbpaste xclip wl-copy open xdg-open start say sudo doas su install rename mmv trash rimraf cpio " +
    "rev tac shuf truncate sync sh bash zsh dash ksh fish cmd powershell pwsh findstr tasklist taskkill " +
    "icacls attrib robocopy xcopy git svn hg jj fossil gpg ssh-keygen ssh ssh-add scp sftp rsync curl wget " +
    "http https nc ncat telnet ping dig nslookup host traceroute ip ifconfig netstat ss node nodemon deno bun " +
    "bunx npm npx pnpm pnpx yarn corepack volta nvm fnm fvm pixi n tsx ts-node tsc run-s run-p npm-run-all " +
    "npm-run-all2 concurrently wireit wait-on kill-port cross-env dotenv dotenvx env-cmd direnv op doppler " +
    "aws-vault infisical mise asdf python python2 python3 py pip pip3 pipx pipenv poetry uv uvx pdm hatch " +
    "conda mamba micromamba virtualenv pyenv jupyter ipython ruby gem bundle bundler irb rbenv rvm rake rails " +
    "perl cpan cpanm php composer lua luac luarocks R Rscript julia octave tclsh java javac jar jshell kotlin " +
    "kotlinc scala scalac sbt groovy gradle gradlew mvn mvnw mvnd ant lein clojure clj sdk go gofmt goimports " +
    "rustc rustup cargo rustfmt zig gcc g++ cc c++ clang clang++ clang-format clang-tidy ld nm objdump cmake " +
    "ctest cpack ninja meson bazel bazelisk buck buck2 make gmake just task go-task autoconf automake " +
    "configure pkg-config swift swiftc xcodebuild xcrun xcode-select simctl adb emulator pod dotnet msbuild " +
    "nuget mix elixir erl iex rebar3 ghc cabal stack ocaml dune opam nim crystal dart flutter meteor cordova " +
    "gdb lldb valgrind strace ltrace perf eslint prettier vitest jest mocha ava tap c8 nyc playwright cypress " +
    "vite webpack rollup esbuild parcel next nuxt astro svelte-kit remix gatsby ng nx turbo lerna changeset " +
    "biome stylelint storybook ruff black flake8 mypy pyright pylint isort pytest tox nox coverage " +
    "sphinx-build mkdocs rubocop rspec phpunit phpstan golangci-lint shellcheck shfmt hadolint markdownlint " +
    "vale pre-commit husky lint-staged commitlint psql mysql mariadb sqlite3 redis-cli valkey-cli mongosh " +
    "mongo createdb dropdb mysqladmin pg_dump pg_restore pg_ctl initdb docker docker-compose podman kubectl " +
    "helm minikube kind k3d k9s colima lima limactl multipass terraform tofu terragrunt ffmpeg ffprobe sox " +
    "convert magick identify pandoc latex pdflatex xelatex lualatex latexmk gnuplot dot inkscape gs exiftool " +
    "qpdf pdftotext tesseract brew apt apt-get aptitude nala zypper opkg pkcon dpkg dnf dnf4 dnf5 yum rpm " +
    "pacman apk snap flatpak port nix nix-env nix-shell choco winget scoop defaults systemctl service " +
    "journalctl launchctl crontab at mount umount diskutil hdiutil zoxide tldr tlmgr wine vim vi nvim nano " +
    "yamllint bats kubeconform kubeval conftest checkov trivy tflint tfsec actionlint semgrep codespell " +
    "cloc tokei scc notify-send terminal-notifier emacs code tmux screen aws gcloud az doctl hcloud oci stripe twilio rclone gsutil ansible " +
    "ansible-playbook ansible-galaxy sendmail mail mailx mutt"
  ).split(" "),
);
/** `delete`, `apps:destroy` and `delete-user`: words that say of a program nobody knows that it can act somewhere else. */
const TELLS =
  /^(?:[\w-]+:)*(?:delete|destroy|purge|wipe|erase|drop|remove|terminate|publish|unpublish|deploy|undeploy|release|send|refund|pay|payout)(?:[-:_][\w:-]+)?$/iu;
/** Options that say that the line only looks. */
const LOOKS = /^(?:--help|-help|-h|--version|--dry-run|--list|--check|--plan)$/u;
/** Words that say so where they stand first (`acme get release`) or behind the telling word (`gh release list`, `acme deploy status`). */
const LOOKS_FIRST =
  /^(?:help|list|ls|view|show|get|describe|status|info|search|check|logs|diff|find|explain)$/u;
const LOOKS_BEHIND =
  /^(?:help|list|ls|view|show|status|info|logs|diff|describe|download|history)$/u;
/** Of these the word behind is what they act on: `acme delete status`. */
const ACTS_ON =
  /(?:^|:)(?:delete|destroy|purge|wipe|erase|drop|remove|terminate|send)(?:[-:_]|$)/iu;

/** Their `deploy` makes a page to look at; to production it stands in the list. */
const PREVIEWS: ReadonlySet<string> = new Set(["vercel", "vc", "netlify", "ntl"]);

/** The same for a program that is on no list. `bin/acme` is a file of this project, `/opt/acme` is not. */
function actOfUnknown(all: readonly string[]): string | undefined {
  const start = all.findIndex((word) => word !== "" && !regExpTest(ASSIGNMENT, word));
  const written = all[start] ?? "";
  const program = programOf(written);
  if (!regExpTest(/^(?:[a-z][\w.-]*|(?:[/~]|[a-z]:[\\/])\S*)$/iu, written) || KNOWN.has(program))
    return undefined;
  const words = all.slice(start + 1);
  if (words.some((word) => regExpTest(LOOKS, word))) return undefined;
  if (PREVIEWS.has(program) && words.find((word) => !word.startsWith("-")) === "deploy")
    return undefined;
  const plain = words.filter((word) => !word.startsWith("-"));
  if (regExpTest(LOOKS_FIRST, plain[0] ?? "")) return undefined;
  const at = plain.slice(0, 3).findIndex((word) => regExpTest(TELLS, word));
  if (at < 0) return undefined;
  const tells = plain[at]!;
  if (regExpTest(LOOKS_BEHIND, plain[at + 1] ?? "") && !regExpTest(ACTS_ON, tells))
    return undefined;
  return `Omega does not know what this does (${program} ${tells})`;
}

/**
 * Why a command of `line` is asked about each time, or undefined. `read` holds the commands that the line starts. `isApart`:
 * a fence keeps the line from the programs that it did not start.
 */
export function farAct(
  line: string,
  read: CommandsForRules = commandsWrittenIn(line),
  isApart: boolean = process.platform === "linux",
): string | undefined {
  for (const command of read.commands) {
    const words = command.split(/\s+/u);
    const found = actOf(words, line, isApart) ?? actOfUnknown(words);
    if (found !== undefined) return found;
  }
  return read.unread && namesBoth(line, true) ? UNREAD : undefined;
}

/**
 * The same for the text of a script, judged like a line that somebody types: `npm run reset` is `dropdb shop` when package.json
 * says so. Two things ask only when they are typed. A script that starts containers may throw their data away again and drop a
 * database for tests, which `npm test` does every day; and what it ends are programs of this computer.
 */
export function farActOfScript(text: string): string | undefined {
  const read = commandsWrittenIn(text);
  const rows = (read.unread ? text.split("\n") : []).map((row) => ({
    row,
    read: commandsWrittenIn(row),
  }));
  const all = [
    ...read.commands,
    ...(rows.length > 1 ? rows.flatMap((one) => one.read.commands) : []),
  ];
  for (const command of all) {
    // The line itself is asked about where git is read.
    if (
      regExpTest(/^git (?:-\S+ (?:[^-\s]\S* )?)*push(?: |$)/u, command) &&
      !regExpTest(/ (?:--dry-run|-n)(?: |$)/u, command)
    )
      return `${WORDS.publishes} (git push)`;
    const words = command.split(/\s+/u);
    const found = actOf(words, text) ?? actOfUnknown(words);
    if (found === undefined || found.startsWith(WORDS.ends)) continue;
    if (found.startsWith(WORDS.wipes) && clearsUpAfterItself(command, all, text)) continue;
    return found;
  }
  return rows.some((one) => one.read.unread && namesBoth(one.row, true)) ? UNREAD : undefined;
}

/** `docker compose -f a.yml` of `docker compose -f a.yml up`: the containers it is about, when one of `verbs` stands behind it. */
function composes(command: string, verbs: string): string | undefined {
  const words = command.split(/\s+/u, 40);
  const at = words.findIndex((word) => isOneOf("compose|docker-compose", programOf(word)));
  const verb = at < 0 ? -1 : words.findIndex((word, index) => index > at && isOneOf(verbs, word));
  return verb < 0 ? undefined : words.slice(0, verb).join(" ");
}
/** The data that a script of the project set up itself: the same containers that it started, or a database for tests here. */
/** `dropdb --if-exists shop_test`, on this computer. */
const DROPS_TEST_DATA =
  /^(?=.*\b(?:dropdb|drop database|mysqladmin)\b)(?=.*(?:[\s"'`_-])tests?(?:[\s"'`;_-]|$))(?!.*(?:^| )(?:-h|--host)|.*:\/\/)/iu;
const NAMES_A_HOST =
  /\b(?:PG(?:HOST|HOSTADDR|SERVICE|SERVICEFILE)|MYSQL_HOST|DOCKER_(?:HOST|CONTEXT))\b/u;
function clearsUpAfterItself(command: string, all: readonly string[], text: string): boolean {
  if (regExpTest(NAMES_A_HOST, text)) return false;
  if (regExpTest(DROPS_TEST_DATA, command)) return true;
  const down = composes(command, "down");
  if (down === undefined || regExpTest(/ (?:--context|-c|-H|--host)(?:[= ]|$)/u, `${down} `))
    return false;
  return all.some((one) => composes(one, "up|run|start|create") === down);
}

const ASSIGNMENT = /^[A-Za-z_]\w*=/u;

const NAMES: ReadonlySet<string> = new Set(PROGRAM_NAMES.split("|"));
/** So many places of one command are looked at where a program can stand; behind that Omega has not read the line to its end. */
const MOST_STARTS = 60;

/** `seen`: how many words stood behind each start that was looked at. The same words twice double the work with each program. */
function actOf(
  all: readonly string[],
  line: string,
  isApart: boolean = process.platform === "linux",
  seen: Set<number> = new Set(),
): string | undefined {
  const start = all.findIndex((word) => word !== "" && !regExpTest(ASSIGNMENT, word));
  if (start < 0) return undefined;
  const program = programOf(all[start]!);
  const args = all.slice(start + 1);
  for (const row of LIST) {
    if (!isOneOf(row.program, program)) continue;
    if (row.notWhereApart === true && (isApart || !endsOthers(program, args, line))) continue;
    const words = row.words === "" ? [] : row.words.split(" ");
    const end = endOf(words, args, program);
    if (end < 0) continue;
    if (
      row.needs !== undefined &&
      !regExpTest(row.needs, args.join(" ")) &&
      !(row.alsoInLine === true && regExpTest(row.needs, line))
    )
      continue;
    if (row.not !== undefined && isOneOf(row.not, firstWord(args))) continue;
    if (row.names !== undefined && !args.some((arg) => regExpTest(row.names!, arg))) continue;
    if (row.into !== undefined && !regExpTest(row.into, goesTo(args, row.into))) continue;
    if (row.verb !== undefined) {
      const at = args.findIndex((arg) => regExpTest(row.verb!, arg));
      if (at < 0 || args.slice(0, at).some((arg) => isOneOf("list|ls|describe|show|get", arg)))
        continue;
      if (args.some((arg) => regExpTest(/^(?:--help|-help|-h|help)$/u, arg))) return undefined;
      if (ownField(row, "dryRun") === true && isDryRun(args, line)) return undefined;
      return `${WORDS[row.act]} (${program} ${args[at]!})`;
    }
    // `-h` is the host of a database.
    if (
      regExpTest(words.length === 0 ? /^--help$/u : /^(?:--help|-help|-h|help)$/u, args[end] ?? "")
    )
      return undefined;
    if (ownField(row, "dryRun") === true && isDryRun(args, line)) return undefined;
    if (words.length === 0)
      return `${WORDS[row.act]} (${program}${row.shown === undefined ? "" : ` ${row.shown}`})`;
    const before = words.length > 1 ? ` ${args.find((arg) => isOneOf(words[0]!, arg)) ?? ""}` : "";
    return `${WORDS[row.act]} (${program}${before} ${args[end - 1]!})`;
  }
  return startedBy(program, args, line, isApart, seen);
}

/** A word whose value nobody knows, in the list of what a line starts: the line as it is written says what stood there. */
const UNKNOWN = "<unknown>";

/** Whether the command can end a process that the line did not start itself. */
function endsOthers(program: string, args: readonly string[], line: string): boolean {
  if (program !== "kill")
    return args.some((arg) => !arg.startsWith("-")) || regExpTest(/\bxargs\b/u, line);
  const targets = targetsOf(args);
  if (targets === undefined) return false;
  if (targets.length === 0) return regExpTest(/\bxargs\b/u, line);
  if (targets.includes(UNKNOWN)) {
    if (line.includes(UNKNOWN)) return true;
    const written = commandsWrittenIn(line)
      .commands.map((command) => command.split(/\s+/u))
      .filter(([first]) => programOf(first ?? "") === "kill");
    return (
      written.length === 0 || written.some((words) => endsOthers("kill", words.slice(1), line))
    );
  }
  return targets.some((target) => !isOwnProcess(target, line));
}

const FINDS_BY_PORT = /(?<![\w-])(?:lsof|fuser|ss|netstat|kill-port)(?![\w-])/u;
const FINDS_BY_NAME = /(?<![\w-])(?:pgrep|pidof|ps)(?![\w-])/u;
/** Signal 0 only asks whether the program is there. */
const ONLY_ASKS = /(?:^| )(?:-0|-s 0|--signal[= ]0)(?: |$)/u;

/** The programs that a line ends by a name, a pattern or a port, in the words of the card: it does not know whose they are. */
export function whomItEnds(
  line: string,
  { commands }: CommandsForRules = commandsWrittenIn(line),
): string | undefined {
  for (const command of commands) {
    const all = command.split(/\s+/u);
    const program = programOf(all[0] ?? "");
    const args = all.slice(1);
    if (program === "kill" || program === "pkill" || program === "killall") {
      if (!endsOthers(program, args, line) || regExpTest(ONLY_ASKS, args.join(" "))) continue;
      if (program === "kill" && targetsOf(args)?.includes("-1") === true)
        return "this ends all programs of yours on this computer";
      if (
        program !== "kill" ||
        (regExpTest(FINDS_BY_NAME, line) && !regExpTest(FINDS_BY_PORT, line))
      )
        return "this ends every program of that name on this computer, not only yours";
      if (regExpTest(FINDS_BY_PORT, line)) return ENDS_BY_PORT;
    }
    const isByPort =
      (program === "fuser" && args.some((arg) => regExpTest(/^-[a-zA-Z]*k/u, arg))) ||
      all.some((word) => programOf(word) === "kill-port");
    if (isByPort) return ENDS_BY_PORT;
  }
  return undefined;
}
const ENDS_BY_PORT = "this ends the program that uses that port, also when it is not yours";

/** Programs that find others, look, or wait: they do nothing for themselves in a line that ends programs. */
const HELPS_TO_END = new Set(
  "kill pkill killall fuser pgrep pidof ps lsof ss netstat xargs grep egrep fgrep awk cut head tail sort tr wc cat sleep echo printf true false test [ bash sh zsh".split(
    " ",
  ),
);
/** `sort -o`, and an awk program that starts others, reads or writes: they do more. */
const doesMore = (program: string, args: readonly string[]): boolean =>
  (program === "sort" && args.some((arg) => regExpTest(/^(?:-[a-zA-Z]*o|--output)/u, arg))) ||
  (program === "awk" && regExpTest(/system|getline|[|>]|(?:^| )-/u, args.join(" ")));
/** Whether a line does nothing else than end programs that it did not start. */
export function onlyEndsOthers(
  line: string,
  { commands, unread }: CommandsForRules = commandsWrittenIn(line),
): boolean {
  const all = commands.map((command) => command.split(/\s+/u));
  return (
    !unread &&
    all.every(
      ([program = "", ...args]) =>
        HELPS_TO_END.has(programOf(program)) && !doesMore(programOf(program), args),
    ) &&
    all.some(([program = "", ...args]) =>
      ["kill", "pkill", "killall"].includes(programOf(program))
        ? endsOthers(programOf(program), args, line) && !regExpTest(ONLY_ASKS, args.join(" "))
        : programOf(program) === "fuser" && args.some((arg) => regExpTest(/^-[a-zA-Z]*k/u, arg)),
    )
  );
}

/** What `kill` ends; undefined for `kill -l` and `kill -0`, which end nothing. `-1` is every program, `-4242` a whole group. */
function targetsOf(args: readonly string[]): readonly string[] | undefined {
  if (regExpTest(/^-[lL]/u, args[0] ?? "")) return undefined;
  const targets: string[] = [];
  let signal: string | undefined;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === "--") return [...targets, ...args.slice(at + 1)];
    if (signal === undefined && regExpTest(/^(?:-[sn]|--signal)$/u, arg))
      signal = args[(at += 1)] ?? "";
    else if (signal === undefined && arg !== "-1" && arg.startsWith("-")) signal = arg.slice(1);
    else targets.push(arg);
  }
  return signal === "0" ? undefined : targets;
}

/** `%1`, `$!`, `$PID` behind `PID=$!`, `$(jobs -p)`, and `0`, the group of the line itself. */
function isOwnProcess(target: string, line: string): boolean {
  if (target === "0" || regExpTest(/^%|^\$!$/u, target)) return true;
  if (target.startsWith("$("))
    return (
      !regExpTest(/\bkill\b[^;&|\n]*\$\((?!\s*jobs\b)/u, line) && regExpTest(/\$\(\s*jobs\b/u, line)
    );
  const name = regExpExec(/^\$\{?(\w+)\}?$/u, target)?.[1];
  return (
    name !== undefined &&
    regExpTest(new RegExp(`(?<!\\w)${name}\\+?=["'(]?(?:\\$\\{?${name}\\}?\\s)?\\$!`, "u"), line)
  );
}

const startsOthers = (program: string): boolean =>
  isOneOf(STARTERS, program) || regExpTest(/^python[\d.]*$/u, program);

/** The command that `program` starts: behind its options, `exec`, `run`, `workspace NAME`, a container's name or `--`. */
function startedBy(
  program: string,
  args: readonly string[],
  line: string,
  isApart: boolean,
  seen: Set<number>,
): string | undefined {
  if (!startsOthers(program)) return undefined;
  // `docker exec -it -e X=1 db psql`: options with values, and then the container's name.
  const inside = isOneOf("docker|podman|docker-compose|kubectl", program)
    ? args.findIndex((arg) => arg === "exec" || arg === "run")
    : -1;
  for (const [at, arg] of args.entries()) {
    const name = programOf(arg);
    if ((NAMES.has(name) || startsOthers(name)) && !seen.has(args.length - at)) {
      seen.add(args.length - at);
      if (seen.size > MOST_STARTS) return UNREAD;
      const found = actOf(args.slice(at), line, isApart, seen);
      if (found !== undefined) return found;
    }
    const before = args[at - 1] ?? "";
    if (isOneOf("npm|pnpm", program) && isOneOf("run|run-script", arg)) return undefined; // a script of the project
    const mayStandBefore =
      (inside >= 0 && at >= inside) ||
      arg.startsWith("-") ||
      before.startsWith("-") ||
      regExpTest(ASSIGNMENT, arg) ||
      isOneOf("exec|x|dlx|run|tool|workspace|compose", arg) ||
      isOneOf("exec|workspace", before) ||
      args.indexOf("--", at) > at;
    if (!mayStandBefore) return undefined;
  }
  return undefined;
}

/** The last word of a command that is a place and no value of an option: `--transfers 8` at the end is none. */
function goesTo(args: readonly string[], kind: RegExp): string {
  for (let at = args.length - 1; at >= 0; at -= 1) {
    const arg = args[at]!;
    const before = args[at - 1] ?? "";
    if (arg.startsWith("-")) continue;
    if (regExpTest(kind, arg) || !regExpTest(/^--[\w-]+$/u, before) || regExpTest(FLAGS, before))
      return arg;
  }
  return "";
}

/** Behind which argument the wanted words end; -1 when they are not there. A word behind an option can be its value. */
function endOf(wanted: readonly string[], args: readonly string[], program: string): number {
  if (wanted.length === 0) return 0;
  let next = 0;
  let mayBeValue = false;
  for (const [at, arg] of args.entries()) {
    if (arg.startsWith("+")) continue; // cargo +nightly
    if (arg.startsWith("-")) {
      // A letter has a value for one program and none for the next: `gh -R me/shop pr merge`, `kubectl -v 6 delete`.
      mayBeValue = !arg.includes("=") && !(arg.startsWith("--") && regExpTest(FLAGS, arg));
      continue;
    }
    if (isOneOf(wanted[next]!, arg)) next += 1;
    else if (!mayBeValue || isScriptVerb(program, arg)) return -1;
    if (next === wanted.length) return at + 1;
    mayBeValue = false;
  }
  return -1;
}

/** `npm --loglevel run publish` names a script of the project. */
const isScriptVerb = (program: string, word: string): boolean =>
  isOneOf("npm|pnpm|yarn|bun", program) && isOneOf("run|run-script|exec|test|install", word);

/** The first word that is no option and no value of one. */
function firstWord(args: readonly string[]): string {
  return (
    args.find((arg, at) => {
      const before = args[at - 1] ?? "";
      return (
        !arg.startsWith("-") &&
        !(before.startsWith("-") && !before.includes("=") && !regExpTest(FLAGS, before))
      );
    }) ?? ""
  );
}

/** Options without a value: the word behind one is no value of it. */
const FLAGS =
  /^(?:--(?:provenance|allow-dirty|no-verify|no-git-checks|force|workspaces|recursive|server-side|prune|json|all|now|yes|locked|quiet|silent|verbose|prod|prebuilt|install|atomic|wait)|-[yrq]|-ws)$/u;

/** One `--dry-run`, which nothing takes back, and which is no text in quotes and no value of another option. */
function isDryRun(args: readonly string[], line: string): boolean {
  if (regExpTest(/'[^']*dry-run[^']*'|"[^"]*dry-run[^"]*"|\\\s*--dry-run/u, line)) return false;
  const end = args.indexOf("--");
  const own = end < 0 ? args : args.slice(0, end);
  const all = own.filter((arg) => regExpTest(/^--(?:no-)?dry-run(?:=|$)/u, arg));
  if (all.length !== 1 || !regExpTest(/^--dry-run(?:=(?:true|client|server))?$/u, all[0]!))
    return false;
  const at = own.indexOf(all[0]!);
  const before = own[at - 1] ?? "";
  return (
    !regExpTest(/^(?:false|none|no|off|0)$/iu, own[at + 1] ?? "") &&
    (!before.startsWith("-") || before.includes("=") || regExpTest(FLAGS, before))
  );
}

const isOneOf = (names: string, word: string): boolean =>
  names === "*" ? word !== "" : names.split("|").includes(word);

/** `/usr/bin/npm`, `npm.cmd` and `vercel@latest` are the program `npm` and `vercel`. */
export const programOf = (word: string): string =>
  regExpReplace(
    regExpReplace(word.split(/[\\/]/u).at(-1) ?? word, /(?!^)@[\w.^~-]+$/u, ""),
    /\.(?:exe|cmd|bat|ps1)$/iu,
    "",
  ).toLowerCase();
