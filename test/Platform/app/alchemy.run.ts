// A stand-in for a public app's own `alchemy.run.ts`: the app only, nothing about where it runs. At a local stage it
// runs on this computer's Docker; at any other, where that stage's Platform says, answering through its proxy.
// A public repository imports the contract as a package; this one imports it from the source.
import * as Docker from "@alchemy.run/docker";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Platform from "../../../src/Platform/Contract.ts";

/** Serves its secret `GREETING` from its volume: the page shows where the secret came from and that the volume works. */
const image =
  "docker.io/library/python:3.13-alpine@sha256:b47659d21a60135f52f162f9a9234784dcef99bdbaf6cd57c8486bfd0eddb29d";

export default Alchemy.Stack(
  "demo",
  { providers: Docker.providers(), state: Platform.state },
  Effect.gen(function* () {
    const web = yield* Platform.app("web", {
      name: "demo",
      image,
      port: 8080,
      secrets: ["GREETING"],
      volumes: { site: "/srv" },
      command: [
        "sh",
        "-c",
        'printf "%s\\n" "$GREETING" > /srv/index.html && exec python -m http.server 8080 -d /srv',
      ],
    });
    // A container without a route, as a database would be.
    const store = yield* Platform.service("store", {
      name: "demo-store",
      image,
      volumes: { data: "/data" },
      command: ["sleep", "infinity"],
    });
    return {
      url: web.url,
      container: web.container.name,
      volumes: web.volumes,
      store: store.container.name,
    };
  }),
);
