// torus's guests: `alchemy plan stacks/torus.ts` (stacks/guests.ts says what it needs).
import * as Live from "../src/Lab/Live.ts";
import { guestsStack } from "./guests.ts";

export default guestsStack("torus", Live.guests.torus);
