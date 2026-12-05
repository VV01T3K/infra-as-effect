// Proxmox.Lxc live against the check stage: the mount scenarios, beside Lxc.check.test.ts on a stage of their own.
import { checkScenarios } from "./check.ts";

checkScenarios("mounts");
