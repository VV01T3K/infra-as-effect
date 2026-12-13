// oxlint-disable-next-line effecttsgo/node-builtin-import -- effect/crypto reads no X.509 certificates.
import { createPrivateKey, X509Certificate } from "node:crypto";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Str from "effect/String";

// A BEGIN line ends after its dashes and an END line starts with them, as Go reads them; a BEGIN line with more on it
// is no block's start, so the text after it is never read as that block.
const block = /-----BEGIN ([A-Z0-9 ]+)-----[ \t]*\r?\n([\s\S]*?)^-----END \1-----/gm;

/**
 * One or more PEM certificates that parse and nothing else, rendered anew (one block per certificate, each ending in
 * a newline): what a reader as strict as Go's takes whole. None when a block is no certificate (a key that would
 * land in a public file) or doesn't parse, or text lies outside the blocks.
 */
export const certificates = (pem: string): Option.Option<string> => {
  const blocks = Arr.fromIterable(Str.matchAll(block)(pem));
  const rest = Str.trim(Str.replace(block, "")(pem));
  if (!Arr.isArrayNonEmpty(blocks) || rest !== "") return Option.none();
  return Option.map(
    Option.all(
      Arr.map(blocks, ([text, label]) =>
        label === "CERTIFICATE"
          ? Result.getSuccess(Result.try(() => new X509Certificate(text).toString()))
          : Option.none(),
      ),
    ),
    Arr.join(""),
  );
};

/** Whether the first certificate of `pem` is for the private key `key` (PEM). */
export const isForKey =
  (key: string) =>
  (pem: string): boolean =>
    Result.getOrElse(
      Result.try(() => new X509Certificate(pem).checkPrivateKey(createPrivateKey(key))),
      () => false,
    );
