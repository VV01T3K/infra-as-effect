import { adopt } from "alchemy/AdoptPolicy";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import type * as Restic from "../Backups/Restic.ts";
import { CiLogin, Forgejo, ForgejoRunner } from "../Git/index.ts";
import * as ForgejoProvider from "../providers/Forgejo/index.ts";
import * as OpenBao from "../providers/OpenBao/index.ts";
import type { PinnedImage, Target } from "../Target.ts";
import { type AccessOutput, serviceCertificate } from "./Access.ts";
import { ciLogin } from "./Deploy.ts";

export interface LabForgejoProps {
  /** Its machine's restic client: Forgejo runs on the same machine. */
  readonly backups: Restic.Client;
  /** Its machine's address: runners and OpenBao reach it there, on port 3000, without DNS or the proxy. */
  readonly address: string;
  /** The name people and jobs reach it by, through the proxy; also in its certificate. */
  readonly name: string;
  /** What `Access` returned, once deployed. */
  readonly access: AccessOutput;
  /** The site administrator the deploys log in as (`ForgejoProps.admin`). */
  readonly admin: { readonly username: string; readonly email: string };
  /** The repository whose `main` deploys the lab. */
  readonly repository: {
    readonly owner: string;
    readonly name: string;
    readonly description: string;
  };
  readonly runners: {
    /** Every repository's jobs that ask for one of `labels`. */
    readonly checks: {
      readonly target: Target;
      readonly labels: ReadonlyArray<string>;
      /** Jobs at once. */
      readonly capacity: number;
    };
    /** Only the lab's repository's jobs, one at a time: those labelled `deploy`. Its address is the deploys' alone. */
    readonly deploys: { readonly target: Target; readonly address: string };
  };
  /** What jobs run in, on either runner. */
  readonly jobImage: PinnedImage;
  /** What deploy jobs ask their token for: OpenBao's address. */
  readonly audience: string;
}

/**
 * Git and CI: Forgejo with its lab repository, a runner for checks and one for deploys, and the deploys' login to
 * OpenBao, which takes only a job of the repository's `main` on the deploy runner.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const LabForgejo = (id: string, props: LabForgejoProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { access, address, name, runners, jobImage } = props;
      const tls = yield* serviceCertificate("certificate", {
        issuer: access.certificates,
        names: [name],
        addresses: [address],
      });
      const forgejo = yield* Forgejo("forgejo", {
        target: props.backups.target,
        url: `https://${name}/`,
        direct: `https://${address}:3000/`,
        tls: { ...tls, ca: access.certificates.ca },
        secrets: { mount: access.kv, path: "services/forgejo" },
        admin: props.admin,
        backup: props.backups,
        // Kept when they are there: OpenBao's backup brings its secrets back before this stack.
      }).pipe(adopt(true));
      const { connection } = forgejo;
      // Once Forgejo's own backup is restored, the repository is there before the stack made it.
      const repository = yield* ForgejoProvider.Repository("repository", {
        forgejo: connection,
        ...props.repository,
      }).pipe(adopt(true));

      const at = { connection, url: forgejo.direct, ca: forgejo.ca };
      yield* ForgejoRunner("check-runner", {
        target: runners.checks.target,
        forgejo: at,
        scope: { kind: "instance" },
        name: "check",
        labels: Record.fromEntries(
          Arr.map(runners.checks.labels, (label) => [label, jobImage] as const),
        ),
        capacity: runners.checks.capacity,
      });
      yield* ForgejoRunner("deploy-runner", {
        target: runners.deploys.target,
        forgejo: at,
        scope: { kind: "repository", owner: repository.owner, repository: repository.name },
        name: "deploy",
        labels: { deploy: jobImage },
      });

      const policy = yield* OpenBao.Policy("ci-deploy-policy", {
        name: ciLogin.role,
        policy: OpenBao.deployPolicy,
      });
      yield* CiLogin("ci-login", {
        forgejo,
        audience: props.audience,
        mount: ciLogin.mount,
        roles: {
          [ciLogin.role]: {
            repository: {
              fullName: Output.interpolate`${repository.owner}/${repository.name}`,
              id: repository.id,
            },
            ref: "refs/heads/main",
            events: ["push", "workflow_dispatch"],
            sourceAddresses: [`${runners.deploys.address}/32`],
            policies: [policy.name],
            // Longer than any deploy: a login can't be renewed.
            ttl: 60 * 60,
          },
        },
      });
      return {
        url: forgejo.url,
        issuer: forgejo.issuer,
        repository: repository.id,
        job: forgejo.data.backup,
      };
    }),
  );
