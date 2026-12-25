import { adopt } from "alchemy/AdoptPolicy";
import type { Input } from "alchemy/Input";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import type * as Restic from "../Backups/Restic.ts";
import {
  CiLogin,
  type CiLoginProps,
  Forgejo,
  ForgejoRunner,
  type ForgejoRunnerProps,
} from "../Git/index.ts";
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
    /** The deploys' guest: `LabDeployRunner`'s and the standby one's. Its address is theirs alone. */
    readonly deploys: { readonly target: Target; readonly address: string };
  };
  /** What jobs run in: the checks', and the deploys'. */
  readonly jobImages: { readonly checks: PinnedImage; readonly deploys: PinnedImage };
  /** Where Forgejo reports a failed run of the repository's workflows: a Discord webhook's URL. */
  readonly alerts: Redacted.Redacted;
  /** What deploy jobs ask their token for: OpenBao's address. */
  readonly audience: string;
}

/** The deploys' login to OpenBao: only for a job of `repository`'s `main`, from the deploys' guest at `address`. */
export const deployJobs = (props: {
  readonly forgejo: CiLoginProps["forgejo"];
  readonly repository: {
    readonly id: Input<number>;
    readonly owner: Input<string>;
    readonly name: Input<string>;
  };
  readonly audience: string;
  readonly address: string;
}) =>
  Effect.gen(function* () {
    const { forgejo, repository, audience, address } = props;
    const policy = yield* OpenBao.Policy("ci-deploy-policy", {
      name: ciLogin.role,
      policy: OpenBao.deployPolicy,
    });
    return yield* CiLogin("ci-login", {
      forgejo,
      audience,
      mount: ciLogin.mount,
      roles: {
        [ciLogin.role]: {
          repository: {
            fullName: Output.interpolate`${repository.owner}/${repository.name}`,
            id: repository.id,
          },
          ref: "refs/heads/main",
          events: ["push", "workflow_dispatch", "schedule"],
          sourceAddresses: [`${address}/32`],
          policies: [policy.name],
          // Longer than any deploy: a login can't be renewed.
          ttl: 60 * 60,
        },
      },
    });
  });

/**
 * Git and CI: Forgejo with its lab repository, which reports its failed runs, a runner for checks, a standby one that
 * deploys the deploy runner (`LabDeployRunner`), and the deploys' login to OpenBao, which takes only a job of the repository's
 * `main` on the deploys' guest.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const LabForgejo = (id: string, props: LabForgejoProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { access, address, name, runners, jobImages } = props;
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
          Arr.map(runners.checks.labels, (label) => [label, jobImages.checks] as const),
        ),
        capacity: runners.checks.capacity,
      });
      yield* ForgejoRunner("standby-runner", {
        target: runners.deploys.target,
        forgejo: at,
        scope: { kind: "repository", owner: repository.owner, repository: repository.name },
        name: "standby",
        labels: { standby: jobImages.deploys },
        directory: "/opt/forgejo-runner-standby",
      });
      yield* ForgejoProvider.Webhook("failed-runs", {
        forgejo: connection,
        owner: repository.owner,
        repository: repository.name,
        url: Redacted.make(`${Redacted.value(props.alerts)}/slack`),
        events: ["action_run_failure"],
      });

      yield* deployJobs({
        forgejo,
        repository,
        audience: props.audience,
        address: runners.deploys.address,
      });
      return {
        url: forgejo.url,
        issuer: forgejo.issuer,
        repository: { id: repository.id, owner: repository.owner, name: repository.name },
        job: forgejo.data.backup,
        /** Forgejo as a runner takes it. */
        runners: at,
      };
    }),
  );

export interface LabDeployRunnerProps {
  /** The deploys' guest. */
  readonly target: Target;
  /** As `ForgejoRunner` takes it. */
  readonly forgejo: ForgejoRunnerProps["forgejo"];
  /** The repository whose `main` deploys the lab. */
  readonly repository: { readonly owner: Input<string>; readonly name: Input<string> };
  readonly jobImage: PinnedImage;
}

/**
 * The runner deploys run on: only the lab's repository's jobs labelled `deploy`, one at a time. Apart from `LabForgejo`,
 * as a deploy that replaces the runner it runs on would stop itself: a job on `LabForgejo`'s standby runner deploys this
 * one (docs/decisions.md).
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const LabDeployRunner = (id: string, props: LabDeployRunnerProps) =>
  ForgejoRunner(id, {
    target: props.target,
    forgejo: props.forgejo,
    scope: {
      kind: "repository",
      owner: props.repository.owner,
      repository: props.repository.name,
    },
    name: "deploy",
    labels: { deploy: props.jobImage },
  });
