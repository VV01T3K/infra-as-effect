// What the Host resources fail with, besides the transport's SshConnectionError and RemoteCommandError: one tag
// per failure that happens in practice (Alchemy's "Typed Error Doctrine").
import * as Schema from "effect/Schema";

/** The host lacks what a resource needs: a package manager or init system this provider does not drive. */
export class UnsupportedHost extends Schema.TaggedError<
  UnsupportedHost,
  { readonly brand: unique symbol }
>()("UnsupportedHost", {
  host: Schema.String,
  message: Schema.String,
}) {}

/** A prop has a value the resource cannot apply. Raised while planning, before anything changes. */
export class InvalidHostProps extends Schema.TaggedError<
  InvalidHostProps,
  { readonly brand: unique symbol }
>()("InvalidHostProps", {
  resourceType: Schema.String,
  prop: Schema.String,
  message: Schema.String,
}) {}

/** A command printed something this provider cannot read. */
export class UnexpectedOutput extends Schema.TaggedError<
  UnexpectedOutput,
  { readonly brand: unique symbol }
>()("UnexpectedOutput", {
  host: Schema.String,
  command: Schema.String,
  output: Schema.String,
}) {
  override get message(): string {
    return `on ${this.host}, could not read the output of \`${this.command}\`: ${this.output}`;
  }
}

export class ParentDirectoryMissing extends Schema.TaggedError<
  ParentDirectoryMissing,
  { readonly brand: unique symbol }
>()("ParentDirectoryMissing", {
  host: Schema.String,
  path: Schema.String,
}) {
  override get message(): string {
    return `on ${this.host}, the directory holding ${this.path} does not exist`;
  }
}

/** The path is a directory, a symbolic link or another non-regular file. */
export class NotARegularFile extends Schema.TaggedError<
  NotARegularFile,
  { readonly brand: unique symbol }
>()("NotARegularFile", {
  host: Schema.String,
  path: Schema.String,
}) {
  override get message(): string {
    return `on ${this.host}, ${this.path} exists and is not a regular file`;
  }
}

export class UnknownOwner extends Schema.TaggedError<
  UnknownOwner,
  { readonly brand: unique symbol }
>()("UnknownOwner", {
  host: Schema.String,
  path: Schema.String,
  owner: Schema.String,
  group: Schema.String,
}) {
  override get message(): string {
    return `on ${this.host}, ${this.owner}:${this.group} (owner of ${this.path}) is not a known user and group`;
  }
}

export class PackageNotFound extends Schema.TaggedError<
  PackageNotFound,
  { readonly brand: unique symbol }
>()("PackageNotFound", {
  host: Schema.String,
  packageName: Schema.String,
}) {
  override get message(): string {
    return `on ${this.host}, no repository has a package named ${this.packageName}`;
  }
}

export class ServiceNotFound extends Schema.TaggedError<
  ServiceNotFound,
  { readonly brand: unique symbol }
>()("ServiceNotFound", {
  host: Schema.String,
  serviceName: Schema.String,
}) {
  override get message(): string {
    return `on ${this.host}, there is no service named ${this.serviceName}`;
  }
}

/** Starting or restarting the service failed, or it is not running afterwards. */
export class ServiceStartFailed extends Schema.TaggedError<
  ServiceStartFailed,
  { readonly brand: unique symbol }
>()("ServiceStartFailed", {
  host: Schema.String,
  serviceName: Schema.String,
  output: Schema.String,
}) {
  override get message(): string {
    return `on ${this.host}, ${this.serviceName} did not start or restart: ${this.output}`;
  }
}

/** A Command's `check` still fails after its `run`, or still passes after its `undo`. */
export class CommandCheckFailed extends Schema.TaggedError<
  CommandCheckFailed,
  { readonly brand: unique symbol }
>()("CommandCheckFailed", {
  host: Schema.String,
  check: Schema.String,
  after: Schema.Literals(["run", "undo"]),
}) {
  override get message(): string {
    return this.after === "run"
      ? `on ${this.host}, \`${this.check}\` still fails after run`
      : `on ${this.host}, \`${this.check}\` still passes after undo`;
  }
}
