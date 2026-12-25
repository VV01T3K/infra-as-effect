import type { Mutant } from "../mutants.ts";

/** Guests and the machines they run on. */
export const guests: ReadonlyArray<Mutant> = [
  {
    fault: "a guest takes keys planted in its authorized_keys",
    file: "src/providers/Proxmox/LxcSsh.ts",
    find: "AuthorizedKeysFile none",
    replace: "AuthorizedKeysFile .ssh/authorized_keys",
    test: "test/Guests/DockerHost.check.test.ts",
    caughtBy:
      "an Alpine guest takes only the run's certificates once set up through the node, and runs Docker",
  },
  {
    fault: "a guest asks for a password through the keyboard",
    file: "src/providers/Proxmox/LxcSsh.ts",
    find: "KbdInteractiveAuthentication no",
    replace: "KbdInteractiveAuthentication yes",
    test: "test/Guests/DockerHost.check.test.ts",
    caughtBy:
      "an Alpine guest takes only the run's certificates once set up through the node, and runs Docker",
  },
  {
    fault: "root logs in to a guest with any method",
    file: "src/providers/Proxmox/LxcSsh.ts",
    find: "PermitRootLogin prohibit-password",
    replace: "PermitRootLogin yes",
    test: "test/Guests/DockerHost.check.test.ts",
    caughtBy:
      "an Alpine guest takes only the run's certificates once set up through the node, and runs Docker",
  },
  {
    fault: "a login to a guest forwards ports into its network and out of it",
    file: "src/providers/Proxmox/LxcSsh.ts",
    find: "AllowTcpForwarding local",
    replace: "AllowTcpForwarding yes",
    test: "test/Guests/DockerHost.check.test.ts",
    caughtBy:
      "an Alpine guest takes only the run's certificates once set up through the node, and runs Docker",
  },
  {
    fault: "PDM keeps trusting a machine's old certificate after its fingerprint changed",
    file: "src/providers/Pdm/Remote.ts",
    find: "Arr.every(a.nodes, (node, index) => b.nodes[index] === node)",
    replace: "true",
    test: "test/Pdm/Pdm.test.ts",
    caughtBy: "PDM's access on Proxmox VE and PDM on its guest",
  },
  {
    fault: "a guest removed from the stack stays on its machine",
    file: "src/providers/Proxmox/LxcGuest.ts",
    find: "yield* pve.destroy(guest);",
    replace: "",
    test: "test/Guests/DockerHost.check.test.ts",
    caughtBy:
      "an Alpine guest takes only the run's certificates once set up through the node, and runs Docker",
  },
  {
    fault: "an image that was built is refused because an old one could not be removed",
    file: "src/lib/DockerImage.ts",
    find: "Effect.catch((error) => Effect.logWarning(`pruning old ${name} images: ${error.message}`)),",
    replace: "",
    test: "test/lib/DockerImage.test.ts",
    caughtBy: "a new hash prunes the hashes unused for a day",
  },
];
