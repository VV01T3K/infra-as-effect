import * as Arr from "effect/Array";
import * as Str from "effect/String";

export interface AptSource {
  readonly uris: string;
  readonly suites: string;
  readonly components: string;
  /** The repository's signing key, ASCII-armored: written into the file, so no keyring file is needed. */
  readonly key: string;
  /** @default true */
  readonly enabled?: boolean;
  /** Where in this repo the file comes from, for its first line. */
  readonly managedBy: string;
}

/** An apt source in deb822 format (`/etc/apt/sources.list.d/<name>.sources`), its key inline. */
export const render = (source: AptSource) => {
  // A field's continuation lines start with a space; an empty one is " .".
  const key = Arr.map(Str.split(Str.trim(source.key), "\n"), (line) =>
    line === "" ? " ." : ` ${line}`,
  );
  return Arr.join(
    [
      `# Managed by infra-as-effect (${source.managedBy}).`,
      "Types: deb",
      `URIs: ${source.uris}`,
      `Suites: ${source.suites}`,
      `Components: ${source.components}`,
      ...(source.enabled === false ? ["Enabled: no"] : []),
      "Signed-By:",
      ...key,
      "",
    ],
    "\n",
  );
};
