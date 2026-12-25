import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Str from "effect/String";
import type * as Dev from "../fixtures/DevGuests.ts";
import { inGuest } from "../fixtures/DevGuests.ts";

/** What a container may do on `guest`, on one line. Docker gives the ports in no fixed order, so they are sorted. */
export const confinementOf = (guest: Dev.Guest) => (container: string) =>
  inGuest(
    guest,
    `docker inspect --format 'privileged={{.HostConfig.Privileged}} readonly={{.HostConfig.ReadonlyRootfs}} drop={{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}} socket={{range .Mounts}}{{if eq .Destination "/var/run/docker.sock"}}{{if .RW}}writable{{else}}read-only{{end}}{{end}}{{end}} ports={{range $port, $_ := .HostConfig.PortBindings}}{{$port}} {{end}}' ${container}`,
  ).pipe(
    Effect.map((line) => {
      const [rest, ports = ""] = Str.split(line, " ports=");
      const sorted = Arr.sort(Str.split(Str.trim(ports), " "), Order.String);
      return `${rest} ports=${Arr.join(sorted, " ")}`;
    }),
  );
