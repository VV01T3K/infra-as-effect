// Proxmox.Lxc live against the check stage: every scenario but the mount ones (Lxc.check.mounts.test.ts).
import { checkScenarios } from "./check.ts";

checkScenarios("guests");
