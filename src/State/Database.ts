import { adopt } from "alchemy/AdoptPolicy";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import { RemovalPolicy } from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Data from "../Backups/Data.ts";
import type * as Restic from "../Backups/Restic.ts";
import * as Host from "../providers/Host/index.ts";

/** Alpine's package: a new major version moves the data, so it is a change made here, not one the guest makes. */
const packageName = "postgresql18";
/** The database, and its only role besides the server's own: the guest's root, by its user (`peer`). */
export const database = "alchemy";
/** Writes a dump of it into `"$DUMP"`, as a backup job runs it. Its secrets are sealed, as the deploys wrote them. */
export const dump = `pg_dump --format=custom ${database} > "$DUMP/${database}.pgdump"`;
/** The socket on the guest: the only way in. */
export const socket = "/run/postgresql/.s.PGSQL.5432";

export interface StateDatabaseProps {
  /** An Alpine guest, as SSH names it. */
  readonly host: string;
  /** Its data's backup: the restic client on the guest, which backs up a dump, or why it needs none. */
  readonly backup: Restic.Client | Data.Exempt;
}

/**
 * PostgreSQL on a guest for Alchemy's state (docs/decisions.md, "State"). It listens on no port: only root on the guest
 * may connect, over the socket, which a deploy forwards through its SSH login (`connection`). A package, not a
 * container: the guest updates it, so the deploy that holds its state here has no reason to replace it.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const StateDatabase = (id: string, props: StateDatabaseProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { host, backup } = props;
      const server = yield* Host.Package("server", { host, name: packageName });
      const settings = yield* Host.File("settings", {
        host: server.host,
        path: "/etc/conf.d/postgresql",
        content: `# Managed by infra-as-effect (src/State/Database.ts): no TCP port, only the socket.
pg_opts="-c listen_addresses="
# Stopping ends clients at once instead of waiting for them, and then writes everything to the disk: on a busy one that
# takes longer than the package's 10 seconds, after which a restart failed and left it stopping.
stop_smart_timeout=0
stop_fast_timeout=300
start_timeout=300
`,
      });
      const data = yield* Data.directory("data", {
        host,
        path: "/var/lib/postgresql",
        // Alpine's postgres user.
        uid: 70,
        gid: 70,
        mode: "0750",
        backup: "kind" in backup ? backup : Data.backedUp({ client: backup, dump }),
      });
      // Its first start makes the cluster, where local logins are by the guest's user (`peer`).
      const service = yield* Host.Service("service", {
        host: Output.map(Output.all(settings.host, data.host), ([settled]) => settled),
        name: "postgresql",
        restartOn: [settings.revision],
      });
      const policy = yield* Data.dataPolicy;
      const made = yield* Host.Command("database", {
        host: service.host,
        run: `set -e
cd /
su postgres -c 'psql -v ON_ERROR_STOP=1' <<'SQL'
do $$ begin
  if not exists (select from pg_roles where rolname = 'root') then create role root login; end if;
end $$;
SQL
su postgres -c 'createdb --owner root ${database}'`,
        check: `[ "$(psql -d ${database} -tAc 'select 1' 2>/dev/null)" = 1 ]`,
        undo: `cd / && su postgres -c 'dropdb --force ${database}'`,
        // Its undo loses the state: refused as removing the data is.
      }).pipe(Effect.provideService(RemovalPolicy, policy));
      return { host: made.host, backup: data.backup };
      // What a rebuilt guest or a lost state left is taken over.
    }).pipe(adopt(true)),
  );
