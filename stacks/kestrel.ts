// kestrel's guests: `alchemy plan stacks/kestrel.ts` (stacks/guests.ts says what it needs).
import * as Live from "../src/Lab/Live.ts";
import { guestsStack } from "./guests.ts";

export default guestsStack("kestrel", Live.guests.kestrel);
